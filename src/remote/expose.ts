import {
    AI_VISION_HOST_SIGNAL,
    AI_VISION_SCHEMA_VERSION,
    errCode,
    errMessage,
    getAiVision,
    parsePath,
} from "../core/index.js";
import { isCollection, readItem, readMember } from "../core/node-access.js";
import { parseChildren } from "../core/remote-intake.js";
import { lengthLimit, shapeResult } from "../core/result-shaper.js";
import { splitPath, Walk } from "../core/walk.js";
import type {
    IAiHostSignal,
    IAiElementDeclaration,
    IAiMember,
    IAiMemberShape,
    IAiNodeShape,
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
            const walk = new Walk(modelRoot, { maxLength: lengthLimit(request.maxLength) });
            switch (request.action) {
                case "ai:children": {
                    const descriptor = await nodeAt(walk, request.path);
                    return childrenAnswer(await descriptor?.children?.() ?? [], onWarning);
                }
                case "ai:elements":
                case "ai:highlight":
                    return await screenAnswer(walk, request);
                case "ai:set":
                    return await setAnswer(walk, request);
                case "ai:invoke":
                    return await invokeAnswer(walk, request);
                default:
                    return await readAnswer(walk, request);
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
    return {
        schemaVersion: AI_VISION_SCHEMA_VERSION,
        root: describeNode(root, descriptor, onWarning, new WeakSet<object>()),
    };
}

function describeNode(
    target: unknown,
    descriptor: IAiVisionDescriptor,
    onWarning: (message: string) => void,
    visiting: WeakSet<object>,
): IAiNodeShape {
    const objectTarget = target && (typeof target === "object" || typeof target === "function")
        ? target as object
        : undefined;
    if (objectTarget) visiting.add(objectTarget);

    const members: IAiMemberShape[] = [];
    for (const member of descriptor.members) {
        try {
            const remoteFields = readRemoteMemberFields(member);
            const nested = (member.node === true || remoteFields.indexable === true)
                ? readMember(target, descriptor, member.name)
                : undefined;
            const nestedDescriptor = nested === undefined ? undefined : getAiVision(nested);
            let nestedShape: IAiNodeShape | undefined;
            let itemShape: IAiNodeShape | undefined;
            if (member.node === true && nestedDescriptor && nested &&
                (typeof nested === "object" || typeof nested === "function")) {
                if (visiting.has(nested)) {
                    onWarning('Skipping cyclic AiVision node member "' + member.name + '".');
                } else {
                    nestedShape = describeNode(nested, nestedDescriptor, onWarning, visiting);
                }
            }
            if (remoteFields.indexable === true) {
                itemShape = nestedShape?.item
                    ?? (nestedDescriptor ? describeIndexedItem(nested, nestedDescriptor, onWarning, visiting) : undefined);
            }
            const memberShape: IAiMemberShape = {
                name: member.name,
                kind: member.kind,
                summary: member.summary,
                ...(member.signature !== undefined ? { signature: member.signature } : {}),
                ...(member.caution !== undefined ? { caution: member.caution } : {}),
                ...(member.writable !== undefined ? { writable: member.writable } : {}),
                ...(member.hidden === true ? { hidden: true } : {}),
                ...(typeof member.help === "string" && member.help ? { help: member.help } : {}),
                ...(typeof member.group === "string" && member.group ? { group: member.group } : {}),
                ...remoteFields,
                ...(nestedShape ? { node: nestedShape } : {}),
                ...(itemShape ? { item: itemShape } : {}),
            };
            members.push(memberShape);
        } catch (error) {
            onWarning('Skipping AiVision member "' + member.name + '" while describing it: ' + errMessage(error));
        }
    }

    const help = resolveHelp(descriptor, onWarning);
    const elements = descriptor.elements?.map(copyElement);
    const indexable = descriptor.index !== undefined || isCollection(target);
    const item = indexable ? describeIndexedItem(target, descriptor, onWarning, visiting) : undefined;
    const groups = descriptor.groups?.map(group => ({ key: group.key, title: group.title }));
    const childrenLimit = descriptor.childrenLimit === Infinity
        ? null // JSON has no Infinity; null means "list all"
        : typeof descriptor.childrenLimit === "number" && Number.isFinite(descriptor.childrenLimit) ? descriptor.childrenLimit : undefined;
    const result: IAiNodeShape = {
        kind: descriptor.kind,
        summary: descriptor.summary,
        ...(descriptor.overview !== undefined ? { overview: descriptor.overview } : {}),
        ...(help !== undefined ? { help } : {}),
        members,
        ...(groups?.length ? { groups } : {}),
        ...(childrenLimit !== undefined ? { childrenLimit } : {}),
        ...(descriptor.childrenMore !== undefined ? { childrenMore: descriptor.childrenMore } : {}),
        ...(elements ? { elements } : {}),
        ...(indexable ? { indexable: true } : {}),
        ...(descriptor.children ? { hasChildren: true } : {}),
        ...(item ? { item } : {}),
    };
    if (objectTarget) visiting.delete(objectTarget);
    return result;
}

function describeIndexedItem(
    target: unknown,
    descriptor: IAiVisionDescriptor,
    onWarning: (message: string) => void,
    visiting: WeakSet<object>,
): IAiNodeShape | undefined {
    // This probe is why descriptor.index() must be a cheap, side-effect-free lookup.
    let item: unknown;
    try {
        item = readItem(target, descriptor, 0);
    } catch (error) {
        onWarning("Could not probe an indexed AiVision item for " + descriptor.kind + ": " + errMessage(error));
        return undefined;
    }
    const itemDescriptor = getAiVision(item);
    if (!itemDescriptor) return undefined;
    if (item && (typeof item === "object" || typeof item === "function") && visiting.has(item)) {
        onWarning("Skipping cyclic indexed AiVision item for " + descriptor.kind + ".");
        return undefined;
    }
    return describeNode(item, itemDescriptor, onWarning, visiting);
}

function readRemoteMemberFields(member: IAiMember): Pick<IAiMemberShape, "indexable" | "timeoutMs"> {
    const extended = member as IAiMember & { readonly indexable?: boolean; readonly timeoutMs?: number };
    return {
        ...(extended.indexable !== undefined ? { indexable: extended.indexable } : {}),
        ...(extended.timeoutMs !== undefined ? { timeoutMs: extended.timeoutMs } : {}),
    };
}

function copyElement(element: IAiElementDeclaration): IAiElementDeclaration {
    return {
        name: element.name,
        purpose: element.purpose,
        ...(element.where !== undefined ? { where: element.where } : {}),
        ...(element.selector !== undefined ? { selector: element.selector } : {}),
        ...(element.reveal !== undefined ? { reveal: { ...element.reveal } } : {}),
    };
}

function resolveHelp(descriptor: IAiVisionDescriptor, onWarning: (message: string) => void): string | undefined {
    try {
        const help = typeof descriptor.help === "function" ? descriptor.help() : descriptor.help;
        return help;
    } catch (error) {
        onWarning("Could not resolve AiVision help for " + descriptor.kind + ": " + errMessage(error));
        return undefined;
    }
}

// ── Answers ─────────────────────────────────────────────────────────────────────────────────────

async function readAnswer(walk: Walk, request: IAiRemoteRequest): Promise<SuccessResponse> {
    const { steps, about } = splitPath(parsePath(request.path));
    await walk.follow(steps);
    if (!about) return valueAnswer(walk, request);
    const text = await walk.explain(about);
    if (!text) throw new Error(`"${walk.address}" has no AiVision descriptor.`);
    return { ok: true, ...text };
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

/** The value where the walk ended, or what the keys of `request.into` lead to in it. */
async function valueAnswer(walk: Walk, { into }: IAiRemoteRequest): Promise<SuccessResponse> {
    if (!Array.isArray(into) || into.length === 0) return { ok: true, ...await walk.read() };
    const { followed, missing } = await walk.readInto(into as readonly (string | number)[]);
    return missing === undefined
        ? { ok: true, ...await walk.read(), into: followed }
        : { ok: true, into: followed, missing };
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
