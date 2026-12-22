import { buildDescription, buildErrorHint, buildHelp, buildHint, buildMemberHelp, IHint } from "./hint.js";
import { findMemberSuggestions, formatSuggestions } from "./member-suggestion.js";
import { assertAppName, callAdvice, isLiveChildMember, memberInBrackets, memberSegment, readItem, readMember } from "./node-access.js";
import { formatPath, parsePath, PathSegment, PathSyntaxError } from "./path-parser.js";
import { DEFAULT_MAX_LENGTH, shapeResult } from "./result-shaper.js";
import { getAiVision, IAiMember, IAiVisionDescriptor } from "./types.js";
import { noArgumentsWarning } from "./argument-validation.js";
import { errCode, errMessage } from "./errors.js";
import type { IAiEventsBlock } from "./events.js";

/**
 * The AiVision resolver — walks the live object tree from a root along a parsed path and returns
 * the value there plus a hint about the node it landed on.
 *
 * Process-agnostic: any host can resolve against its own object root with this code.
 *
 * Rules the walk enforces:
 * - Every hop is awaited, so async facades need no special syntax.
 * - A node's `restricted()` text stops the walk; only `$help` and `$describe` are still answered.
 * - When a node has a descriptor, a member name must appear in `members` (or be a live child
 *   segment) — otherwise the error carries the member list, which is the self-correcting mechanism.
 *   Nodes without a descriptor (plain data) allow plain property access. What a name may reach at
 *   all, and when a name in brackets is a member name, is decided in `node-access.ts`.
 * - A name in brackets is only read: it never calls a method and never assigns.
 * - Only the member the agent named is touched. Discovery uses `members`/`children()` only.
 * - The caller always gets an envelope, also when code of the app throws outside a member: before
 *   the result exists that is an `error`; afterwards it is a `warning` next to the result.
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
    truncated?: boolean;
    totalLength?: number;
    shown?: number;
    total?: number;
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

interface ErrorAtOptions {
    forceMembers?: boolean;
    unknownMember?: string;
    /** The thrown error's code, carried into the envelope. */
    code?: string;
}

export async function resolveCall(root: unknown, request: ICallRequest, seenKinds: SeenKinds = new Set()): Promise<ICallResult> {
    const path = request.path ?? "";
    const walked: PathSegment[] = [];
    try {
        return await walkPath(root, path, request, seenKinds, walked);
    } catch (error) {
        return failure(path, error, walked);
    }
}

/** The envelope for code of the app that threw outside a member: a descriptor, a gate, a help text. */
function failure(path: string, error: unknown, walked: readonly PathSegment[]): ICallResult {
    const code = errCode(error);
    return { path, error: errMessage(error), ...(code ? { code } : {}), resolvedUpTo: formatPath(walked) };
}

