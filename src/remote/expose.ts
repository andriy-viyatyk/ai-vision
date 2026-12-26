import {
    AI_VISION_HOST_SIGNAL,
    AI_VISION_SCHEMA_VERSION,
    errCode,
    errMessage,
    getAiVision,
    parsePath,
} from "../core/index.js";
import { readMember } from "../core/node-access.js";
import { parseChildren } from "../core/remote-intake.js";
import { DEFAULT_MAX_LENGTH, lengthLimit, moreItemsMark, shapeResult } from "../core/result-shaper.js";
import { splitPath, Walk } from "../core/walk.js";
import { MODEL_LIMITS, NODE_LIMITS, writeShape } from "./shape-writer.js";
import type {
    IAiHostSignal,
    IAiRemoteRequest,
    IAiRemoteResponse,
    IAiVisionDescriptor,
    IAiVisionShape,
} from "../core/index.js";

export interface IExposeOptions {
    readonly publish?: boolean;
    readonly onWarning?: (message: string) => void;
    /** Where change and notify signals go. Defaults to calling `window[hostSignalName]` with the
     *  JSON-encoded signal when such a function exists, and doing nothing when it does not. */
    readonly onHostSignal?: (signal: IAiHostSignal) => void;
    /** Name of the global the default transport calls. Defaults to AI_VISION_HOST_SIGNAL. */
    readonly hostSignalName?: string;
}

export interface IAiVisionRemote {
    readonly schemaVersion: number;
    readonly version: number;
    describe(): IAiVisionShape;
    handle(request: IAiRemoteRequest): Promise<IAiRemoteResponse>;
    refresh(): void;
    notify(text: string): void;
    dispose(): void;
}

declare global {
    interface Window {
        __aiVision?: IAiVisionRemote;
    }
}

type SuccessResponse = Extract<IAiRemoteResponse, { ok: true }>;

/** The version of the last model this script published. A model that takes the place of another
 *  counts on, also when the other one was disposed first. */
let publishedVersion = 0;

export function expose(root: object, options: IExposeOptions = {}): IAiVisionRemote {
    const onWarning = options.onWarning ?? ((message: string) => console.warn(message));
    const hostSignalName = options.hostSignalName ?? AI_VISION_HOST_SIGNAL;
    const publishes = options.publish !== false && typeof window !== "undefined";
    let shape = describeRoot(root, onWarning);
    let version = publishes ? replacePublished(onWarning) + 1 : 1;
    let disposed = false;

    const remote: IAiVisionRemote = {
        schemaVersion: AI_VISION_SCHEMA_VERSION,
        get version() {
            return version;
        },
        describe: () => shape,
        handle: request => handleRequest(root, request),
        refresh: () => {
            if (!disposed) {
                shape = describeRoot(root, onWarning);
                version++;
                if (publishes) publishedVersion = version;
                emitSignal({ type: "shape", version, schemaVersion: AI_VISION_SCHEMA_VERSION });
            }
        },
        notify: text => {
            if (!disposed) emitSignal({ type: "notify", text: String(text) });
        },
        dispose: () => {
            disposed = true;
            if (typeof window !== "undefined" && window.__aiVision === remote) {
                delete window.__aiVision;
            }
        },
    };

    if (publishes) {
        window.__aiVision = remote;
        publishedVersion = version;
        const published = version;
        // After this call returns: a signal callback may use its result. A `refresh()` that came
        // first has sent the signal already.
        queueMicrotask(() => {
            if (!disposed && version === published) {
                emitSignal({ type: "shape", version, schemaVersion: AI_VISION_SCHEMA_VERSION });
            }
        });
    }
    return remote;

    function emitSignal(signal: IAiHostSignal): void {
        try {
            if (options.onHostSignal) {
                options.onHostSignal(signal);
                return;
            }
            if (typeof window === "undefined") return;
            const transport = (window as unknown as Record<string, unknown>)[hostSignalName];
            if (typeof transport === "function") {
                (transport as (payload: string) => void).call(window, JSON.stringify(signal));
            }
        } catch (error) {
            try {
                onWarning("Could not deliver AiVision host signal: " + errMessage(error));
            } catch {
                // Warning handlers must not make signal delivery observable to the caller.
            }
        }
    }

    async function handleRequest(modelRoot: object, request: IAiRemoteRequest): Promise<IAiRemoteResponse> {
        if (disposed) return { ok: false, error: "The AiVision remote has been disposed." };
        try {
            const walk = new Walk(modelRoot, { maxLength: lengthLimit(request.maxLength), exposed: true });
            switch (request.action) {
                case "ai:children": {
                    const descriptor = await nodeAt(walk, request.path);
                    return childrenAnswer(await descriptor?.children?.() ?? [], onWarning);
                }
                case "ai:elements":
                case "ai:highlight":
                    return markCutList(request, await screenAnswer(walk, request));
                case "ai:set":
                    return await setAnswer(walk, request);
                case "ai:invoke":
                    return markCutList(request, await invokeAnswer(walk, request));
                default:
                    return markCutList(request, await readAnswer(walk, request));
            }
        } catch (error) {
            const code = errCode(error);
            return { ok: false, error: errMessage(error), ...(code ? { code } : {}) };
        }
    }
}

/** Retires the model at `window.__aiVision`, if any, and returns the last version a host can know. */
function replacePublished(onWarning: (message: string) => void): number {
    const previous = window.__aiVision as Partial<IAiVisionRemote> | undefined;
    try {
        const known = previous?.version;
        if (typeof known === "number" && Number.isFinite(known)) publishedVersion = Math.max(publishedVersion, known);
        previous?.dispose?.();
    } catch (error) {
        onWarning("The replaced AiVision model could not be disposed: " + errMessage(error));
    }
    return publishedVersion;
}

