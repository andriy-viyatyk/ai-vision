import { errMessage, PathError } from "./errors.js";
import { isRemoteData } from "./remote-data.js";
import { shapeResult } from "./result-shaper.js";
import { clip, oneLine, sentence } from "./text.js";
import { getAiVision } from "./types.js";
import type { IAiMember } from "./types.js";
import { isDate, isMap, isPlainObject, isSet } from "./value-kind.js";

/**
 * Approval: the app decides about each thing that a path would do, before it is done.
 *
 * This file has the question, the answer and the texts. When the question comes, and what is checked again after
 * the answer, is in `walk.ts`: every effect of a path passes there.
 */

/** What a path does to a node: read a member or an item, assign a property, call a method. */
export type CallAction = "read" | "write" | "call";

/** One thing that a call is about to do. It cannot be changed: what is shown here is what runs. */
export interface IApprovalRequest {
    readonly action: CallAction;
    /**
     * The action on one line, for a dialog: `Call pages[0].close({"force":true}) — CAUTION: unsaved text is lost.
     * Closes the page.` At most `APPROVAL_TEXT_LIMIT` characters; long arguments are shortened, with a mark.
     * What a remote says about its own member is in quotes, with the name of who said it.
     */
    readonly text: string;
    /**
     * What to remember for "always allow this": the same for the same action on the same member of the same node,
     * whatever the arguments. It changes with the member's `caution` and with `origin`. **Absent when the place
     * cannot be recognized again**: below the result of a method, or behind a position such as `rows[0]`, which
     * is another row tomorrow. Then ask each time.
     */
    readonly key?: string;
    /** The member or item as the path names it, without its arguments: `pages[0].close`. */
    readonly path: string;
    /** The same from the nearest node that knows its own path (`identity`): `pages["a1"].close`. Absent below the
     *  result of a method. A position that no `identity` replaces is still in it. */
    readonly canonicalPath?: string;
    /** `kind` of the node. Absent for a value without a descriptor (`undescribed: "open"`). */
    readonly kind?: string;
    /** The member as the descriptor declares it, with its `caution` and any field of your own. Absent for an item
     *  and for a live child that is not listed with a call. */
    readonly member?: IAiMember;
    /** Who wrote the node and its texts, when it is not the host: `page`. `remote` for a remote without a name.
     *  **Absent means that it is the host's own.** */
    readonly origin?: string;
    /** `call`: the arguments. */
    readonly args?: readonly unknown[];
    /** `write`: the new value. */
    readonly value?: unknown;
}

/** `true` allows. `false` denies, and a text denies and tells the agent why. Anything else denies too. */
export type ApprovalAnswer = boolean | string;

/** Decides about one action. It may wait for the user. When it throws, the action is denied. */
export type ApprovalHook = (request: IApprovalRequest) => ApprovalAnswer | Promise<ApprovalAnswer>;

export interface IApprovalOptions {
    /**
     * Asked before every assignment and every method call, also one in the middle of a path, and before a read of
     * a member that has a `caution` and is not a `node`. Nothing is done unless it answers `true`.
     */
    readonly approve?: ApprovalHook;
    /** Ask about every other read too: each member and item that a path reads, also a node on the way. */
    readonly approveReads?: boolean;
}

// ── The guard of a walk ─────────────────────────────────────────────────────────────────────────

/** One effect in front of a guard. */
export interface IPlannedEffect {
    /** An approval hook is asked about it, whatever its options. */
    readonly sensitive: boolean;
    /** It ends the path: what follows, if anything, is only read from the value. */
    readonly last: boolean;
    describe(): IApprovalRequest;
}

/** Stands in front of every effect of a walk. It throws to stop the walk there. */
export interface IGuard {
    /** True when the effect has to wait for `decide`. */
    meet(effect: IPlannedEffect): boolean;
    /** Returns when the effect is allowed. */
    decide?(request: IApprovalRequest): Promise<void>;
}

