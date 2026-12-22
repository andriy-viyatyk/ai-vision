import { errMessage } from "./errors.js";
import type { DataKey } from "./remote-data.js";
import { getAiVision } from "./types.js";
import { binarySize, isDate, isError, isMap, isPlainObject, isSet } from "./value-kind.js";

/**
 * What a read shows of an object, before any limit: the entries of plain data, a text, or a short
 * stand-in for something that is not data. `result-shaper.ts` prints it, and `followShown` takes the
 * steps of a path inside it, so a path reaches exactly what an agent can see.
 */
export interface IContent {
    /** The names of the entries. Absent for a list, whose entries are numbered. */
    readonly keys?: readonly string[];
    readonly total: number;
    /** The entry at a position. It runs the getter behind the entry, so it may throw. */
    at(position: number): unknown;
    /** The entries describe the object and are not its own; a path cannot name them. */
    readonly standIn?: boolean;
}

/** The content of an object that is not a described node. Never the inside of a class instance. */
export function contentOf(object: object): IContent | string {
    if (Array.isArray(object)) return listContent(object);
    if (isPlainObject(object)) return recordContent(object as Record<string, unknown>);
    if (isDate(object)) return Number.isNaN(Date.prototype.getTime.call(object)) ? "Invalid Date" : Date.prototype.toISOString.call(object);
    if (isError(object)) return recordContent({ kind: "error", message: errMessage(object) });
    if (isMap(object)) return mapContent(object);
    if (isSet(object)) return listContent([...Set.prototype.values.call(object)]);

    const constructorName = (object as { constructor?: { name?: unknown } }).constructor?.name;
    const kind = typeof constructorName === "string" && constructorName ? constructorName : "object";
    const bytes = binarySize(object);
    return standIn(kind, bytes === undefined
        ? `No readable description of this ${kind}; use $help on the parent to see what is available.`
        : `${bytes} bytes of binary data, not shown.`);
}

/** `{ kind, note }` in place of a value that is not shown. */
export function standIn(kind: string, note?: string): IContent {
    return { ...recordContent({ kind, ...(note ? { note } : {}) }), standIn: true };
}

function listContent(items: readonly unknown[]): IContent {
    return { total: items.length, at: position => items[position] };
}

function recordContent(record: Readonly<Record<string, unknown>>): IContent {
    const keys = Object.keys(record);
    return { keys, total: keys.length, at: position => record[keys[position]] };
}

/** An object with the keys as names. When two keys would share a name, or a key has none, a list of pairs. */
function mapContent(map: Map<unknown, unknown>): IContent {
    const keys = [...Map.prototype.keys.call(map)];
    const values = [...Map.prototype.values.call(map)];
    const names = keys.every(key => typeof key === "string") ? keys as string[] : namesOf(keys);
    return names
        ? { keys: names, total: names.length, at: position => values[position] }
        : { total: keys.length, at: position => ({ key: keys[position], value: values[position] }) };
}

function namesOf(keys: readonly unknown[]): string[] | undefined {
    if (keys.some(key => (typeof key === "object" && key !== null) || typeof key === "function" || typeof key === "symbol")) return undefined;
    const names = keys.map(String);
    return new Set(names).size === names.length ? names : undefined;
}

// ── The steps of a path inside it ───────────────────────────────────────────────────────────────

/**
 * Follows `keys` through what `shapeResult` would show of `value`: entries of plain objects, arrays,
 * maps and sets, and the summary of a described node. Never what a read hides: members of a class
 * instance, functions, inherited names. Stops at the first key that is not there.
 */
export async function followShown(value: unknown, keys: readonly DataKey[]): Promise<{ value: unknown; followed: number }> {
    let current = await value;
    let followed = 0;
    for (const key of keys) {
        const entry = shownEntry(await shownValue(current), key);
        if (!entry) break;
        current = await entry.value ?? null;
        followed++;
    }
    return { value: current, followed };
}

/** The value itself, or the summary that stands for a described node. */
export async function shownValue(value: unknown): Promise<unknown> {
    const descriptor = getAiVision(value);
    if (!descriptor) return value;
    return descriptor.summarize ? await descriptor.summarize() : { kind: descriptor.kind };
}

function shownEntry(value: unknown, key: DataKey): { value: unknown } | undefined {
    if (typeof value !== "object" || value === null) return undefined;
    const content = contentOf(value);
    if (typeof content === "string" || content.standIn) return undefined;
    if (!content.keys) {
        if (key === "length") return { value: content.total };
        return typeof key === "number" && Number.isInteger(key) && key >= 0 && key < content.total
            ? { value: content.at(key) }
            : undefined;
    }
    const position = content.keys.indexOf(String(key));
    const entry = position < 0 ? undefined : content.at(position);
    return position < 0 || typeof entry === "function" ? undefined : { value: entry };
}

/** An empty value of the same form, for an answer that says only "it is not in here". */
export function emptyLike(value: unknown): unknown {
    if (typeof value !== "object" || value === null) return null;
    const content = contentOf(value);
    if (typeof content === "string") return null;
    return content.keys ? {} : [];
}