function describeRoot(root: object, onWarning: (message: string) => void): IAiVisionShape {
    const descriptor = getAiVision(root);
    if (!descriptor) throw new Error("The exposed root must carry an AiVision descriptor.");
    const onLimit = (path: string): void => onWarning(
        `The model is too large for one description; "${path}" and others are left out. A host asks for them when a path gets there.`
        + " If a node links back to one above it, give both an identity().");
    return {
        schemaVersion: AI_VISION_SCHEMA_VERSION,
        root: writeShape(root, descriptor, MODEL_LIMITS, onWarning, { onLimit }),
        nodes: true,
    };
}

// ── Answers ─────────────────────────────────────────────────────────────────────────────────────

async function readAnswer(walk: Walk, request: IAiRemoteRequest): Promise<SuccessResponse> {
    const { steps, about } = splitPath(parsePath(request.path));
    await walk.follow(steps);
    if (!about) return valueAnswer(walk, request, request.nodes === true);
    const text = await walk.explain(about);
    if (!text) throw new Error(`"${walk.address}" has no AiVision descriptor.`);
    const { seen: _hostOnly, ...answer } = text;
    return { ok: true, ...answer };
}

async function invokeAnswer(walk: Walk, request: IAiRemoteRequest): Promise<SuccessResponse> {
    const segments = parsePath(request.path);
    const last = segments.at(-1);
    if (last?.type !== "member" && last?.type !== "call") throw new Error("An invoke request needs a method path.");
    const { steps } = splitPath(segments);
    await walk.follow(last.type === "call" ? steps : [
        ...steps.slice(0, -1),
        { type: "call", name: last.name, args: [...request.args ?? []] },
    ]);
    return valueAnswer(walk, request);
}

async function setAnswer(walk: Walk, request: IAiRemoteRequest): Promise<SuccessResponse> {
    const { steps } = splitPath(parsePath(request.path));
    const last = steps.at(-1);
    if (last?.type !== "member") throw new Error("A set request must end in a property name.");
    await walk.follow(steps.slice(0, -1), true);
    await walk.assign(last.name, request.value);
    return { ok: true, result: { ok: true } };
}

async function screenAnswer(walk: Walk, request: IAiRemoteRequest): Promise<SuccessResponse> {
    const descriptor = await nodeAt(walk, request.path);
    const name = request.action === "ai:elements" ? "elements" : "highlight";
    const provided = descriptor?.provide?.(name)
        ?? (descriptor?.members.some(member => member.name === name) ? { value: readMember(walk.current, descriptor, name) } : undefined);
    if (!provided) throw new Error(request.action + " is not available at " + request.path + ".");
    if (name === "elements") return { ok: true, ...shapeResult(await provided.value, request.maxLength) };
    if (typeof provided.value !== "function") throw new Error("The remote highlight member is not callable.");
    const show = provided.value as (name: string, message?: string) => unknown;
    const result = await show.call(walk.current, request.name ?? "", request.message);
    return { ok: true, ...shapeResult(result, request.maxLength) };
}

/** Walks to a node that something is asked about, unless it is restricted. */
async function nodeAt(walk: Walk, path: string): Promise<IAiVisionDescriptor | undefined> {
    await walk.follow(splitPath(parsePath(path)).steps);
    const restricted = walk.descriptor?.restricted?.();
    if (restricted) throw new Error(restricted);
    return walk.descriptor;
}

/**
 * The value where the walk ended, or what the keys of `request.into` lead to in it. With `nodes`, the first node on
 * the way is the answer.
 */
async function valueAnswer(walk: Walk, { into }: IAiRemoteRequest, asked = false): Promise<SuccessResponse> {
    const nodes = asked && !walk.called; // the path of what a method returned runs the method again
    const keys = Array.isArray(into) ? into as readonly (string | number)[] : [];
    const { followed, missing } = await walk.readInto(keys, nodes);
    const answer = { ok: true as const, ...(keys.length ? { into: followed } : {}), ...(asked ? { node: null } : {}) };
    if (missing !== undefined) return { ...answer, missing };
    const { descriptor } = walk;
    if (!nodes || !descriptor) return { ...answer, ...await walk.read() };
    // What it leaves out is asked for later, and what cannot be described was reported with the model.
    return { ...answer, node: writeShape(walk.current, descriptor, NODE_LIMITS, () => undefined, { passed: walk.passed }) };
}

/**
 * A host of 1.x sends no `maxLength` and does not know `truncated`: it sees by an entry at the end that a list was cut. The
 * list still fits with it, because that host would cut it off again.
 */
function markCutList({ maxLength }: IAiRemoteRequest, answer: SuccessResponse): SuccessResponse {
    const { result, shown = 0, total = 0 } = answer;
    if (maxLength !== undefined || !Array.isArray(result) || shown >= total) return answer;
    for (let count = shown; ; count--) {
        const marked = [...result.slice(0, count) as unknown[], moreItemsMark(total - count)];
        if (count === 0 || JSON.stringify(marked, null, 2).length <= DEFAULT_MAX_LENGTH) return { ...answer, result: marked, shown: count };
    }
}

/** All children, up to the limit that a host accepts. They are a list of paths, not a value to
 *  read, so `maxLength` does not cut them. */
function childrenAnswer(list: unknown, onWarning: (message: string) => void): SuccessResponse {
    const { children, rest } = parseChildren(list, onWarning);
    return {
        ok: true,
        result: children,
        ...(rest > 0 ? { truncated: true, shown: children.length, total: children.length + rest } : {}),
    };
}
