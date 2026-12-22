import type { DataKey, ICutFlags, RemoteAnswer } from "./remote-data.js";
import { getAiVision } from "./types.js";

/**
 * Turns whatever a path resolved to into something an agent can read:
 * primitives as they are, strings cut at `maxLength`, visible instances through `summarize()`,
 * arrays element-wise (capped), and class instances without a descriptor as `{ kind, note }` —
 * never a raw dump of internal state. Cycle- and depth-safe.
 */

export const DEFAULT_MAX_LENGTH = 20_000;
/**
 * Depth cap for PLAIN data only. It is not what stops an agent seeing internal state — the
 * descriptor check and the `isPlainObject` guard below do that at every depth, so anything this
 * cap truncates is already user-authored JSON. Four was too shallow to carry a JSON Schema
 * through a list: `tools.search()` returns tool definitions whose `inputSchema.properties.<arg>`
 * sits at depth five, so every argument list came back as `{ note: "depth limit" }` and an agent
 * could read a tool's description but not learn how to call it (found in US-1332's live check
 * against `tools.search`, which returns the schema in full). Size is bounded by `maxLength` and
 * `MAX_ARRAY_ITEMS` rather than by this.
 */
const MAX_DEPTH = 8;
const MAX_ARRAY_ITEMS = 500;

export interface IShapedResult {
    result: unknown;
    truncated?: boolean;
    totalLength?: number;
    shown?: number;
    total?: number;
}

export function shapeResult(value: unknown, maxLength: number = DEFAULT_MAX_LENGTH): IShapedResult {
    if (isImageRecord(value)) {
        // The client sends an image record as an image block, not as text, so the text bound does
        // not apply to its data — cutting it only produces a broken image. Other fields are shaped.
        const { data, ...metadata } = value;
        return { result: { ...(shapeValue(metadata, 0, new WeakSet(), maxLength) as object), data } };
    }
    if (typeof value === "string" && value.length > maxLength) {
        return { result: value.slice(0, maxLength), truncated: true, totalLength: value.length };
    }
    const shaped = shapeValue(value, 0, new WeakSet(), maxLength);
    if (!isStructuredCollection(shaped)) return { result: shaped };

    const serialized = serializeJson(shaped);
    if (serialized === undefined) return { result: serializationFallback() };
    if (serialized.length <= maxLength) return { result: shaped };

    if (Array.isArray(shaped)) {
        const arrayInfo = arrayInfoFor(value, shaped);
        return truncateArray(shaped, maxLength, arrayInfo.total, arrayInfo.hasMarker);
    }
    return truncateObject(shaped, maxLength);
}

/** The result for what a remote answered: bounded like any other value, and with what the remote said
 *  it had left out, which this side cannot see. */
export function shapeRemoteAnswer(answer: RemoteAnswer, maxLength: number): IShapedResult {
    const shaped = shapeResult(answer.value, maxLength);
    if (!answer.flags.truncated) return shaped;
    return { ...shaped, ...answer.flags, ...(shaped.shown !== undefined ? { shown: shaped.shown } : {}) };
}

// ── What a read shows, step by step ─────────────────────────────────────────────────────────────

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
    if (value instanceof Set) return shownEntry([...value], key);
    if (value instanceof Map) return shownEntry(Object.fromEntries(value), key);
    if (value instanceof Error) return shownEntry({ kind: "error", message: value.message }, key);
    if (Array.isArray(value)) {
        if (key === "length") return { value: value.length };
        return typeof key === "number" && key >= 0 && key < value.length ? { value: value[key] } : undefined;
    }
    if (!isPlainObject(value) || !Object.prototype.propertyIsEnumerable.call(value, String(key))) return undefined;
    const entry = (value as Record<string, unknown>)[String(key)];
    return typeof entry === "function" ? undefined : { value: entry };
}

// ── Marks of a cut inside a value ───────────────────────────────────────────────────────────────

const DEPTH_LIMIT_NOTE = "depth limit";
const MORE_ITEMS = /^(\d+) more items$/;