/** Reading a `node` is safe by declaration; its `caution` is about what its members do. */
export function isSensitive(action: CallAction, member: { readonly caution?: string; readonly node?: unknown } | undefined): boolean {
    return action !== "read" || (!!member?.caution && !member.node);
}

/** The guard that asks the app. None when there is no hook; a hook that is not a function denies. */
export function approvalGuard({ approve, approveReads }: IApprovalOptions): IGuard | undefined {
    if (approve === undefined) return undefined;
    return {
        meet: effect => effect.sensitive || !!approveReads,
        async decide(request) {
            let answer: unknown;
            try {
                answer = await approve(request);
            } catch (error) {
                throw denial(request, `the app could not decide about it (${errMessage(error)})`);
            }
            if (answer === true) return;
            if (answer === false) throw denial(request);
            if (typeof answer === "string") throw denial(request, answer.trim());
            throw denial(request, `its approval hook answered ${answer === null ? "null" : typeof answer} and not true`);
        },
    };
}

/** For a walk that nobody asked for: it does nothing that a hook would be asked about. */
export const READ_ONLY_GUARD: IGuard = {
    meet(effect) {
        if (effect.sensitive) throw new PathError("Only a call may do this.", "denied");
        return false;
    },
};

const NOUNS: Readonly<Record<CallAction, string>> = { read: "read", write: "assignment", call: "call" };

function denial({ action, path }: IApprovalRequest, why?: string): PathError {
    const reason = why ? `: ${why.replace(/[.\s]+$/, "")}` : "";
    return new PathError(
        `Not approved: the app or its user denied this ${NOUNS[action]} of "${path}"${reason}. It was not done. ` +
        "Do not repeat it and do not look for another way to do the same; go on without it, or ask the user.",
        "denied",
        "none",
    );
}

/** The error when an action was approved, but is not what it was when the question was asked. */
export function outdated({ action, path }: IApprovalRequest, what: string, advice = "Read it again first; a new request is a new question."): PathError {
    return new PathError(
        `Approved, but not done: while the answer was awaited, ${what}. This ${NOUNS[action]} of "${path}" did not run. ${advice}`,
        "changed",
    );
}

// ── The request ─────────────────────────────────────────────────────────────────────────────────

/** Most characters of `IApprovalRequest.text`. */
export const APPROVAL_TEXT_LIMIT = 600;
const PATH_LIMIT = 140;
const DATA_LIMIT = 160;
const CAUTION_LIMIT = 160;
const SUMMARY_LIMIT = 90;
const ORIGIN_LIMIT = 40;

/** Everything of a request that its texts are not made from. */
export type RequestFacts = Omit<IApprovalRequest, "text" | "key"> & {
    /** The canonical path has a position in it. */
    readonly positional: boolean;
};

export function approvalRequest({ positional, ...facts }: RequestFacts): IApprovalRequest {
    const { action, canonicalPath, member, origin, args, value } = facts;
    const key = canonicalPath === undefined || positional
        ? undefined
        : JSON.stringify([action, canonicalPath, member?.caution ?? null, origin ?? null]);
    return Object.freeze({
        ...facts,
        text: actionText(facts),
        ...(key ? { key } : {}),
        ...(args ? { args: copyData(args, true) as readonly unknown[] } : {}),
        ...(action === "write" ? { value: copyData(value, true) } : {}),
    });
}

/** True when the question would read the same now. */
export function isSameRequest(before: IApprovalRequest, now: IApprovalRequest): boolean {
    const facts = ({ path, canonicalPath, kind, origin, member }: IApprovalRequest): string => JSON.stringify([
        path, canonicalPath, kind, origin,
        member && [member.kind, member.signature, member.summary, member.caution, !!member.writable],
    ]);
    return facts(before) === facts(now);
}

