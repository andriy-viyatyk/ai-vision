import { errMessage } from "./errors.js";
import type { IAiDescription } from "./hint.js";
import { isRemoteData, remoteReader } from "./remote-data.js";
import type { ICutFlags, RemoteAnswer } from "./remote-data.js";
import { contentOf, standIn } from "./shown-content.js";
import type { IContent } from "./shown-content.js";
import { getAiVision } from "./types.js";
import { isPlainObject, isPromiseLike } from "./value-kind.js";

/**
 * Turns whatever a path resolved to into something an agent can read, within `maxLength`.
 *
 * What is shown: primitives as they are, plain data entry by entry, a described node through its
 * `summarize()`, and class instances without a descriptor as `{ kind, note }`, never a raw dump of
 * internal state (`shown-content.ts`).
 *
 * How it fits: a value that fits is whole. In one that does not, the entries share the length: short
 * ones stay whole and long ones are cut to what is left. Every cut sets `truncated`, and one inside the
 * value leaves a mark there. A part that throws, or refers back to what it is in, costs only itself. Values are read
 * only as far as they can be shown, so the size of the value does not matter, only `maxLength`.
 */

export const DEFAULT_MAX_LENGTH = 20_000;

// ── Limits ──────────────────────────────────────────────────────────────────────────────────────

/**
 * Levels of nesting. For a reader `maxLength` is the bound; this one ends what grows without an end, for
 * a program that asks for everything: getters that make a new object on each read, and a graph whose
 * objects refer to each other, which has a path for every order of its objects. Eight was too few for
 * the JSON Schemas in a list of tool definitions.
 */
const MAX_DEPTH = 12;
/** Items of one list. A larger `maxLength` raises it, so asking for more always gives more: it takes
 *  effect only where items are shorter than about this many characters. */
const MIN_LIST_CAP = 500;
const CHARACTERS_PER_LIST_ITEM = 40;
/** Characters below which cutting an entry shows nothing but the mark. */
const MIN_ENTRY_LENGTH = 40;
/** The length of a small record, which is of little use in pieces. */
const RECORD_LENGTH = 200;
/** How often the length that short entries leave over is offered to the longer ones. */
const SHARING_ROUNDS = 4;

/** An item is not cut while it is at most this long, in a list that has `room`: fewer whole items are
 *  better than many pieces. */
function wholeItemLength(room: number): number {
    return Math.max(MIN_ENTRY_LENGTH, Math.floor(room / 10), Math.floor(Math.min(RECORD_LENGTH, room / 3)));
}

/** The same for a field. Shorter, because every field is a different thing: an object with up to about
 *  a hundred long fields still names them all. */
function wholeFieldLength(room: number): number {
    return Math.max(MIN_ENTRY_LENGTH, Math.floor(room / 100));
}

/** The limit a caller asked for, or the default when it is not a positive number. */
export function lengthLimit(maxLength: unknown): number {
    return typeof maxLength === "number" && maxLength > 0 ? Math.max(1, Math.floor(maxLength)) : DEFAULT_MAX_LENGTH;
}

// ── Results ─────────────────────────────────────────────────────────────────────────────────────

export interface IShapedResult {
    result: unknown;
    /** Something was left out, here or deeper in the result. */
    truncated?: boolean;
    /** Of a cut text: its full length in characters. */
    totalLength?: number;
    /** Of a cut list or object: how many of its own entries are in the result. Equal to `total` when
     *  only something inside the entries was cut; a mark is there. */
    shown?: number;
    total?: number;
}

/**
 * @param maxLength characters of the result: a text as it is, anything else as JSON with an indent
 *   of 2. The default is 20,000; `Infinity` shows all.
 */
export function shapeResult(value: unknown, maxLength?: number): IShapedResult {
    const limit = lengthLimit(maxLength);
    if (isImageRecord(value)) {
        // The client sends an image record as an image block, not as text, so the text bound does
        // not apply to what makes the image. Its other fields are shaped.
        const { type, data, mimeType, ...details } = value;
        const shaped = new Shaper(limit).root(details);
        return { ...shaped, result: { type, mimeType, ...(shaped.result as object), data } };
    }
    return new Shaper(limit).root(value);
}

/** The result for what a remote answered: bounded like any other value, and with what the remote said
 *  it had left out, which this side cannot see. */
