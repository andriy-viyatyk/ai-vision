/**
 * Why the library itself ended a call. Absent on an answer whose error came from code of the app or from a
 * remote model.
 *
 * - `invalid-path`: the path cannot be parsed. `invalid-request`: `args` or `value` do not fit the path.
 *   With these two nothing was looked at.
 * - `unknown-member`: a node has no member of this name. `no-item`: a node or plain data has nothing
 *   under this key.
 * - `not-callable`, `not-writable`: it is there, but a path cannot call it or assign to it.
 * - `not-described`: `$help` or `$describe` of a value that has no descriptor.
 * - `restricted`: a node on the path is closed (`IAiVisionDescriptor.restricted`).
 * - `denied`: the approval hook did not allow it. `changed`: it did, but what was approved is not there any more.
 */
export type CallErrorReason =
    | "invalid-path"
    | "invalid-request"
    | "unknown-member"
    | "no-item"
    | "not-callable"
    | "not-writable"
    | "not-described"
    | "restricted"
    | "denied"
    | "changed";

/** The library refuses to go on along a path, as opposed to code of the app that threw. */
export class PathError extends Error {
    /** @param hint what to send with it about the node: the usual hint, the member list for a wrong
     *   name, or nothing because the message says it all. */
    constructor(message: string, readonly reason: CallErrorReason, readonly hint: "node" | "members" | "none" = "node") {
        super(message);
        this.name = "PathError";
    }
}


/**
 * Best-effort human-readable message for an unknown catch value.
 */
export function errMessage(e: unknown, fallback = "Unexpected error"): string {
    if (typeof e === "string") return e.trim() || fallback;
    const message = (e as { message?: unknown } | null | undefined)?.message;
    if (typeof message === "string" && message.trim()) return message;
    if (e === null || e === undefined) return fallback;
    try {
        const text = String(e);
        return text && text !== "[object Object]" ? text : fallback;
    } catch {
        return fallback; // an object that has no text form, e.g. one without a prototype
    }
}

/**
 * The machine-readable code of an unknown catch value: its own non-empty string `code`
 * (e.g. `Object.assign(new Error(message), { code: "rejected" })`), else `undefined`.
 */
export function errCode(e: unknown): string | undefined {
    if (typeof e !== "object" || e === null) return undefined;
    const code = (e as { code?: unknown }).code;
    return typeof code === "string" && code.trim() ? code : undefined;
}
