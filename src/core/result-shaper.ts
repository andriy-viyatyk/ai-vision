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
    if (depth >= MAX_DEPTH) return { kind: Array.isArray(object) ? "array" : "object", note: "depth limit" };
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
        if (object.length > MAX_ARRAY_ITEMS) items.push({ kind: "truncated", note: `${object.length - MAX_ARRAY_ITEMS} more items` });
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