export function shapeRemoteAnswer(answer: RemoteAnswer, maxLength: number): IShapedResult {
    const shaped = shapeResult(answer.value, maxLength);
    if (!answer.flags.truncated) return shaped;
    return { ...shaped, ...answer.flags, ...(shaped.shown !== undefined ? { shown: shaped.shown } : {}) };
}

/** A top-level `{ type: "image", data, mimeType }` record, e.g. a screenshot. Only the top level is
 *  exempt: an image nested in an array or object stays bounded, so a list cannot bypass the limit. */
export function isImageRecord(value: unknown): value is { type: "image"; data: string; mimeType: string } & Record<string, unknown> {
    if (typeof value !== "object" || value === null || !isPlainObject(value)) return false;
    const record = value as Record<string, unknown>;
    return record.type === "image" && typeof record.data === "string" && typeof record.mimeType === "string";
}

/**
 * A description within `maxLength`: itself when it fits, else a cut copy. The lists of a cut one hold
 * only whole or shortened entries, no mark; `membersTotal` and `childrenTotal` say how many there are.
 */
export function shapeDescription(description: IAiDescription, maxLength: number): IShapedResult {
    // A field that is `undefined` is absent here, as it is in JSON; in a value it would be `null`.
    const members = description.members.map(member =>
        Object.fromEntries(Object.entries(member).filter(([, field]) => field !== undefined)));
    const shaped = shapeResult({ ...description, members }, maxLength);
    if (!shaped.truncated) return { result: description };
    const cut = { ...shaped.result as Record<string, unknown> };
    for (const list of ["members", "children"] as const) {
        const { value, flags } = liftMoreItems(cut[list]);
        if (!flags.truncated) continue;
        cut[list] = value;
        cut[`${list}Total`] = Math.max(flags.total ?? 0, description[`${list}Total`] ?? 0);
    }
    return { ...shaped, result: cut };
}

// ── Marks of a cut inside a value ───────────────────────────────────────────────────────────────
// A remote of another version writes and reads the same marks: change them only by adding.

const DEPTH_LIMIT_NOTE = "depth limit; read its own path to see it";
/** An older remote writes only the first two words. */
const DEPTH_LIMIT = /^depth limit(;|$)/;
const MORE_ITEMS = /^(\d+) more items$/;
const MORE_FIELDS_KEY = "…";
const MORE_FIELDS = /^\d+ more fields$/;

/** The last entry of a list inside a result that shows only its first items. */
export function moreItemsMark(count: number): object {
    return { kind: "truncated", note: `${count} more items` };
}

function textMark(length: number): string {
    return `… [${length} chars total]`;
}

/** How many items the last entry of a list stands for; 0 when it is an ordinary item. */
function countMoreItems(last: unknown): number {
    if (typeof last !== "object" || last === null || !isPlainObject(last)) return 0;
    const { kind, note } = last as { kind?: unknown; note?: unknown };
    const match = kind === "truncated" && typeof note === "string" ? MORE_ITEMS.exec(note) : null;
    return match ? Number(match[1]) : 0;
}

/** A shaped list without the mark at its end; the mark's count becomes flags. A remote before 1.7 also
 *  marks a list that is the whole answer, and a newer one does for a host before 1.7. */
export function liftMoreItems(value: unknown): { value: unknown; flags: ICutFlags } {
    const more = Array.isArray(value) ? countMoreItems(value.at(-1)) : 0;
    if (!more) return { value, flags: {} };
    const items = (value as unknown[]).slice(0, -1);
    return { value: items, flags: { truncated: true, shown: items.length, total: items.length + more } };
}

/** True for a list or object inside a shaped value that stands for more than it holds. */
export function isCutInside(value: unknown): boolean {
    if (Array.isArray(value)) return countMoreItems(value.at(-1)) > 0;
    if (typeof value !== "object" || value === null) return false;
    const { note, [MORE_FIELDS_KEY]: more } = value as Record<string, unknown>;
    return (typeof note === "string" && DEPTH_LIMIT.test(note)) || (typeof more === "string" && MORE_FIELDS.test(more));
}

// ── The shaper ──────────────────────────────────────────────────────────────────────────────────

type Atom = string | number | boolean | null;

/** A shaped value and its length as JSON, at the level it was shaped for. */
interface IShaped {
    readonly value: unknown;
    readonly length: number;
}

/** One entry while its container is being cut. */
interface IPart {
    readonly position: number;
    readonly entry: unknown;
    shaped?: IShaped;
}

