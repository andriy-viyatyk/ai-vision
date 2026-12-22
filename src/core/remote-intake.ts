import { IDENTIFIER } from "./node-access.js";
import type { IAiHostSignal } from "./events.js";
import { parsePath } from "./path-parser.js";
import { asRemoteData } from "./remote-data.js";
import type { ICutFlags } from "./remote-data.js";
import type {
    IAiElementShape,
    IAiMemberShape,
    IAiNodeShape,
    IAiRemoteResponse,
    IAiVisionShape,
} from "./remote-types.js";
import { clip, oneLine } from "./text.js";
import { MEMBER_GROUP_SEEN_PREFIX, MEMBER_LIST_SEEN_PREFIX } from "./types.js";
import type { IAiChild, IAiMemberGroup } from "./types.js";

/**
 * The one place that decides what a host accepts from a remote: a shape, an answer, a list of
 * children, a signal. All of it is written by another party. What is unusable is left out with a
 * warning, a text for one line stays on one line, and everything has a limit.
 *
 * `createRemoteProxy` applies these checks itself. They are exported for a host that keeps or
 * compares shapes, or handles signals.
 */

export const REMOTE_LIMITS = {
    /** Levels of nested `node` and `item` shapes. */
    depth: 16,
    /** Nodes, members and element declarations of one shape together. */
    entries: 10_000,
    /** Characters. */
    name: 200,
    kind: 200,
    summary: 2_000,
    signature: 2_000,
    caution: 2_000,
    where: 2_000,
    selector: 4_000,
    overview: 20_000,
    help: 50_000,
    segment: 1_000,
    error: 10_000,
    code: 200,
    notify: 512,
    /** A signal as JSON text. */
    signal: 262_144,
    /** Live children of one node in one answer. */
    children: 2_000,
} as const;

/** The major version of the wire format this package reads and writes. */
const SCHEMA_MAJOR = 1;

/** Names a remote model cannot declare: terminal path segments, which a member of its own would
 *  shadow, and what the proxy object itself is made of. */
const RESERVED_MEMBER_NAMES = new Set(["$help", "$describe", "__proto__", "aiVision", "__aiVisionPath"]);

type Warn = (message: string) => void;
type RawRecord = Readonly<Record<string, unknown>>;

