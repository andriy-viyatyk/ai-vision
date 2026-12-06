import { buildDescription, buildErrorHint, buildHelp, buildHint, buildMemberHelp, IHint } from "./hint.js";
import { findMemberSuggestions, formatSuggestions } from "./member-suggestion.js";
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
 *   Nodes without a descriptor (plain data) allow plain property access.
 * - Only the member the agent named is touched. Discovery uses `members`/`children()` only.
 */

export type HintMode = "auto" | "always" | "never";

export interface ICallRequest {
    path: string;
    /** Arguments for the last segment when it is a call; overrides inline `()` literals. */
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
    const hintMode = request.hints ?? "auto";
    let segments: PathSegment[];
    try {
        segments = parsePath(path);
    } catch (error) {
        const message = error instanceof PathSyntaxError ? error.message : errMessage(error);
        const hint = await nodeHint("", root, seenKinds, hintMode);
        return { path, error: `Invalid path: ${message}`, resolvedUpTo: "", ...(hint ? { hint } : {}) };
    }

    const maxLength = request.maxLength ?? DEFAULT_MAX_LENGTH;
    const hasValue = Object.prototype.hasOwnProperty.call(request, "value") && request.value !== undefined;
    if (hasValue && request.args) {
        return { path, error: "\"args\" and \"value\" are mutually exclusive: call a method, or assign a property, not both." };
    }

    let current: unknown = root;
    const walked: PathSegment[] = [];
    let argumentWarning: string | undefined;
    let walkedContainsCall = false;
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
            return { path, error: restricted, resolvedUpTo: formatPath(walked), hint: await nodeHint(formatPath(walked), current, seenKinds, hintMode, walkedContainsCall) };
        }

        let invokedCall = false;
        let nextMember: IAiMember | undefined;
        try {
            if (segment.type === "index") {
                const next = indexInto(current, descriptor, segment.key);
                if (next === undefined) {
                    return await errorAt(path, walked, current, seenKinds, hintMode, `No item ${JSON.stringify(segment.key)} in "${formatPath(walked) || "(root)"}".`, {}, walkedContainsCall);
                }
                current = await next;
            } else {
                const name = segment.name;
                if (current === null || current === undefined || (typeof current !== "object" && typeof current !== "function")) {
                    return await errorAt(path, walked, current, seenKinds, hintMode, `"${formatPath(walked)}" is a primitive value; it has no member "${name}".`, {}, walkedContainsCall);
                }
                const member = descriptor?.members.find(m => m.name === name);
                if (descriptor && !member && !await isLiveChildMember(descriptor, name)) {
                    return await errorAt(path, walked, current, seenKinds, hintMode, `"${name}" is not a member of ${descriptor.kind}.`, { forceMembers: true, unknownMember: name }, walkedContainsCall);
                }

                if (isLast && hasValue && segment.type === "member") {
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
                const provided = descriptor?.provide?.(name);
                let value: unknown = provided ? provided.value : (target as Record<string, unknown>)[name];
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
                    if (isLast && request.args) {
                        value = (value as (...a: unknown[]) => unknown).apply(target, request.args);
                        invokedCall = true;
                    } else if (!isLast && segments[i + 1].type === "help" && getAiVision(value)) {
                        // A method may expose its own descriptor for a traversable `$help` path;
                        // ordinary methods retain the existing uncalled-method description.
                    } else if (!isLast && segments[i + 1].type === "help") {
                        // `<method>.$help`: prose, like every other `$help`.
                        walked.push(segment);
                        return { path, result: buildMemberHelp(formatPath(walked), member) };
                    } else {
                        // Naming a method without calling it: describe it rather than invoking it.
                        walked.push(segment);
                        const help = member.help?.trim();
                        return {
                            path,
                            result: {
                                kind: "method",
                                signature: member.signature ?? `${name}()`,
                                summary: member.summary,
                                ...(help ? { help } : {}),
                                note: `Call it as "${formatPath(walked)}()" (or pass "args").`,
                            },
                        };
                    }
                }
                current = await value;
                nextMember = segment.type === "member" && !invokedCall ? member : undefined;
            }
        } catch (error) {
            return await errorAt(path, walked, current, seenKinds, hintMode, errMessage(error), { code: errCode(error) }, walkedContainsCall);
        }
        walkedContainsCall ||= invokedCall;
        lastMember = nextMember;
        walked.push(segment);
    }

    if (hasValue) {
        return { path, error: "\"value\" needs a path ending in a writable property name." };
    }
    if (segments.length === 0 && request.args) {
        return { path, error: "\"args\" needs a path ending in a method." };
    }

    const shaped = await shapeResolvedResult(current, maxLength);
    const hint = await nodeHint(formatPath(walked), current, seenKinds, hintMode, walkedContainsCall);
    return {
        path,
        ...shaped,
        ...(argumentWarning ? { warning: argumentWarning } : {}),
        ...(hint ? { hint } : {}),
    };
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────