/** What an object is in the result: its own content, or the value its `summarize()` returned. */
type Reading = { readonly shown: Atom | Entries } | { readonly summary: unknown };

/** What stands for a part that could not be read; an error that is a value looks the same. */
function errorEntry(error: unknown): object {
    return { kind: "error", message: errMessage(error) };
}

/** The entry of a record that is a method: neither shown nor counted. */
const METHOD = Symbol("method");

/** The entries of one object. Each is read once, however often its length is tried. */
class Entries {
    private readonly read: unknown[] = [];

    /** @param missing how many items the mark at the end of a list stands for, when a remote cut it. */
    constructor(readonly content: IContent, readonly missing = 0) {}

    at(position: number): unknown {
        if (!(position in this.read)) this.read[position] = this.readEntry(position);
        return this.read[position];
    }

    private readEntry(position: number): unknown {
        try {
            const entry = this.content.at(position);
            return this.content.keys && typeof entry === "function" ? METHOD : entry;
        } catch (error) {
            return errorEntry(error);
        }
    }
}

class Shaper {
    /** Something was left out, although the length did not ask for it. */
    private cut = false;
    /** The objects around the current value. Only these make a cycle: an object reached twice through
     *  different branches (a shared constant array, say) is shaped both times. */
    private readonly around = new Set<object>();
    private readonly readings = new Map<object, Reading>();
    private readonly listCap: number;

    constructor(private readonly maxLength: number) {
        this.listCap = Math.max(MIN_LIST_CAP, Math.floor(maxLength / CHARACTERS_PER_LIST_ITEM));
    }

    root(value: unknown): IShapedResult {
        return this.open(value, shown => {
            if (typeof shown === "string" && shown.length > this.maxLength) {
                return { result: headOf(shown, this.maxLength), truncated: true, totalLength: shown.length };
            }
            if (!(shown instanceof Entries)) return { result: shown };
            const whole = this.fit(shown, 0, Math.max(this.maxLength, EMPTY_LENGTH));
            if (!whole) {
                const { shaped, shown: count, total } = this.share(shown, 0, this.maxLength, false);
                return { result: shaped.value, truncated: true, shown: count, total };
            }
            if (!this.cut) return { result: whole.value };
            const total = Object.keys(whole.value as object).length;
            return { result: whole.value, truncated: true, shown: total, total };
        });
    }

    // ── Whole ───────────────────────────────────────────────────────────────────────────────────

    /** The whole value, or `undefined` when it is longer than `room`. */
    private whole(value: unknown, level: number, room: number): IShaped | undefined {
        return this.open(value, shown => this.fit(shown, level, room));
    }

    private fit(shown: Atom | Entries, level: number, room: number): IShaped | undefined {
        if (!(shown instanceof Entries)) {
            const length = typeof shown === "string" ? textLength(shown, room) : String(shown).length;
            return length <= room ? { value: shown, length } : undefined;
        }
        const { keys, total } = shown.content;
        if (!keys && total - (shown.missing ? 1 : 0) > this.listCap) return undefined;
        const target = new Target(keys, level);
        for (let position = 0; position < total; position++) {
            const entry = shown.at(position);
            if (entry === METHOD) continue;
            const rest = room - target.used - target.frameOf(position, room);
            const shaped = rest > 0 ? this.whole(entry, level + 1, rest) : undefined;
            if (!shaped) return undefined;
            target.add(position, shaped, room);
        }
        return target.shaped.length <= room ? target.shaped : undefined;
    }

    // ── Cut ─────────────────────────────────────────────────────────────────────────────────────

    /** As much of a value as `room` takes, with a mark; `undefined` when not even the mark fits. */
    private shorten(value: unknown, level: number, room: number): IShaped | undefined {
        return this.open(value, shown => {
            if (typeof shown === "string") return shortenText(shown, room);
            if (!(shown instanceof Entries)) return undefined;
            const { shaped } = this.share(shown, level, room, true);
            return shaped.length <= room ? shaped : undefined;
        });
    }

