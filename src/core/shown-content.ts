import { errMessage } from "./errors.js";
import { findNearNames, formatSuggestions } from "./member-suggestion.js";
import type { DataKey } from "./remote-data.js";
import { clip, oneLine } from "./text.js";
import { getAiVision } from "./types.js";
import { binarySize, isDate, isError, isMap, isPlainObject, isSet } from "./value-kind.js";

/** Longest list of names in a message, longest name in it, and how many names a wrong one is compared with. */
const MAX_NAMES_TEXT = 300;
const MAX_NAME_TEXT = 60;
const MAX_COMPARED_NAMES = 1_000;

/**
 * What a read shows of an object, before any limit: the entries of plain data, a text, or a short
 * stand-in for something that is not data. `result-shaper.ts` prints it, and the steps of a path
 * inside it go through `dataEntry`, so a path reaches exactly what an agent can see.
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
 * The entry `[key]` of undescribed data, `undefined` when a read of the data shows no such entry. This is
 * all that a path reaches below a value without a descriptor: entries of plain objects, arrays, maps
 * and sets, and the `length` of a list. Never the inside of a class instance, a function, or an
 * inherited name.
 */
export function dataEntry(data: unknown, key: DataKey): { readonly value: unknown } | undefined {
    if (typeof data !== "object" || data === null) return undefined;
    const content = contentOf(data);
    if (typeof content === "string" || content.standIn) return undefined;
    if (!content.keys) {
        if (key === "length") return { value: content.total };
        return typeof key === "number" && Number.isInteger(key) && key >= 0 && key < content.total
            ? { value: content.at(key) }
            : undefined;
    }
    const position = content.keys.indexOf(String(key));
    if (position < 0) return undefined;
    const value = content.at(position);
    return typeof value === "function" ? undefined : { value };
}

/** Why data has no entry `[key]`, and what it has instead: a sentence for the agent. */
export function noEntryReason(data: unknown, key: DataKey): string {
    const content = typeof data === "object" && data !== null ? contentOf(data) : "";
    if (typeof content === "string") return `It is ${kindOfData(data)}.`;
    if (content.standIn) return `It is ${kindOfData(data)}, so a path cannot look inside it.`;
    const { keys, total } = content;
    if (total === 0) return "It is empty.";
    if (!keys) return `It has ${total} ${total === 1 ? "item" : "items"}.`;
    const name = String(key);
    if (keys.includes(name)) return "It is a function in plain data; a path reads data only.";
    const near = name.length <= MAX_NAME_TEXT ? findNearNames(name, keys.slice(0, MAX_COMPARED_NAMES)) : [];
    return near.length ? `Did you mean ${formatSuggestions(near)}?` : `It has: ${listOf(keys)}.`;
}

/** What an undescribed value is, in a sentence: `plain data`, `an undescribed Db`. */
export function kindOfData(data: unknown): string {
    if (data === null || data === undefined) return "empty (null)";
    if (typeof data === "function") return "a function";
    if (typeof data !== "object") return `a ${typeof data}`;
    const content = contentOf(data);
    if (typeof content === "string") return "a date";
    return content.standIn ? `an undescribed ${String(content.at(0))}` : "plain data";
}

/** The first names, and how many more there are. */
function listOf(names: readonly string[]): string {
    const shown: string[] = [];
    let room = MAX_NAMES_TEXT;
    for (const name of names) {
        const text = clip(oneLine(name), MAX_NAME_TEXT);
        room -= text.length + 2;
        if (room < 0) break;
        shown.push(text);
    }
    const rest = names.length - shown.length;
    return shown.join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

/** The value itself, or the summary that stands for a described node. */
export async function shownValue(value: unknown): Promise<unknown> {
    const descriptor = getAiVision(value);
    if (!descriptor) return value;
    return descriptor.summarize ? await descriptor.summarize() : { kind: descriptor.kind };
}