function moreItemsMarker(count: number): object {
    return { kind: "truncated", note: `${count} more items` };
}

/** How many items the marker at the end of a shaped list stands for; 0 for a list without one. */
function countMoreItems(items: readonly unknown[]): number {
    if (items.length !== MAX_ARRAY_ITEMS + 1) return 0;
    const last = items[MAX_ARRAY_ITEMS] as { kind?: unknown; note?: unknown } | null | undefined;
    const match = last?.kind === "truncated" && typeof last.note === "string" ? MORE_ITEMS.exec(last.note) : null;
    return match ? Number(match[1]) : 0;
}

/** A list that a remote shaped, without the marker at its end; the marker's count becomes flags. */
export function liftMoreItems(value: unknown): { value: unknown; flags: ICutFlags } {
    const more = Array.isArray(value) ? countMoreItems(value) : 0;
    if (!more) return { value, flags: {} };
    const items = (value as unknown[]).slice(0, MAX_ARRAY_ITEMS);
    return { value: items, flags: { truncated: true, shown: items.length, total: items.length + more } };
}

/** True for a list or object inside a shaped value that stands for more than it holds. */
export function isCutInside(value: unknown): boolean {
    if (Array.isArray(value)) return countMoreItems(value) > 0;
    return (value as { note?: unknown } | null | undefined)?.note === DEPTH_LIMIT_NOTE;
}

/** A top-level `{ type: "image", data, mimeType }` record, e.g. a screenshot. Only the top level is
 *  exempt: an image nested in an array or object stays bounded, so a list cannot bypass the limit. */
function isImageRecord(value: unknown): value is { type: "image"; data: string; mimeType: string } & Record<string, unknown> {
    if (typeof value !== "object" || value === null || !isPlainObject(value)) return false;
    const record = value as Record<string, unknown>;
    return record.type === "image" && typeof record.data === "string" && typeof record.mimeType === "string";
}

function isStructuredCollection(value: unknown): value is unknown[] | Record<string, unknown> {
    return Array.isArray(value) || (typeof value === "object" && value !== null && isPlainObject(value));
}

function arrayInfoFor(value: unknown, shaped: unknown[]): { total: number; hasMarker: boolean } {
    if (Array.isArray(value)) return { total: value.length, hasMarker: value.length > MAX_ARRAY_ITEMS };
    if (value instanceof Set) return { total: value.size, hasMarker: value.size > MAX_ARRAY_ITEMS };
    return { total: shaped.length, hasMarker: false };
}

function truncateArray(items: unknown[], maxLength: number, total: number, hasMarker: boolean): IShapedResult {
    const candidates = hasMarker ? items.slice(0, -1) : items;
    const selected: unknown[] = [];
    let serializedLength = 2;

    for (const item of candidates) {
        const itemText = serializeJson(item);
        if (itemText === undefined) return { result: serializationFallback() };
        const itemLength = embeddedJsonLength(itemText);
        const nextLength = selected.length === 0
            ? 4 + itemLength
            : serializedLength + 2 + itemLength;
        if (nextLength > maxLength) break;
        selected.push(item);
        serializedLength = nextLength;
    }

    return { result: selected, truncated: true, shown: selected.length, total };
}

function truncateObject(value: Record<string, unknown>, maxLength: number): IShapedResult {
    const entries = Object.entries(value);
    const selected: Record<string, unknown> = {};
    let selectedCount = 0;
    let serializedLength = 2;

    for (const [key, item] of entries) {
        const keyText = serializeJson(key);
        const itemText = serializeJson(item);
        if (keyText === undefined || itemText === undefined) return { result: serializationFallback() };
        const entryLength = 2 + keyText.length + 2 + embeddedJsonLength(itemText);
        const nextLength = selectedCount === 0
            ? 4 + entryLength
            : serializedLength + 2 + entryLength;
        if (nextLength > maxLength) break;
        setObjectEntry(selected, key, item);
        selectedCount++;
        serializedLength = nextLength;
    }

    return { result: selected, truncated: true, shown: selectedCount, total: entries.length };
}

