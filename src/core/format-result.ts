import { errMessage } from "./errors.js";
import { parsePath } from "./path-parser.js";
import type { ICallResult } from "./resolver.js";
import { isImageRecord } from "./result-shaper.js";

/**
 * The text of an answer for the agent. The envelope of `resolveCall` is data for the host; this says
 * all of it in blocks that a tool result can carry, so that a cut, a warning or an event is not lost
 * on the way.
 */

/** One block of a tool result, in the form MCP uses. */
export type ICallContent =
    | { readonly type: "text"; readonly text: string }
    | { readonly type: "image"; readonly data: string; readonly mimeType: string };

/**
 * What a block says. `body` is the value; with an `image` block next to it, the image's other fields.
 * `truncated` says what is missing from the body and how to get it.
 */
export type CallBlockRole =
    | "pending" | "attention" | "events" | "error" | "body" | "image" | "truncated" | "warning" | "hint";

export interface IFormattedCall {
    /** Never empty. */
    readonly content: ICallContent[];
    /** The role of each block of `content`, in the same order, for a host that adds, drops or caps blocks. */
    readonly roles: CallBlockRole[];
    readonly isError: boolean;
}

export interface IFormatOptions {
    /** Spaces per level of a structured value. Default 2, which is what `maxLength` counts; 0 is compact. */
    readonly indent?: number;
}

export function formatCallResult(answer: ICallResult, options: IFormatOptions = {}): IFormattedCall {
    const content: ICallContent[] = [];
    const roles: CallBlockRole[] = [];
    const add = (role: CallBlockRole, block: ICallContent): void => {
        roles.push(role);
        content.push(block);
    };
    const text = (role: CallBlockRole, value: string): void => add(role, { type: "text", text: value });

    const failed = answer.error !== undefined && !answer.pending;
    if (answer.pending) text("pending", "Pending: the action has started and waits for an answer. Give the answer, then read the state again. Do not repeat the call.");
    if (answer.attention?.text) text("attention", answer.attention.text);
    // Some clients join the blocks, so the ones with several lines have a border of their own.
    if (answer.events?.text) text("events", `--- events ---\n${answer.events.text}\n--- end events ---`);
    if (answer.error !== undefined) text("error", errorText(answer));

    // An error may come with a value, and only a finished call without one answers "nothing".
    if (answer.result !== undefined || (!failed && !answer.pending)) {
        if (isImageRecord(answer.result)) {
            const { data, ...details } = answer.result;
            text("body", valueText(details, options.indent));
            add("image", { type: "image", data, mimeType: answer.result.mimeType });
        } else {
            text("body", valueText(answer.result, options.indent));
        }
        if (answer.truncated) text("truncated", cutText(answer));
    }
    if (answer.warning) text("warning", `Warning: ${answer.warning}`);
    if (answer.hint?.text) text("hint", `--- hint (${answer.hint.kind}) ---\n${answer.hint.text}`);
    return { content, roles, isError: failed };
}

function errorText({ error, code, resolvedUpTo }: ICallResult): string {
    const message = error?.trim() ? error : "The call failed without a message.";
    return `Error${code ? ` [${code}]` : ""}: ${message}${resolvedUpTo ? ` (resolved up to "${resolvedUpTo}")` : ""}`;
}

/** A text as it is, because its line breaks matter to the reader; an empty one is visible as `""`. */
function valueText(value: unknown, indent = 2): string {
    if (typeof value === "string" && value) return value;
    try {
        return JSON.stringify(value ?? null, null, indent) ?? "null";
    } catch (error) {
        return `(This value cannot be written as JSON: ${errMessage(error)})`;
    }
}

/** What is missing in `result`, and the call that gets it. */
function cutText(answer: ICallResult): string {
    const { result, totalLength, shown, total, called } = answer;
    const again = (maxLength: string): string =>
        `call again with ${maxLength}${called ? "; the method then runs again" : ""}`;
    const larger = again("a larger maxLength");
    if (typeof result === "string") {
        return totalLength === undefined
            ? `[Cut: only the first part is shown. For more, ${larger}.]`
            : `[Cut: the first ${result.length} of ${totalLength} characters are shown. For all of it, ${again(`maxLength ${totalLength}`)}.]`;
    }
    if (shown === undefined || total === undefined || shown >= total) {
        const alone = called ? "" : "read that part by its own path, or ";
        return `[Cut: something inside is shortened; a mark or a total there says what is missing. For more, ${alone}${larger}.]`;
    }
    const list = Array.isArray(result);
    const item = list ? itemPath(answer, shown) : undefined;
    return `[Cut: ${shown} of ${total} ${list ? "items" : "fields"} are shown. For more, ${item ? `read one item, as in ${item}, or ` : ""}${larger}.]`;
}

/** The path of an item of the list at `path`, when that is data: then its items are read by number. */
function itemPath({ path, hint, called }: ICallResult, position: number): string | undefined {
    if (hint || called) return undefined;
    try {
        const last = parsePath(path).at(-1);
        return last?.type === "member" || last?.type === "index" ? `${path.trim()}[${position}]` : undefined;
    } catch {
        return undefined;
    }
}