function actionText({ action, path, member, origin, args, value }: Omit<RequestFacts, "positional">): string {
    const place = clipMiddle(path, PATH_LIMIT);
    const what = action === "call" ? `Call ${place}(${argumentsText(args ?? [])})`
        : action === "write" ? `Set ${place} to ${dataText(value)}`
            : `Read ${place}`;
    const said = [
        member?.caution ? sentence(`CAUTION: ${clip(oneLine(member.caution), CAUTION_LIMIT)}`) : "",
        member?.summary ? sentence(clip(oneLine(member.summary), SUMMARY_LIMIT)) : "",
    ].filter(Boolean).join(" ");
    if (!origin) return visible(said ? `${what} — ${said}` : what);
    // In quotes, so that nothing a remote writes reads as a sentence of the host.
    const author = clip(oneLine(origin), ORIGIN_LIMIT);
    return visible(`${what} — it belongs to the ${author}${said ? `, which says: ${JSON.stringify(said)}` : ""}`);
}

/** Every argument is in it, a long one shortened. */
function argumentsText(args: readonly unknown[]): string {
    const { result, total = 0, shown = total } = shapeResult(args, DATA_LIMIT);
    const list = (result as readonly unknown[]).map(item => JSON.stringify(item)).join(", ");
    return clip(shown < total ? `${list}, … ${total - shown} more` : list, DATA_LIMIT * 2);
}

function dataText(value: unknown): string {
    const { result, total = 0, shown = total } = shapeResult(value, DATA_LIMIT);
    const text = clip(JSON.stringify(result), DATA_LIMIT * 2);
    return shown < total ? `${text} (${total - shown} more)` : text;
}

/** The member at the end of a path says the most, so a long path loses its middle. */
function clipMiddle(text: string, limit: number): string {
    if (text.length <= limit) return text;
    const end = Math.floor(limit * 0.6);
    return `${text.slice(0, limit - end - 1)}…${text.slice(-end)}`;
}

/** Characters that change what a reader sees around them: controls and marks of the writing direction. */
const DECEPTIVE = /[\u0000-\u001f\u007f-\u009f\u061c\u200b\u200e\u200f\u2028\u2029\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;

function visible(text: string): string {
    return clip(text.replace(DECEPTIVE, character => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`), APPROVAL_TEXT_LIMIT);
}

/**
 * A copy of plain data at every level: objects, arrays, maps, sets and dates. Anything else in it (an instance of
 * a class, a function, a node of the model) stays the same object. A caller that keeps its arguments cannot
 * change through them what was approved.
 */
export function copyData(value: unknown, freeze = false): unknown {
    const copies = new Map<object, object>();
    const copy = (source: unknown): unknown => {
        // Data of a remote keeps the mark that says so, which a copy would not have.
        if (typeof source !== "object" || source === null || isRemoteData(source)) return source;
        const known = copies.get(source);
        if (known) return known;
        const keep = <T extends object>(target: T): T => {
            copies.set(source, target);
            return target;
        };
        if (Array.isArray(source)) {
            const items = keep<unknown[]>([]);
            for (const item of source) items.push(copy(item));
            return freeze ? Object.freeze(items) : items;
        }
        if (isDate(source)) return keep(new Date(Date.prototype.getTime.call(source)));
        if (isMap(source)) {
            const entries = keep(new Map<unknown, unknown>());
            Map.prototype.forEach.call(source, (item, key) => entries.set(copy(key), copy(item)));
            return entries;
        }
        if (isSet(source)) {
            const items = keep(new Set<unknown>());
            Set.prototype.forEach.call(source, item => items.add(copy(item)));
            return items;
        }
        if (!isPlainObject(source) || getAiVision(source)) return source;
        const record = keep<Record<string, unknown>>({});
        for (const [key, item] of Object.entries(source)) {
            // Not a plain assignment, because a key may be `__proto__`.
            Object.defineProperty(record, key, { value: copy(item), enumerable: true, configurable: true, writable: true });
        }
        return freeze ? Object.freeze(record) : record;
    };
    return copy(value);
}