    /**
     * Cuts a list or object to `room`. First it chooses which entries take part: in order, as many as
     * there is room for when no entry gets less than its guaranteed length. Then the entries that need
     * more share what the others leave.
     */
    private share(shown: Entries, level: number, room: number, marked: boolean): { shaped: IShaped; shown: number; total: number } {
        const { keys } = shown.content;
        // Of a list with a mark, the items in front of it take part, and the mark's items count.
        const present = shown.content.total - (shown.missing ? 1 : 0);
        const total = present + shown.missing;
        const last = keys ? present : Math.min(present, this.listCap);
        const target = new Target(keys, level);
        const guaranteed = keys ? wholeFieldLength(room) : wholeItemLength(room);
        const mark = marked ? this.mark(total, keys !== undefined, level) : undefined;

        const parts: IPart[] = [];
        let left = room - target.used - (mark ? mark.length : 0);
        let reserved = 0;
        let methods = 0;
        for (let position = 0; position < last; position++) {
            const frame = target.frameOf(position, room);
            // A name cannot be cut. One that is too long is left out; the entries after it are not.
            if (keys && frame > guaranteed && frame > left - reserved) continue;
            const entry = shown.at(position);
            if (entry === METHOD) {
                methods++;
                continue;
            }
            const shaped = this.whole(entry, level + 1, guaranteed);
            const needed = frame + (shaped ? shaped.length : guaranteed);
            if (needed > left - reserved) break;
            left -= frame + (shaped ? shaped.length : 0);
            if (!shaped) reserved += guaranteed;
            parts.push({ position, entry, shaped });
        }
        left = this.shareOut(parts, level + 1, left);

        for (const part of parts) if (part.shaped) target.add(part.position, part.shaped, room);
        const missing = total - methods - target.count;
        if (missing > 0 && mark) target.addMark(this.mark(missing, keys !== undefined, level));
        return { shaped: target.shaped, shown: target.count, total: total - methods };
    }

    /** Gives every part without a shape its share of `left`. */
    private shareOut(parts: readonly IPart[], level: number, left: number): number {
        let pending = parts.filter(part => !part.shaped);
        for (let round = 0; round < SHARING_ROUNDS && pending.length > 0; round++) {
            const each = Math.floor(left / pending.length);
            const longer = pending.filter(part => {
                part.shaped = this.whole(part.entry, level, each);
                left -= part.shaped?.length ?? 0;
                return !part.shaped;
            });
            if (longer.length === pending.length) break;
            pending = longer;
        }
        pending.forEach((part, index) => {
            const each = Math.floor(left / (pending.length - index));
            part.shaped = this.whole(part.entry, level, each) ?? this.shorten(part.entry, level, each);
            left -= part.shaped?.length ?? 0;
        });
        return left;
    }

    /** The mark for missing entries, with the length it adds to its container. */
    private mark(missing: number, fields: boolean, level: number): IShaped {
        const value = fields ? `${missing} more fields` : moreItemsMark(missing);
        const target = new Target(fields ? [MORE_FIELDS_KEY] : undefined, level);
        const lines = JSON.stringify(value, null, 2).split("\n");
        const length = lines.reduce((sum, line) => sum + line.length + 1 + target.indent, 0) - 1 - target.indent;
        return { value, length: target.frameOf(0, Infinity) + length };
    }

    // ── Reading ─────────────────────────────────────────────────────────────────────────────────

    /** Hands `use` what is shown of a value, and keeps the object in `around` meanwhile. */
    private open<R>(value: unknown, use: (shown: Atom | Entries) => R): R {
        if (value === undefined || value === null) return use(null);
        if (typeof value === "function") {
            return use(new Entries(standIn("function", "Only a method in a member list can be called.")));
        }
        if (typeof value !== "object") return use(atomOf(value as Parameters<typeof atomOf>[0]));
        if (this.around.has(value)) return use(new Entries(standIn("circular")));
        if (this.around.size >= MAX_DEPTH) {
            this.cut = true;
            return use(new Entries(standIn(Array.isArray(value) ? "array" : "object", DEPTH_LIMIT_NOTE)));
        }
        const reading = this.read(value);
        this.around.add(value);
        try {
            return "summary" in reading ? this.open(reading.summary, use) : use(reading.shown);
        } finally {
            this.around.delete(value);
        }
    }

    private read(object: object): Reading {
        const known = this.readings.get(object);
        if (known) return known;
        let reading: Reading;
        try {
            // A remote of an older version leaves marks without saying so in its answer.
            const cutBefore = isRemoteData(object) && isCutInside(object);
            if (cutBefore) this.cut = true;
            reading = readObject(object, cutBefore && Array.isArray(object) ? countMoreItems(object.at(-1)) : 0);
        } catch (error) {
            // Inside a value it costs only this part. The value itself cannot be read: the caller's error.
            if (this.around.size === 0) throw error;
            reading = { shown: new Entries(contentOf(errorEntry(error)) as IContent) };
        }
        this.readings.set(object, reading);
        return reading;
    }
}

