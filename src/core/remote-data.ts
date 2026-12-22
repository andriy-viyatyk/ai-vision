import type { IAiNodeShape } from "./remote-types.js";
import type { IAiChild, IAiVisionDescriptor } from "./types.js";
import { isMap, isPlainObject, isSet } from "./value-kind.js";

/**
 * The hand-over between the remote proxy and the walk: values that a remote sent, and what the walk
 * has to know about them. Internal: nothing here is exported from the package root.
 */

// ── Data is never a model node ──────────────────────────────────────────────────────────────────

const remoteValues = new WeakSet<object>();

/** Deeper than any answer the shaper makes; it protects the host from a remote that does not use it. */
const MAX_DATA_DEPTH = 64;

/** True for an object that came from a remote: an `aiVision` key in it is data, not a descriptor. */
export function isRemoteData(value: unknown): boolean {
    return typeof value === "object" && value !== null && remoteValues.has(value);
}

/**
 * A copy of what a remote sent, marked as data at every level. A copy, because a remote in the same
 * process may hand over objects that are nodes for others.
 */
export function asRemoteData(value: unknown): unknown {
    if (isRemoteData(value)) return value;
    const copies = new Map<object, object>();

    const copy = (source: unknown, depth: number): unknown => {
        if (typeof source !== "object" || source === null) return source;
        const known = copies.get(source);
        if (known) return known;
        if (depth > MAX_DATA_DEPTH) return { kind: Array.isArray(source) ? "array" : "object", note: "depth limit" };
        if (Array.isArray(source)) {
            const items: unknown[] = [];
            remember(source, items);
            for (const item of source) items.push(copy(item, depth + 1));
            return items;
        }
        if (isPlainObject(source)) {
            const record: Record<string, unknown> = {};
            remember(source, record);
            for (const [key, item] of Object.entries(source)) {
                Object.defineProperty(record, key, { value: copy(item, depth + 1), enumerable: true, configurable: true, writable: true });
            }
            return record;
        }
        if (isMap(source)) {
            const entries = new Map<unknown, unknown>();
            remember(source, entries);
            for (const [key, item] of source) entries.set(copy(key, depth + 1), copy(item, depth + 1));
            return entries;
        }
        if (isSet(source)) {
            const items = new Set<unknown>();
            remember(source, items);
            for (const item of source) items.add(copy(item, depth + 1));
            return items;
        }
        return source;
    };
    const remember = (source: object, target: object): void => {
        copies.set(source, target);
        remoteValues.add(target);
    };
    return copy(value, 0);
}

// ── One answer of a remote ──────────────────────────────────────────────────────────────────────

/** A step inside a value. */
export type DataKey = string | number;

/** What the remote said about the part it left out. */
export interface ICutFlags {
    readonly truncated?: boolean;
    readonly totalLength?: number;
    readonly shown?: number;
    readonly total?: number;
}

/** What the walk wants from a remote value: the keys that follow it in the path, and the size limit. */
export interface IRemoteAsk {
    readonly into: readonly DataKey[];
    readonly maxLength: number;
    /** The path calls the member. It matters for a live child, which the shape does not list. */
    readonly call?: boolean;
    /** The `kind` that the list of children gives for the item. Items of one kind are then taken to have one shape, so
     *  that a search does not ask for each. */
    readonly listedKind?: string;
    /** Only what a read shows is wanted, also of a node. */
    readonly asValue?: boolean;
}

export class RemoteAnswer {
    constructor(
        /** Marked as data (`asRemoteData`), or a proxy node when the keys led to one. */
        readonly value: unknown,
        /** How many keys of `IRemoteAsk.into` the remote followed; `value` is what it found there. */
        readonly followed: number,
        /** Set when the remote has nothing under the next key: the reason, or empty. `value` is void then. */
        readonly missing: string | undefined,
        readonly flags: ICutFlags,
        /** Asks for the value at `keys` below this one. Absent when asking again would act again. */
        readonly reread?: (keys: readonly DataKey[]) => Promise<RemoteAnswer>,
    ) {}
}

/** What arrived of a cut answer: `the remote sent 157 of 3000 entries`. */
export function describeCut(flags: ICutFlags): string {
    if (flags.shown !== undefined && flags.total !== undefined && flags.shown < flags.total) {
        return `${flags.shown} of ${flags.total} entries`;
    }
    return flags.totalLength !== undefined ? `a part (${flags.totalLength} characters in total)` : "a part";
}

// ── Reading a proxy node ────────────────────────────────────────────────────────────────────────

/**
 * The access to a proxy node that only the walk uses. The descriptor's own `provide`, `index` and
 * `summarize` give plain values, for everyone else; these give a `RemoteAnswer` with its flags, and
 * send the rest of the path along, so the remote answers for exactly what the path names.
 */
export interface IRemoteReader {
    /** What the remote declared for the node and everything below it. */
    readonly shape: IAiNodeShape;
    /** The remote says so when a value that is read turns out to be a node (`IAiVisionShape.nodes`). */
    readonly findsNodes: boolean;
    provide(name: string, ask: IRemoteAsk): { value: unknown } | undefined;
    index(key: DataKey, ask: IRemoteAsk): unknown;
    summarize(ask: IRemoteAsk): Promise<RemoteAnswer>;
}

const readers = new WeakMap<IAiVisionDescriptor, IRemoteReader>();

export function registerRemoteReader(descriptor: IAiVisionDescriptor, reader: IRemoteReader): void {
    readers.set(descriptor, reader);
}

export function remoteReader(descriptor: IAiVisionDescriptor | undefined): IRemoteReader | undefined {
    return descriptor && readers.get(descriptor);
}

// ── Lists of children ───────────────────────────────────────────────────────────────────────────

const childTotals = new WeakMap<readonly IAiChild[], number>();

/** Records how many children the remote has, when it sent only the first of them. */
export function setChildrenTotal(children: readonly IAiChild[], total: number): void {
    if (total > children.length) childTotals.set(children, total);
}

/** How many children there are; more than `children.length` when the list came cut. */
export function childrenTotal(children: readonly IAiChild[]): number {
    return childTotals.get(children) ?? children.length;
}
