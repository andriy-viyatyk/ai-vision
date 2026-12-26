import { approvalGuard } from "./approval.js";
import type { IApprovalOptions } from "./approval.js";
import { errCode, errMessage, PathError } from "./errors.js";
import type { CallErrorReason } from "./errors.js";
import { buildErrorHint, buildHint, IHint } from "./hint.js";
import { formatPath } from "./path-parser.js";
import { isMemberListSeen } from "./types.js";
import { carryOut, planRequest } from "./request.js";
import { lengthLimit } from "./result-shaper.js";
import type { IShapedResult } from "./result-shaper.js";
import { About, Walk } from "./walk.js";
import type { IAiEventsBlock } from "./events.js";

/**
 * The AiVision resolver: takes one request, walks its path from a root (`walk.ts`), and answers with
 * the value there plus a hint about the node it landed on.
 *
 * Process-agnostic: any host can resolve against its own object root with this code.
 *
 * - What the request itself makes impossible is refused before the walk starts, so nothing has run.
 * - A request that says `args` or `value` calls or assigns, or its answer says that nothing was done.
 * - With an approval hook, nothing is called or assigned before the hook has allowed it (`approval.ts`).
 * - The caller always gets an envelope, also when code of the app throws: before the result exists
 *   that is an `error`; afterwards it is a `warning` next to the result.
 */

export type HintMode = "auto" | "always" | "never";

export interface ICallRequest {
    path: string;
    /** Arguments for the last segment when it is a call. Inline `()` literals next to different
     *  `args` are refused, and nothing is called. */
    args?: unknown[];
    /** Assign to the last segment (a writable property). */
    value?: unknown;
    hints?: HintMode;
    /** Characters of the result, also of `$help` and `$describe`. Default 20,000, as for anything that
     *  is not a positive number. `Infinity` gives a program the whole value. */
    maxLength?: number;
}

export interface ICallResult {
    path: string;
    result?: unknown;
    /** The requested action is still running because a newly opened dialog needs an answer. */
    pending?: boolean;
    /** Visible application UI that needs the agent's attention before it can continue. */
    attention?: { text: string };
    /** What changed since this caller last looked; a sibling of `attention`, not a replacement. */
    events?: IAiEventsBlock;
    /** Something is missing in `result`; see `IShapedResult` for the next three. */
    truncated?: boolean;
    totalLength?: number;
    shown?: number;
    total?: number;
    /** A method on the path ran, and runs again when the call is repeated. Set next to `truncated`, and when
     *  an approval was needed further on and not given (`reason` is `denied` or `changed`). */
    called?: boolean;
    hint?: IHint;
    /** What a `$help` answer adds to the session's seen set, as `IHint.seen` does for a hint. `resolveCall` adds it to
     *  the set it was given; a host that rebuilds the set adds every entry of both. */
    seen?: readonly string[];
    warning?: string;
    error?: string;
    /** On error: why the library refused. Absent when code of the app or a remote failed. `denied` is the decision of
     *  the app or its user: the same request will not do better. */
    reason?: CallErrorReason;
    /**
     * On error: the thrown error's own string `code` (e.g. `"rejected"`, `"ENOENT"`), when it had
     * one. Absent for uncoded errors and for the resolver's own path errors.
     */
    code?: string;
    /** On error: the longest prefix of the path that did resolve. */
    resolvedUpTo?: string;
}

/**
 * Per-session memory of the member lists that the agent has received. A host that rebuilds the set, for example
 * in another process, adds every entry of `hint.seen` and of `seen`.
 */
export type SeenKinds = Set<string>;

/** How the host lets a call run. None of it comes from the agent: never fill it from the request. */
export interface ICallOptions extends IApprovalOptions {}

/** What goes into the envelope next to `path`. */
type Answer = Omit<ICallResult, "path">;

export async function resolveCall(
    root: unknown,
    request: ICallRequest,
    seenKinds: SeenKinds = new Set(),
    options: ICallOptions = {},
): Promise<ICallResult> {
    if ((seenKinds as ICallOptions | null)?.approve !== undefined) {
        // Without this the hook would be ignored, and the call would run.
        throw new TypeError("resolveCall(root, request, seenKinds, options): \"approve\" belongs into the fourth argument.");
    }
    const path = request.path ?? "";
    const walk = new Walk(root, { maxLength: lengthLimit(request.maxLength), guard: approvalGuard(options) });
    const hints = new Hints(walk, seenKinds, request.hints ?? "auto");
    try {
        const found = await answer(walk, request, hints);
        return { path, ...found, ...(found.truncated && walk.called ? { called: true } : {}) };
    } catch (error) {
        return { path, ...await failure(walk, error, hints) };
    }
}

async function answer(walk: Walk, request: ICallRequest, hints: Hints): Promise<Answer> {
    const plan = planRequest(request);
    if ("error" in plan) {
        if (plan.reason !== "invalid-path") return { ...plan };
        const { hint } = await hints.node();
        return { ...plan, resolvedUpTo: "", ...(hint ? { hint } : {}) };
    }
    const { assigned, warning } = await carryOut(walk, plan);
    if (plan.about) return { ...await explain(walk, plan.about, hints), ...(warning ? { warning } : {}) };
    return assigned ? { result: { ok: true } } : shown(walk, hints, warning);
}