function readObject(object: object, missing: number): Reading {
    const descriptor = getAiVision(object);
    if (!descriptor) {
        const content = contentOf(object);
        return { shown: typeof content === "string" ? content : new Entries(content, missing) };
    }
    if (!descriptor.summarize) return { shown: new Entries(standIn(descriptor.kind)) };
    // A NESTED node whose `summarize()` is async can only hand back a promise here, and a promise
    // serializes as `{}`, silently blanking the node. Report the node by kind instead and point at its
    // own path, where the resolver does await it. The node of a remote is always async, so it is not
    // asked at all: that would be a request whose answer nobody reads.
    const summary = remoteReader(descriptor) ? undefined : descriptor.summarize();
    if (remoteReader(descriptor) || isPromiseLike(summary)) {
        void Promise.resolve(summary).catch(() => undefined);
        return { shown: new Entries(standIn(descriptor.kind, "Summary is async; read this node's own path to see it.")) };
    }
    return { summary };
}

/** JSON has no bigint, symbol, `NaN` or `Infinity`; it would write `null` or fail. */
function atomOf(value: string | number | boolean | bigint | symbol): Atom {
    if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
    return typeof value === "bigint" || typeof value === "symbol" ? value.toString() : value;
}

// ── Building and measuring ──────────────────────────────────────────────────────────────────────

/** `[]` or `{}`. */
const EMPTY_LENGTH = 2;

/** A list or object under construction, with its length as JSON with an indent of 2. */
class Target {
    /** Entries of the value itself, without a mark. */
    count = 0;
    /** The length so far, with what the first entry adds to the empty brackets. */
    used: number;
    private empty = true;
    private readonly value: unknown[] | Record<string, unknown>;
    /** White space in front of each entry. */
    readonly indent: number;

    constructor(private readonly keys: readonly string[] | undefined, level: number) {
        this.indent = 2 * (level + 1);
        // The brackets, the last line break and its white space; the last entry has no comma.
        this.used = 2 + 2 * level;
        this.value = keys ? {} : [];
    }

    get shaped(): IShaped {
        return { value: this.value, length: this.empty ? EMPTY_LENGTH : this.used };
    }

    /** What an entry adds besides its value: a line break, white space, its name and a comma. */
    frameOf(position: number, room: number): number {
        const name = this.keys ? textLength(this.keys[position], room) + 2 : 0;
        return 2 + this.indent + name;
    }

    add(position: number, entry: IShaped, room: number): void {
        this.put(this.keys?.[position], entry.value);
        this.used += this.frameOf(position, room) + entry.length;
        this.count++;
    }

    /** @param mark with the length of its frame. */
    addMark(mark: IShaped): void {
        this.put(this.keys && MORE_FIELDS_KEY, mark.value);
        this.used += mark.length;
    }

    private put(name: string | undefined, value: unknown): void {
        this.empty = false;
        if (Array.isArray(this.value)) this.value.push(value);
        else if (name === "__proto__") Object.defineProperty(this.value, name, { value, enumerable: true, configurable: true, writable: true });
        else this.value[name ?? ""] = value;
    }
}

const ESCAPED_IN_JSON = /["\\\u0000-\u001f\ud800-\udfff]/;

/** The length of a text as JSON; only "more than `room`" when it is longer. */
function textLength(text: string, room: number): number {
    if (text.length + 2 > room) return text.length + 2;
    return ESCAPED_IN_JSON.test(text) ? JSON.stringify(text).length : text.length + 2;
}

function shortenText(text: string, room: number): IShaped | undefined {
    const mark = textMark(text.length);
    const limit = room - mark.length - 2;
    if (limit < 0) return undefined;
    let head = headOf(text, limit);
    // An escaped character takes at most six in JSON, so this never removes more than needed.
    for (let over = textLength(head, Infinity) - 2 - limit; over > 0; over = textLength(head, Infinity) - 2 - limit) {
        head = headOf(head, head.length - Math.ceil(over / 6));
    }
    const value = head + mark;
    return { value, length: textLength(value, Infinity) };
}

/** The first characters of a text, without half of a surrogate pair at the end. */
function headOf(text: string, length: number): string {
    const last = text.charCodeAt(length - 1);
    return text.slice(0, last >= 0xd800 && last <= 0xdbff ? length - 1 : length);
}
