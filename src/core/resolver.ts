import { buildErrorHint, buildHint, IHint } from "./hint.js";
import { formatPath, parsePath, PathSegment, PathSyntaxError } from "./path-parser.js";
import { lengthLimit } from "./result-shaper.js";
import type { IShapedResult } from "./result-shaper.js";
import { About, PathError, splitPath, Walk } from "./walk.js";
import { noArgumentsWarning } from "./argument-validation.js";
import { errCode, errMessage } from "./errors.js";
import type { IAiEventsBlock } from "./events.js";

/**
 * The AiVision resolver: takes one request, walks its path from a root (`walk.ts`), and answers with
 * the value there plus a hint about the node it landed on.
 *
 * Process-agnostic: any host can resolve against its own object root with this code.
 *
 * - What the request itself makes impossible is refused before the walk starts, so nothing has run.
 * - A request that says `args` or `value` calls or assigns, or its answer says that nothing was done.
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
    /** Next to `truncated`: a method on the path ran, and runs again when the call is repeated. */
    called?: boolean;
    hint?: IHint;
    warning?: string;
    error?: string;
    /**
     * On error: the thrown error's own string `code` (e.g. `"rejected"`, `"ENOENT"`), when it had
     * one. Absent for uncoded errors and for the resolver's own path errors.
     */
    code?: string;
    /** On error: the longest prefix of the path that did resolve. */
    resolvedUpTo?: string;
}

/**
 * Per-session memory of which kinds' member lists the agent has already received. It also holds
 * one `$group:<key>` entry (`memberGroupSeenKey`) per shared member group printed in full; a host
 * that rebuilds the set across processes records `hint.kind` and every `hint.groups` entry.
 */
export type SeenKinds = Set<string>;

/** What goes into the envelope next to `path`. */
type Answer = Omit<ICallResult, "path">;

export async function resolveCall(root: unknown, request: ICallRequest, seenKinds: SeenKinds = new Set()): Promise<ICallResult> {
    const path = request.path ?? "";
    const walk = new Walk(root, lengthLimit(request.maxLength));
    const hints = new Hints(walk, seenKinds, request.hints ?? "auto");
    try {
        return { path, ...await answer(walk, path, request, hints) };
    } catch (error) {
        return { path, ...await failure(walk, error, hints) };
    }
}

async function answer(walk: Walk, path: string, request: ICallRequest, hints: Hints): Promise<Answer> {
    let segments: PathSegment[];
    try {
        segments = parsePath(path);
    } catch (error) {
        const message = error instanceof PathSyntaxError ? error.message : errMessage(error);
        const { hint } = await hints.node();
        return { error: `Invalid path: ${message}`, resolvedUpTo: "", ...(hint ? { hint } : {}) };
    }
    const refusal = refusalOf(segments, request);
    if (refusal) return { error: refusal };

    const { steps, about } = splitPath(segments);
    if (about) {
        await walk.follow(steps);
        return explain(walk, about);
    }
    const last = steps.at(-1);
    if (hasValue(request) && last?.type === "member") {
        await walk.follow(steps.slice(0, -1));
        await assign(walk, last.name, request.value);
        return { result: { ok: true } };
    }
    if (request.args && last?.type === "call") {
        await walk.follow([...steps.slice(0, -1), { ...last, args: request.args }]);
        return shown(walk, hints);
    }
    await walk.follow(steps);
    if (!request.args) return shown(walk, hints);
    if (walk.method) {
        await walk.callNamed(request.args);
        return shown(walk, hints);
    }
    // Models often send `args: []` along with a read. The answer is the value, and it says that nothing ran.
    return shown(walk, hints, last?.type === "member"
        ? noArgumentsWarning(last.name, request.args)
        : `Nothing was called: "${walk.address}" is a value, not a method. Read it without "args".`);
}

/** The checks that need no walk: a request that contradicts itself must not run a call on its path first. */
function refusalOf(segments: readonly PathSegment[], request: ICallRequest): string | undefined {
    const { args } = request;
    const target = segments.at(-1);
    if (hasValue(request)) {
        if (args) return "\"args\" and \"value\" are mutually exclusive: call a method, or assign a property, not both.";
        if (!target || target.type === "call" || target.type === "index") return "\"value\" needs a path ending in a writable property name.";
    }
    if (args && !target) return "\"args\" needs a path ending in a method.";
    if (args && target?.type === "call" && target.args.length > 0 && !sameArguments(target.args, args)) {
        return "Different arguments are given in the path and in \"args\". Nothing was called. Write the path without them and pass them in \"args\".";
    }
    return undefined;
}

function hasValue(request: ICallRequest): boolean {
    return Object.hasOwn(request, "value") && request.value !== undefined;
}

/** Inline arguments are JSON literals, so equal JSON is equal arguments. */
function sameArguments(inline: readonly unknown[], args: readonly unknown[]): boolean {
    try {
        return JSON.stringify(inline) === JSON.stringify(args);
    } catch {
        return false; // a value JSON cannot hold was not written in the path
    }
}

async function assign(walk: Walk, name: string, value: unknown): Promise<void> {
    try {
        await walk.assign(name, value);
    } catch (error) {
        if (error instanceof PathError) throw error;
        const type = Array.isArray(value) ? "array" : typeof value;
        const advice = type === "object" || type === "array"
            ? " If the property holds text, pass \"value\" as a string (JSON.stringify structured data first)."
            : "";
        const reason = errMessage(error);
        const code = errCode(error);
        throw Object.assign(
            new Error(`Assigning ${type} to "${name}" failed: ${reason}${/[.!?]$/.test(reason) ? "" : "."}${advice}`),
            code ? { code } : {},
        );
    }
}

async function explain(walk: Walk, about: About): Promise<Answer> {
    const text = await walk.explain(about);
    if (text) return text;
    const action = about === "help" ? "explain" : "describe";
    return {
        error: `"${walk.address || "(root)"}" has no AiVision descriptor; nothing to ${action}. Its value is shown instead.`,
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
        ...(shaped.truncated && walk.called ? { called: true } : {}),
        ...(warning ? { warning } : {}),
        ...(hint ? { hint } : {}),
    };
}

/** The answer when the walk stopped, with the hint for the node where it did. */
async function failure(walk: Walk, error: unknown, hints: Hints): Promise<Answer> {
    const { hint } = error instanceof PathError ? await hints.forError(error) : await hints.node();
    return { ...errorFields(error), resolvedUpTo: walk.address, ...(hint ? { hint } : {}) };
}

function errorFields(error: unknown): Pick<ICallResult, "error" | "code"> {
    const code = errCode(error);
    return { error: errMessage(error), ...(code ? { code } : {}) };
}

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

    node(): Promise<{ readonly hint?: IHint; readonly warning?: string }> {
        return this.build(buildHint);
    }

    async forError(error: PathError): Promise<{ readonly hint?: IHint }> {
        if (error.hint === "none" && this.mode !== "always") return {};
        return this.build(error.hint === "node" ? buildHint : buildErrorHint);
    }

    private async build(builder: typeof buildHint): Promise<{ readonly hint?: IHint; readonly warning?: string }> {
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
                always || !this.seenKinds.has(descriptor.kind),
                path === undefined,
                always ? undefined : this.seenKinds, // "always" prints every shared member group in full
            );
            // Hosts that keep the set themselves record the same two from `IHint`.
            this.seenKinds.add(descriptor.kind);
            for (const key of hint.groups ?? []) this.seenKinds.add(key);
            return { hint };
        } catch (error) {
            return { warning: `The hint for this node could not be built: ${errMessage(error)}` };
        }
    }
}
