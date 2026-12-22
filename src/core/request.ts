import { errCode, errMessage, PathError } from "./errors.js";
import { noArgumentsWarning } from "./argument-validation.js";
import { parsePath, PathSyntaxError } from "./path-parser.js";
import type { PathSegment } from "./path-parser.js";
import type { ICallRequest } from "./resolver.js";
import { splitPath } from "./walk.js";
import type { About, Step, Walk } from "./walk.js";

/**
 * What a request asks for, and doing it. `resolveCall` shows the place it led to; `classifyCall` stops it in front of the
 * first thing that matters. Both take it from here, so they cannot disagree. Internal.
 */

export interface IPlan {
    readonly steps: readonly Step[];
    readonly about?: About;
    readonly request: ICallRequest;
}

/** Why there is no plan: a request that contradicts itself must not run a call on its path first. */
export interface IRefusal {
    readonly error: string;
    readonly reason: "invalid-path" | "invalid-request";
}

export function planRequest(request: ICallRequest): IPlan | IRefusal {
    let segments: PathSegment[];
    try {
        segments = parsePath(request.path ?? "");
    } catch (error) {
        const message = error instanceof PathSyntaxError ? error.message : errMessage(error);
        return { error: `Invalid path: ${message}`, reason: "invalid-path" };
    }
    const error = contradictionIn(segments, request);
    return error ? { error, reason: "invalid-request" } : { ...splitPath(segments), request };
}

/** The checks that need no walk. */
function contradictionIn(segments: readonly PathSegment[], request: ICallRequest): string | undefined {
    const { args } = request;
    const target = segments.at(-1);
    if (args !== undefined && args !== null && !Array.isArray(args)) return "\"args\" must be an array of the arguments, such as [\"a\", 2]. Nothing was called.";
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

export function hasValue(request: ICallRequest): boolean {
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

/** Does all that the request does. What is left is to show the place where the walk is then. */
export async function carryOut(walk: Walk, { steps, about, request }: IPlan): Promise<{ readonly assigned?: true; readonly warning?: string }> {
    const last = steps.at(-1);
    if (about) {
        await walk.follow(steps);
        const ignored = hasValue(request) ? "value" : request.args ? "args" : undefined;
        return ignored ? { warning: `"${ignored}" was ignored: "$${about}" only explains "${walk.address || "(root)"}" and does nothing with it.` } : {};
    }
    if (hasValue(request) && last?.type === "member") {
        await walk.follow(steps.slice(0, -1), true);
        await assign(walk, last.name, request.value);
        return { assigned: true };
    }
    if (request.args && last?.type === "call") {
        await walk.follow([...steps.slice(0, -1), { ...last, args: request.args }]);
        return {};
    }
    await walk.follow(steps);
    if (!request.args) return {};
    if (walk.method) {
        await walk.callNamed(request.args);
        return {};
    }
    // Models often send `args: []` along with a read. The answer is the value, and it says that nothing ran.
    return {
        warning: last?.type === "member"
            ? noArgumentsWarning(last.name, request.args)
            : `Nothing was called: "${walk.address}" is a value, not a method. Read it without "args".`,
    };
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