async function explain(walk: Walk, about: About, hints: Hints): Promise<Answer> {
    const text = await walk.explain(about, hints.sent);
    if (text) {
        hints.record(text.seen);
        return text;
    }
    const action = about === "help" ? "explain" : "describe";
    return {
        error: `"${walk.address || "(root)"}" has no AiVision descriptor; nothing to ${action}. Its value is shown instead.`,
        reason: "not-described",
        ...await walk.read(),
    };
}

/** The value where the walk ended, with a hint. */
async function shown(walk: Walk, hints: Hints, argumentWarning?: string): Promise<Answer> {
    let shaped: IShapedResult | undefined;
    let unreadable: unknown;
    try {
        shaped = await walk.read();
    } catch (error) {
        unreadable = error;
    }
    const { hint, warning: hintWarning } = await hints.node();
    let resultWarning: string | undefined;
    if (!shaped) {
        // The value cannot be shown. For a read that is the answer. After a call the action is done,
        // and an agent that got an error would repeat it.
        if (walk.path.at(-1)?.type !== "call") {
            return { ...errorFields(unreadable), resolvedUpTo: formatPath(walk.path.slice(0, -1)), ...(hint ? { hint } : {}) };
        }
        resultWarning = `The call ran, but its result could not be read: ${errMessage(unreadable)}`;
        shaped = { result: { kind: hint?.kind ?? "unreadable", note: resultWarning } };
    }
    const warning = [argumentWarning, resultWarning, hintWarning].filter(Boolean).join("\n");
    return {
        ...shaped,
        ...(warning ? { warning } : {}),
        ...(hint ? { hint } : {}),
    };
}

/** The answer when the walk stopped, with the hint for the node where it did. */
async function failure(walk: Walk, error: unknown, hints: Hints): Promise<Answer> {
    const { hint } = error instanceof PathError ? await hints.forError(error) : await hints.node();
    const { reason } = errorFields(error);
    return {
        ...errorFields(error),
        ...(walk.called && (reason === "denied" || reason === "changed") ? { called: true } : {}),
        resolvedUpTo: walk.address,
        ...(hint ? { hint } : {}),
    };
}

function errorFields(error: unknown): Pick<ICallResult, "error" | "reason" | "code"> {
    const code = errCode(error);
    return {
        error: errMessage(error),
        ...(error instanceof PathError ? { reason: error.reason } : {}),
        ...(code ? { code } : {}),
    };
}

type HintBuilder = (...args: Parameters<typeof buildHint>) => Promise<IHint | undefined>;

/**
 * The hint about the node where the walk is, recorded in the session set once it is built. A hint is an
 * extra: when code of the app fails while it is built, the answer goes out without it and `warning` says so.
 */
class Hints {
    constructor(
        private readonly walk: Walk,
        private readonly seenKinds: SeenKinds,
        private readonly mode: HintMode,
    ) {}

    /** The member lists that need not be sent again; `undefined` when the agent asks for all of them. */
    get sent(): ReadonlySet<string> | undefined {
        return this.mode === "always" ? undefined : this.seenKinds;
    }

    record(seen: readonly string[] | undefined): void {
        for (const entry of seen ?? []) this.seenKinds.add(entry);
    }

    node(): Promise<{ readonly hint?: IHint; readonly warning?: string }> {
        return this.build(buildHint);
    }

    async forError(error: PathError): Promise<{ readonly hint?: IHint }> {
        if (error.hint === "none" && this.mode !== "always") return {};
        if (error.hint === "node") return this.build(buildHint);
        return this.build(async (path, descriptor, includeMembers, relative, seen) => {
            // The message alone says what is wrong with a call; the names would not help.
            if (!includeMembers && error.reason === "not-callable") return undefined;
            return buildErrorHint(path, descriptor, includeMembers, relative, seen, error.reason === "not-writable" ? "writable" : "all");
        });
    }

    private async build(builder: HintBuilder): Promise<{ readonly hint?: IHint; readonly warning?: string }> {
        if (this.mode === "never") return {};
        try {
            const { descriptor } = this.walk;
            if (!descriptor) return {};
            const always = this.mode === "always";
            // Below what a method returned, the path of the request would run the method again.
            const path = this.walk.called ? this.walk.canonicalPath() : descriptor.identity?.() ?? this.walk.address;
            const hint = await builder(
                path ?? "",
                descriptor,
                always || !isMemberListSeen(this.seenKinds, descriptor),
                path === undefined,
                this.sent, // "always" prints every shared member group in full
            );
            this.record(hint?.seen);
            return hint ? { hint } : {};
        } catch (error) {
            return { warning: `The hint for this node could not be built: ${errMessage(error)}` };
        }
    }
}