function serializeJson(value: unknown): string | undefined {
    try {
        const serialized = JSON.stringify(value, null, 2);
        return serialized === undefined ? undefined : serialized;
    } catch {
        return undefined;
    }
}

function embeddedJsonLength(serialized: string): number {
    let newlines = 0;
    for (const character of serialized) {
        if (character === "\n") newlines++;
    }
    return serialized.length + 2 * (1 + newlines);
}

function serializationFallback(): Record<string, string> {
    return { kind: "unserializable", note: "The result could not be represented as JSON." };
}

function setObjectEntry(target: Record<string, unknown>, key: string, value: unknown): void {
    Object.defineProperty(target, key, { value, enumerable: true, configurable: true, writable: true });
}

/**
 * @param ancestors the objects on the path from the root to `value`. Only these make a cycle: an
 * object reached twice through different branches (a shared constant array, say) is shaped both
 * times.
 */
function shapeValue(value: unknown, depth: number, ancestors: WeakSet<object>, maxLength: number): unknown {
    if (value === null || value === undefined) return value ?? null;
    switch (typeof value) {
        case "string":
            return value.length > maxLength ? `${value.slice(0, maxLength)}… [${value.length} chars total]` : value;
        case "number":
        case "boolean":
            return value;
        case "bigint":
            return value.toString();
        case "symbol":
            return value.toString();
        case "function":
            return { kind: "function", note: "Call it with () — see the members list for its signature." };
    }
    const object = value as object;
    if (ancestors.has(object)) return { kind: "circular" };
    const descriptor = getAiVision(object);
    if (descriptor) {
        if (!descriptor.summarize) return { kind: descriptor.kind };
        const summary = descriptor.summarize();
        // `shapeValue` is synchronous by contract — the shaped tree has to be JSON-serializable
        // right away. A NESTED node whose `summarize()` is async can only hand back a Promise
        // here, and a Promise serializes as `{}`, silently blanking the node. Report the node by
        // kind instead and point at its own path, where `shapeResolvedResult` does await it.
        if (isPromiseLike(summary)) {
            return {
                kind: descriptor.kind,
                note: "Summary is async; read this node's own path to see it.",
            };
        }
        return summary;
    }
    if (depth >= MAX_DEPTH) return { kind: Array.isArray(object) ? "array" : "object", note: DEPTH_LIMIT_NOTE };
    ancestors.add(object);
    try {
        return shapeContainer(object, depth, ancestors, maxLength);
    } finally {
        ancestors.delete(object);
    }
}

function shapeContainer(object: object, depth: number, ancestors: WeakSet<object>, maxLength: number): unknown {
    if (Array.isArray(object)) {
        const items = object.slice(0, MAX_ARRAY_ITEMS).map(item => shapeValue(item, depth + 1, ancestors, maxLength));
        if (object.length > MAX_ARRAY_ITEMS) items.push(moreItemsMarker(object.length - MAX_ARRAY_ITEMS));
        return items;
    }
    if (object instanceof Date) return object.toISOString();
    if (object instanceof Error) return { kind: "error", message: object.message };
    if (object instanceof Map) return shapeValue(Object.fromEntries(object), depth, ancestors, maxLength);
    if (object instanceof Set) return shapeValue([...object], depth, ancestors, maxLength);
    if (isPlainObject(object)) {
        const shaped: Record<string, unknown> = {};
        for (const [key, item] of Object.entries(object)) {
            if (typeof item === "function") continue;
            setObjectEntry(shaped, key, shapeValue(item, depth + 1, ancestors, maxLength));
        }
        return shaped;
    }
    // A class instance with no descriptor: do not dump its internals.
    const name = (object as { constructor?: { name?: string } }).constructor?.name || "object";
    return { kind: name, note: `No readable description of this ${name}; use $help on the parent to see what is available.` };
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

function isPlainObject(value: object): boolean {
    const proto = Object.getPrototypeOf(value) as object | null;
    return proto === null || proto === Object.prototype;
}