/** @param walked filled as the walk proceeds, so `resolveCall` can say how far it came. */
async function walkPath(
    root: unknown,
    path: string,
    request: ICallRequest,
    seenKinds: SeenKinds,
    walked: PathSegment[],
): Promise<ICallResult> {
    const hintMode = request.hints ?? "auto";
    let segments: PathSegment[];
    try {
        segments = parsePath(path);
    } catch (error) {
        const message = error instanceof PathSyntaxError ? error.message : errMessage(error);
        const { hint } = await nodeHint("", root, seenKinds, hintMode);
        return { path, error: `Invalid path: ${message}`, resolvedUpTo: "", ...(hint ? { hint } : {}) };
    }

    const maxLength = request.maxLength ?? DEFAULT_MAX_LENGTH;
    const hasValue = Object.prototype.hasOwnProperty.call(request, "value") && request.value !== undefined;
    if (hasValue && request.args) {
        return { path, error: "\"args\" and \"value\" are mutually exclusive: call a method, or assign a property, not both." };
    }
    // Everything the request itself makes impossible is refused here, before the path runs a call.
    const target = segments.at(-1);
    if (hasValue && (!target || target.type === "call" || target.type === "index")) {
        return { path, error: "\"value\" needs a path ending in a writable property name." };
    }
    if (request.args && !target) {
        return { path, error: "\"args\" needs a path ending in a method." };
    }
    if (request.args && target?.type === "call" && target.args.length > 0 && !sameArguments(target.args, request.args)) {
        return { path, error: "Different arguments are given in the path and in \"args\". Nothing was called. Write the path without them and pass them in \"args\"." };
    }

    let current: unknown = root;
    let argumentWarning: string | undefined;
    let walkedContainsCall = false;
    let endsInCall = false;
    /** The declared member the last walked segment named (not called), for `<member>.$help`. */
    let lastMember: IAiMember | undefined;

    for (let i = 0; i < segments.length; i++) {
        const segment = segments[i];
        const isLast = i === segments.length - 1;
        const descriptor = getAiVision(current);

        if (segment.type === "help") {
            // `<path>.<member>.$help`: the member's own `help` comes first, ahead of the value's
            // node help; for a plain value it replaces the "no descriptor" error.
            const memberHelp = lastMember?.help?.trim()
                ? buildMemberHelp(formatPath(walked), lastMember)
                : undefined;
            if (!descriptor) {
                if (memberHelp) return { path, result: memberHelp };
                return { path, error: `"${formatPath(walked) || "(root)"}" has no AiVision descriptor; nothing to explain. Its value is shown instead.`, ...shapeResult(current, maxLength) };
            }
            const nodeHelp = await buildHelp(formatPath(walked), descriptor);
            return { path, result: memberHelp ? `${memberHelp}\n\n${nodeHelp}` : nodeHelp };
        }

        // Answered here, ahead of the restricted gate below, for the same reason `$help` is: a
        // restricted node still describes itself, it just resolves nothing underneath. The payload
        // carries `restricted` so a consumer can render the node without probing it.
        if (segment.type === "describe") {
            if (!descriptor) {
                return { path, error: `"${formatPath(walked) || "(root)"}" has no AiVision descriptor; nothing to describe. Its value is shown instead.`, ...shapeResult(current, maxLength) };
            }
            return { path, result: await buildDescription(formatPath(walked), descriptor) };
        }

        const restricted = descriptor?.restricted?.();
        if (restricted) {
            const { hint } = await nodeHint(formatPath(walked), current, seenKinds, hintMode, { walkedContainsCall });
            return { path, error: restricted, resolvedUpTo: formatPath(walked), ...(hint ? { hint } : {}) };
        }

        let invokedCall = false;
        let nextMember: IAiMember | undefined;
        let step: PathSegment = segment;
        try {
            const bracketName = segment.type === "index"
                ? await memberInBrackets(current, descriptor, segment.key)
                : undefined;
            if (segment.type === "index" && bracketName === undefined) {
                const next = readItem(current, descriptor, segment.key);
                if (next === undefined) {
                    return await errorAt(path, walked, current, seenKinds, hintMode, `No item ${JSON.stringify(segment.key)} in "${formatPath(walked) || "(root)"}".`, {}, walkedContainsCall);
                }
                current = await next;
            } else {
                const name = segment.type === "index" ? bracketName! : segment.name; // the branch above took the items
                step = segment.type === "index" ? memberSegment(name) : segment;
                if (current === null || current === undefined || (typeof current !== "object" && typeof current !== "function")) {
                    return await errorAt(path, walked, current, seenKinds, hintMode, `"${formatPath(walked)}" is a primitive value; it has no member "${name}".`, {}, walkedContainsCall);
                }
                const member = descriptor?.members.find(m => m.name === name);
                if (descriptor && !member && !await isLiveChildMember(descriptor, name)) {
                    return await errorAt(path, walked, current, seenKinds, hintMode, `"${name}" is not a member of ${descriptor.kind}.`, { forceMembers: true, unknownMember: name }, walkedContainsCall);
                }

                if (isLast && hasValue && segment.type === "member") {
                    assertAppName(current, name);
                    if (descriptor && !member?.writable) {
                        return await errorAt(path, walked, current, seenKinds, hintMode, `"${name}" is not writable on ${descriptor.kind}.`, { forceMembers: true }, walkedContainsCall);
                    }
                    // MCP clients parse `value` as JSON, so an agent that means to write *text* that
                    // happens to be JSON cannot get a string through: whatever it sends arrives here
                    // already parsed into an object. Telling it to "stringify first" is advice it
                    // cannot follow — the client just parses the result again. So when the property
                    // currently holds a string and an object or array arrives, serialize it rather
                    // than failing. This preserves the call contract for string-valued properties
                    // when structured JSON arrives through a JSON-only transport.
                    let valueToAssign = request.value;
                    const incomingIsStructured = typeof valueToAssign === "object" && valueToAssign !== null;
                    if (incomingIsStructured && typeof (current as Record<string, unknown>)[name] === "string") {
                        valueToAssign = JSON.stringify(valueToAssign, null, 2);
                    }
                    try {
                        (current as Record<string, unknown>)[name] = valueToAssign;
                    } catch (error) {
                        const valueType = Array.isArray(request.value) ? "array" : typeof request.value;
                        return await errorAt(path, walked, current, seenKinds, hintMode,
                            `Assigning ${valueType} to "${name}" failed: ${errMessage(error)}. If the property holds text, pass "value" as a string (JSON.stringify structured data first).`, { code: errCode(error) }, walkedContainsCall);
                    }
                    walked.push(segment);
                    return { path, result: { ok: true } };
                }

                const target = current;
                let value = readMember(target, descriptor, name);
                if (isLast && request.args && member?.kind === "property") {
                    argumentWarning = noArgumentsWarning(name, request.args, name);
                }
                if (segment.type === "call") {
                    if (typeof value !== "function") {
                        return await errorAt(path, walked, current, seenKinds, hintMode, `"${name}" is a property, not a method — drop the "()".`, { forceMembers: true }, walkedContainsCall);
                    }
                    const args = isLast && request.args ? request.args : segment.args;
                    value = (value as (...a: unknown[]) => unknown).apply(target, args);
                    invokedCall = true;
                } else if (typeof value === "function" && member?.kind === "method") {
                    if (isLast && request.args && bracketName !== undefined) {
                        // Hosts classify a call by its path, and a path that ends in brackets is a read.
                        const advice = step.type === "member" ? ` Call it as "${formatPath([...walked, step])}".` : "";
                        return await errorAt(path, walked, current, seenKinds, hintMode, `Nothing was called: a name in brackets is only read.${advice}`, {}, walkedContainsCall);
                    }
                    if (isLast && request.args) {
                        value = (value as (...a: unknown[]) => unknown).apply(target, request.args);
                        invokedCall = true;
                    } else if (!isLast && segments[i + 1].type === "help" && getAiVision(value)) {
                        // A method may expose its own descriptor for a traversable `$help` path;
                        // ordinary methods retain the existing uncalled-method description.
                    } else if (!isLast && segments[i + 1].type === "help") {
                        // `<method>.$help`: prose, like every other `$help`.
                        walked.push(step);
                        return { path, result: buildMemberHelp(formatPath(walked), member) };
                    } else {
                        // Naming a method without calling it: describe it rather than invoking it.
                        walked.push(step);
                        const help = member.help?.trim();
                        return {
                            path,
                            result: {
                                kind: "method",
                                signature: member.signature ?? `${name}()`,
                                summary: member.summary,
                                ...(help ? { help } : {}),
                                note: callAdvice(formatPath(walked)),
                            },
                        };
                    }
                }
                current = await value;
                nextMember = segment.type !== "call" && !invokedCall ? member : undefined;
            }
        } catch (error) {
            return await errorAt(path, walked, current, seenKinds, hintMode, errMessage(error), { code: errCode(error) }, walkedContainsCall);
        }
        walkedContainsCall ||= invokedCall;
        lastMember = nextMember;
        endsInCall = invokedCall;
        walked.push(step);
    }

    let shaped: ReturnType<typeof shapeResult> | undefined;
    let shapingError: unknown;
    try {
        shaped = await shapeResolvedResult(current, maxLength);
    } catch (error) {
        shapingError = error;
    }
    const { hint, warning: hintWarning } = await nodeHint(formatPath(walked), current, seenKinds, hintMode, { walkedContainsCall });
    let resultWarning: string | undefined;
    if (!shaped) {
        // The value cannot be shown. For a read that is the answer. After a call the action is done,
        // and an agent that got an error would repeat it.
        if (!endsInCall) return { ...failure(path, shapingError, walked.slice(0, -1)), ...(hint ? { hint } : {}) };
        resultWarning = `The call ran, but its result could not be read: ${errMessage(shapingError)}`;
        shaped = { result: { kind: hint?.kind ?? "unreadable", note: resultWarning } };
    }
    const warning = [argumentWarning, resultWarning, hintWarning].filter(Boolean).join("\n");
    return {
        path,
        ...shaped,
        ...(warning ? { warning } : {}),
        ...(hint ? { hint } : {}),
    };
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

/** Inline arguments are JSON literals, so equal JSON is equal arguments. */
function sameArguments(inline: readonly unknown[], args: readonly unknown[]): boolean {
    try {
        return JSON.stringify(inline) === JSON.stringify(args);
    } catch {
        return false; // a value JSON cannot hold was not written in the path
    }
}

interface NodeHintOptions {
    readonly walkedContainsCall?: boolean;
    /** The hint of an error about this node's members (`buildErrorHint`). */
    readonly forError?: boolean;
}

/**
 * The hint for a node, recorded in the session set once it is built. A hint is an extra: when code
 * of the app fails while it is built, the answer goes out without it and `warning` says so.
 */
async function nodeHint(
    path: string,
    node: unknown,
    seenKinds: SeenKinds,
    mode: HintMode,
    options: NodeHintOptions = {},
): Promise<{ readonly hint?: IHint; readonly warning?: string }> {
    if (mode === "never") return {};
    try {
        const descriptor = getAiVision(node);
        if (!descriptor) return {};
        const includeMembers = mode === "always" || !seenKinds.has(descriptor.kind);
        // "always" prints every shared member group in full.
        const seen = mode === "always" ? undefined : seenKinds;
        const identity = descriptor.identity?.();
        const hintPath = identity ?? (options.walkedContainsCall ? "" : path);
        const relativeChildren = !!options.walkedContainsCall && !identity;
        const build = options.forError ? buildErrorHint : buildHint;
        const hint = await build(hintPath, descriptor, includeMembers, relativeChildren, seen);
        // Hosts that keep the set themselves record the same two from `IHint`.
        seenKinds.add(descriptor.kind);
        for (const key of hint.groups ?? []) seenKinds.add(key);
        return { hint };
    } catch (error) {
        return { warning: `The hint for this node could not be built: ${errMessage(error)}` };
    }
}

async function errorAt(
    path: string,
    walked: readonly PathSegment[],
    node: unknown,
    seenKinds: SeenKinds,
    mode: HintMode,
    message: string,
    options: ErrorAtOptions = {},
    walkedContainsCall = false,
): Promise<ICallResult> {
    const resolvedUpTo = formatPath(walked);
    // Asked only for an unknown name: a descriptor that throws must not replace the error at hand.
    const descriptor = options.unknownMember ? getAiVision(node) : undefined;
    const exactSuggestion = descriptor && options.unknownMember
        ? hostSuggestion(descriptor, options.unknownMember)
        : undefined;
    const suggestions = !exactSuggestion && descriptor && options.unknownMember
        ? findMemberSuggestions(options.unknownMember, descriptor.members)
        : [];
    const error = exactSuggestion
        ? `${message} Did you mean ${exactSuggestion}?`
        : suggestions.length
            ? `${message} Did you mean ${formatSuggestions(suggestions)}?`
            : message;
    const code = options.code ? { code: options.code } : {};
    if ((exactSuggestion || suggestions.length) && mode !== "always") {
        return { path, error, ...code, resolvedUpTo };
    }

    const { hint } = await nodeHint(resolvedUpTo, node, seenKinds, mode, { walkedContainsCall, forError: options.forceMembers });
    return { path, error, ...code, resolvedUpTo, ...(hint ? { hint } : {}) };
}

/** The app's own suggestion for an unknown name; one that throws leaves the fuzzy match to answer. */
function hostSuggestion(descriptor: IAiVisionDescriptor, name: string): string | undefined {
    try {
        return descriptor.suggest?.(name)?.replace(/\s*[\r\n]+\s*/g, " ").trim() || undefined;
    } catch {
        return undefined;
    }
}

async function shapeResolvedResult(value: unknown, maxLength: number): Promise<ReturnType<typeof shapeResult>> {
    const descriptor = getAiVision(value);
    if (descriptor?.summarize) return shapeResult(await descriptor.summarize(), maxLength);
    return shapeResult(value, maxLength);
}