function isRecord(value: unknown): value is RawRecord {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function line(value: unknown, limit: number): string | undefined {
    return typeof value === "string" ? clip(oneLine(value), limit) || undefined : undefined;
}

function paragraphs(value: unknown, limit: number): string | undefined {
    return typeof value === "string" && value ? clip(value, limit) : undefined;
}

function preview(value: unknown): string {
    if (typeof value === "string") return JSON.stringify(clip(value, 80));
    return typeof value === "number" ? String(value) : `(${value === null ? "null" : typeof value})`;
}

function isSchemaMajor(value: unknown): value is number {
    return typeof value === "number" && Math.floor(value) === SCHEMA_MAJOR;
}

/** `{ [key]: value }`, or nothing when there is no value. */
function optional<K extends string, V>(key: K, value: V | undefined): { readonly [P in K]?: V } {
    return (value === undefined ? {} : { [key]: value }) as { readonly [P in K]?: V };
}

// ── Shape ───────────────────────────────────────────────────────────────────────────────────────

/**
 * A checked copy of the shape a remote described, or `undefined` when it is not one (a wrong type,
 * another schema major). Unknown fields are dropped, except an element's `view`.
 */
export function parseRemoteShape(value: unknown, onWarning: Warn = () => undefined): IAiVisionShape | undefined {
    if (!isRecord(value) || !isRecord(value.root)) {
        onWarning("The remote shape is not { schemaVersion, root }.");
        return undefined;
    }
    if (!isSchemaMajor(value.schemaVersion)) {
        onWarning(`The remote shape has schemaVersion ${preview(value.schemaVersion)}; this host reads version ${SCHEMA_MAJOR}.`);
        return undefined;
    }
    const root = new ShapeParser(onWarning).node(value.root, 1);
    return root && { schemaVersion: value.schemaVersion, root, ...optional("nodes", value.nodes === true ? true : undefined) };
}

class ShapeParser {
    private entries = 0;
    private readonly warned = new Set<string>();

    constructor(private readonly onWarning: Warn) {}

    node(raw: unknown, depth: number): IAiNodeShape | undefined {
        if (raw === undefined || raw === null) return undefined;
        const kind = isRecord(raw) && Array.isArray(raw.members) ? nodeKind(raw.kind) : undefined;
        if (!isRecord(raw) || !Array.isArray(raw.members) || !kind) {
            this.warnOnce("A node of the remote shape has no usable kind or no member list; it is left out.");
            return undefined;
        }
        if (depth > REMOTE_LIMITS.depth) {
            this.warnOnce(`The remote shape is nested deeper than ${REMOTE_LIMITS.depth} levels; deeper nodes are read as plain values.`);
            return undefined;
        }
        if (!this.take()) return undefined;
        // All members of this node first, then what is below them: at the limit a wide shape loses
        // depth, not whole members.
        const members = this.memberList(raw.members).map(member => this.member(member, depth));
        const elements = Array.isArray(raw.elements) ? this.elements(raw.elements) : undefined;
        const groups = Array.isArray(raw.groups) ? memberGroups(raw.groups) : [];
        return {
            kind,
            summary: line(raw.summary, REMOTE_LIMITS.summary) ?? "",
            ...optional("overview", paragraphs(raw.overview, REMOTE_LIMITS.overview)),
            ...optional("help", paragraphs(raw.help, REMOTE_LIMITS.help)),
            members,
            ...optional("groups", groups.length ? groups : undefined),
            ...optional("childrenLimit", childrenLimit(raw.childrenLimit)),
            ...optional("childrenMore", line(raw.childrenMore, REMOTE_LIMITS.summary)),
            ...optional("elements", elements),
            ...optional("indexable", raw.indexable === true ? true : undefined),
            ...optional("hasChildren", raw.hasChildren === true ? true : undefined),
            ...optional("item", this.node(raw.item, depth + 1)),
        };
    }

    private memberList(raw: readonly unknown[]): RawRecord[] {
        const seen = new Set<string>();
        const valid: RawRecord[] = [];
        for (const member of raw) {
            const name = isRecord(member) ? member.name : undefined;
            const known = isRecord(member) && typeof name === "string" && name.length <= REMOTE_LIMITS.name && !RESERVED_MEMBER_NAMES.has(name);
            if (!known || !IDENTIFIER.test(name)) {
                this.onWarning(`Ignoring invalid remote member name ${preview(name)}.`);
                // No path from here names it. With a caution it is kept, hidden, so that nothing reads it as an item.
                if (!known || oneLine(name) !== name || member.kind !== "property" || member.node || !line(member.caution, REMOTE_LIMITS.caution)) continue;
            }
            if (member.kind !== "property" && member.kind !== "method") {
                this.onWarning(`Ignoring remote member "${name}" with invalid kind.`);
                continue;
            }
            if (seen.has(name)) {
                this.onWarning(`Ignoring duplicate remote member "${name}".`);
                continue;
            }
            if (!this.take()) break;
            seen.add(name);
            valid.push(member);
        }
        return valid;
    }

    /** @param raw checked by `memberList`. */
    private member(raw: RawRecord, depth: number): IAiMemberShape {
        const { timeoutMs } = raw;
        return {
            name: raw.name as string,
            kind: raw.kind as IAiMemberShape["kind"],
            summary: line(raw.summary, REMOTE_LIMITS.summary) ?? "",
            ...optional("signature", line(raw.signature, REMOTE_LIMITS.signature)),
            ...optional("caution", line(raw.caution, REMOTE_LIMITS.caution)),
            ...optional("writable", typeof raw.writable === "boolean" ? raw.writable : undefined),
            ...optional("hidden", raw.hidden === true || !IDENTIFIER.test(raw.name as string) ? true : undefined),
            ...optional("help", paragraphs(raw.help, REMOTE_LIMITS.help)),
            ...optional("group", line(raw.group, REMOTE_LIMITS.name)),
            ...optional("indexable", raw.indexable === true ? true : undefined),
            ...optional("timeoutMs", typeof timeoutMs === "number" && Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : undefined),
            ...optional("node", this.node(raw.node, depth + 1)),
            ...optional("item", this.node(raw.item, depth + 1)),
        };
    }

    private elements(raw: readonly unknown[]): IAiElementShape[] {
        const seen = new Set<string>();
        const valid: IAiElementShape[] = [];
        for (const element of raw) {
            const name = isRecord(element) ? element.name : undefined;
            if (!isRecord(element) || typeof name !== "string" || !name || name.length > REMOTE_LIMITS.name
                || oneLine(name) !== name || name.includes("\"") || name.includes("\\")) {
                this.onWarning(`Ignoring invalid remote element name ${preview(name)}.`);
                continue;
            }
            if (seen.has(name)) {
                this.onWarning(`Ignoring duplicate remote element "${name}".`);
                continue;
            }
            if (!this.take()) break;
            seen.add(name);
            const reveal = isRecord(element.reveal) ? element.reveal : undefined;
            valid.push({
                name,
                purpose: line(element.purpose, REMOTE_LIMITS.summary) ?? "",
                ...optional("where", line(element.where, REMOTE_LIMITS.where)),
                ...optional("selector", paragraphs(element.selector, REMOTE_LIMITS.selector)),
                ...optional("reveal", typeof reveal?.selector === "string" && typeof reveal.display === "string"
                    ? { selector: reveal.selector, display: reveal.display }
                    : undefined),
                ...optional("view", line(element.view, REMOTE_LIMITS.name)),
            });
        }
        return valid;
    }

    private take(): boolean {
        if (this.entries < REMOTE_LIMITS.entries) {
            this.entries++;
            return true;
        }
        this.warnOnce(`The remote shape has more than ${REMOTE_LIMITS.entries} entries; the rest is left out.`);
        return false;
    }

    private warnOnce(message: string): void {
        if (this.warned.has(message)) return;
        this.warned.add(message);
        this.onWarning(message);
    }
}

/** A kind enters the session set, where these prefixes mean a member group or list that was printed. */
function nodeKind(value: unknown): string | undefined {
    const kind = line(value, REMOTE_LIMITS.kind);
    return kind?.startsWith(MEMBER_GROUP_SEEN_PREFIX) || kind?.startsWith(MEMBER_LIST_SEEN_PREFIX) ? undefined : kind;
}

function memberGroups(raw: readonly unknown[]): IAiMemberGroup[] {
    return raw.flatMap(group => {
        const key = isRecord(group) ? line(group.key, REMOTE_LIMITS.name) : undefined;
        const title = isRecord(group) ? line(group.title, REMOTE_LIMITS.summary) : undefined;
        return key && title ? [{ key, title }] : [];
    });
}

function childrenLimit(value: unknown): number | null | undefined {
    return value === null || (typeof value === "number" && value >= 0) ? value : undefined;
}

// ── Answer ──────────────────────────────────────────────────────────────────────────────────────

/** A checked answer to one request; anything that is not an answer becomes a failed one. */
export function parseRemoteResponse(value: unknown, onWarning: Warn = () => undefined): IAiRemoteResponse {
    if (isRecord(value) && value.ok === true) {
        const node = value.node === undefined || value.node === null ? value.node : new ShapeParser(onWarning).node(value.node, 1);
        if (value.node && !node) return { ok: false, error: "The remote model described a node that cannot be used." };
        return {
            ok: true,
            ...optional("node", node),
            ...("result" in value ? { result: asRemoteData(value.result) } : {}),
            ...optional("into", count(value.into)),
            ...optional("missing", line(value.missing, REMOTE_LIMITS.error)),
            ...cutFlags(value),
        };
    }
    if (isRecord(value) && value.ok === false) {
        return {
            ok: false,
            error: paragraphs(value.error, REMOTE_LIMITS.error) ?? "The remote model failed without a message.",
            ...optional("code", line(value.code, REMOTE_LIMITS.code)),
        };
    }
    return { ok: false, error: "The remote model sent something that is not an answer." };
}

function cutFlags(value: RawRecord): ICutFlags {
    if (value.truncated !== true) return {};
    return {
        truncated: true,
        ...optional("totalLength", count(value.totalLength)),
        ...optional("shown", count(value.shown)),
        ...optional("total", count(value.total)),
    };
}

function count(value: unknown): number | undefined {
    return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

// ── Live children ───────────────────────────────────────────────────────────────────────────────

export interface IParsedChildren {
    readonly children: IAiChild[];
    /** Usable entries left out because of the limit. */
    readonly rest: number;
}

/**
 * The usable entries of a `children()` list, at most `REMOTE_LIMITS.children`. `expose` sends its
 * list through this too, so both sides have one rule.
 */
export function parseChildren(value: unknown, onWarning: Warn): IParsedChildren {
    if (!Array.isArray(value)) {
        onWarning("Ignoring a children list that is not an array.");
        return { children: [], rest: 0 };
    }
    const usable = value.slice(0, REMOTE_LIMITS.children).flatMap(child => {
        const parsed = parseChild(child);
        return parsed ? [parsed] : [];
    });
    const seen = Math.min(value.length, REMOTE_LIMITS.children);
    if (usable.length < seen) onWarning(`Ignoring ${seen - usable.length} children without a usable segment.`);
    return { children: usable, rest: value.length - seen };
}

function parseChild(raw: unknown): IAiChild | undefined {
    if (!isRecord(raw) || !isSegment(raw.segment)) return undefined;
    return {
        segment: raw.segment,
        kind: line(raw.kind, REMOTE_LIMITS.kind) ?? "Unknown",
        summary: line(raw.summary, REMOTE_LIMITS.summary) ?? "",
        ...optional("restricted", line(raw.restricted, REMOTE_LIMITS.summary)),
    };
}

/** A segment is printed as part of a path, so it must be one: `[2]`, `["id"]`, `.editor`. */
function isSegment(value: unknown): value is string {
    if (typeof value !== "string" || !value || value.length > REMOTE_LIMITS.segment || oneLine(value) !== value) return false;
    try {
        return parsePath(value.startsWith("[") ? `x${value}` : value.replace(/^\./, "")).length > 0;
    } catch {
        return false;
    }
}

// ── Signal ──────────────────────────────────────────────────────────────────────────────────────

/**
 * The signal a remote sent, as an object or as the JSON text the default transport carries;
 * `undefined` when it is not one. The text of a `notify` is on one line and at most
 * `REMOTE_LIMITS.notify` characters; an empty one is no signal.
 */
export function parseHostSignal(value: unknown): IAiHostSignal | undefined {
    const signal = typeof value === "string" ? parseSignalText(value) : value;
    if (!isRecord(signal)) return undefined;
    if (signal.type === "shape") {
        const { version, schemaVersion } = signal;
        if (typeof version !== "number" || !Number.isFinite(version) || !isSchemaMajor(schemaVersion)) return undefined;
        return { type: "shape", version, schemaVersion };
    }
    if (signal.type !== "notify") return undefined;
    const text = line(signal.text, REMOTE_LIMITS.notify);
    return text ? { type: "notify", text } : undefined;
}

function parseSignalText(text: string): unknown {
    if (text.length > REMOTE_LIMITS.signal) return undefined;
    try {
        return JSON.parse(text) as unknown;
    } catch {
        return undefined;
    }
}