function indexInto(current: unknown, descriptor: IAiVisionDescriptor | undefined, key: string | number): unknown {
    if (descriptor?.index) return descriptor.index(key);
    if (Array.isArray(current)) return typeof key === "number" ? current[key] : undefined;
    if (current && typeof current === "object") return (current as Record<string, unknown>)[String(key)];
    return undefined;
}

/** `children()` may list `.grouped` or `.editor` — those names are valid even if not in `members`. */
async function isLiveChildMember(descriptor: IAiVisionDescriptor, name: string): Promise<boolean> {
    const children = await descriptor.children?.() ?? [];
    return children.some(child => child.segment === `.${name}` || child.segment.startsWith(`.${name}(`));
}

async function nodeHint(
    path: string,
    node: unknown,
    seenKinds: SeenKinds,
    mode: HintMode,
    walkedContainsCall = false,
): Promise<IHint | undefined> {
    if (mode === "never") return undefined;
    const descriptor = getAiVision(node);
    if (!descriptor) return undefined;
    const includeMembers = mode === "always" || !seenKinds.has(descriptor.kind);
    // "always" prints every shared member group in full.
    const seen = mode === "always" ? undefined : seenKinds;
    seenKinds.add(descriptor.kind);
    const identity = descriptor.identity?.();
    const hintPath = identity ?? (walkedContainsCall ? "" : path);
    return recordGroups(await buildHint(hintPath, descriptor, includeMembers, walkedContainsCall && !identity, seen), seenKinds);
}

/** Record the member groups a hint printed in full, as hosts do with `IHint.groups`. */
function recordGroups(hint: IHint, seenKinds: SeenKinds): IHint {
    for (const key of hint.groups ?? []) seenKinds.add(key);
    return hint;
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
    const descriptor = getAiVision(node);
    const exactSuggestion = descriptor && options.unknownMember
        ? descriptor.suggest?.(options.unknownMember)?.replace(/\s*[\r\n]+\s*/g, " ").trim() || undefined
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

    const hint = options.forceMembers
        ? await errorNodeHint(resolvedUpTo, node, seenKinds, mode, walkedContainsCall)
        : await nodeHint(resolvedUpTo, node, seenKinds, mode, walkedContainsCall);
    return { path, error, ...code, resolvedUpTo, ...(hint ? { hint } : {}) };
}

async function errorNodeHint(
    path: string,
    node: unknown,
    seenKinds: SeenKinds,
    mode: HintMode,
    walkedContainsCall = false,
): Promise<IHint | undefined> {
    if (mode === "never") return undefined;
    const descriptor = getAiVision(node);
    if (!descriptor) return undefined;
    const includeMembers = mode === "always" || !seenKinds.has(descriptor.kind);
    const seen = mode === "always" ? undefined : seenKinds;
    seenKinds.add(descriptor.kind);
    const identity = descriptor.identity?.();
    const hintPath = identity ?? (walkedContainsCall ? "" : path);
    return recordGroups(await buildErrorHint(hintPath, descriptor, includeMembers, walkedContainsCall && !identity, seen), seenKinds);
}

async function shapeResolvedResult(value: unknown, maxLength: number): Promise<ReturnType<typeof shapeResult>> {
    const descriptor = getAiVision(value);
    if (descriptor?.summarize) return shapeResult(await descriptor.summarize(), maxLength);
    return shapeResult(value, maxLength);
}
