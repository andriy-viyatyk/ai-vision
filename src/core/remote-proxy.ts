import { getAiVision } from "./types.js";
import type { IAiChild, IAiMember, IAiVisible, IAiVisionDescriptor } from "./types.js";
import { isSensitive } from "./approval.js";
import { assertRemoteName } from "./node-access.js";
import { registerRemoteReader, RemoteAnswer, remoteReader, setChildrenTotal } from "./remote-data.js";
import type { DataKey, ICutFlags, IRemoteAsk } from "./remote-data.js";
import { parseChildren, parseRemoteResponse, parseRemoteShape } from "./remote-intake.js";
import type {
    IAiMemberShape,
    IAiNodeShape,
    IAiRemoteRequest,
    IAiRemoteResponse,
    IAiVisionShape,
} from "./remote-types.js";
import { DEFAULT_MAX_LENGTH, liftMoreItems } from "./result-shaper.js";

export interface IRemoteProxyOptions {
    readonly restricted?: () => string | undefined;
    /** Appended to the `$help` of every node of the model. */
    readonly originNote?: string;
    /** Who wrote the model, e.g. `page` or `board`: every node's first line then ends in
     *  `[written by the page]` (`IAiVisionDescriptor.origin`). Default `remote` when there is an
     *  `originNote`; without both, nothing is marked. */
    readonly origin?: string;
    readonly onWarning?: (message: string) => void;
    /** Called before every remote request. Resolve `true` or `undefined` to proceed; `false` to
     *  fail the request with a default "the remote shape changed" error; a string to fail it with
     *  that message. Lets a host revalidate a cached shape lazily instead of trusting an event. */
    readonly revalidate?: () => Promise<boolean | string | undefined>;
}

type RemoteSender = (request: IAiRemoteRequest) => Promise<IAiRemoteResponse>;
type RemoteNode = IAiVisible & { readonly __aiVisionPath?: string };
type SuccessResponse = Extract<IAiRemoteResponse, { ok: true }>;

/** Lists the host has to see whole ask for at least this many characters. A remote before 1.7 cuts
 *  its children like any other value. */
const CHILDREN_MAX_LENGTH = 500_000;

export const STALE_REMOTE_SHAPE_MESSAGE = "The remote model's shape changed since this reference was built; read its path again to pick up the new one.";

/**
 * The host's side of a remote model: a node tree built from the shape, whose values are requests.
 * The shape and every answer go through `remote-intake.ts`. Throws when `shape` is not a usable one.
 *
 * An assignment is a request too, so it goes through `assign()` and not through a setter: whoever
 * assigns waits for the answer, and hears of a refusal.
 *
 * What a request does is always in its `action` and `path`: one member, by its full path from the
 * root. Steps inside a member's value travel apart, in `into`, and can only read. So a host that
 * decides by action and path sees every member that is read, written or called.
 *
 * The shape says which members are nodes. A value that turns out to be one, such as an item of another kind or a node
 * inside plain data, comes back as the shape of that node (`IAiRemoteRequest.nodes`), and the walk goes on there.
 */
export function createRemoteProxy(
    shape: IAiVisionShape,
    send: RemoteSender,
    options: IRemoteProxyOptions = {},
): IAiVisible {
    const onWarning = options.onWarning ?? ((message: string) => console.warn(message));
    const origin = options.origin ?? (options.originNote ? "remote" : undefined);
    const problems: string[] = [];
    const parsed = parseRemoteShape(shape, message => problems.push(message));
    if (!parsed) throw new Error(`This remote model cannot be used. ${problems.join(" ")}`);
    problems.forEach(onWarning);
    const findsNodes = parsed.nodes === true;
    return buildNode(parsed.root, "", undefined, undefined);

    function buildNode(
        nodeShape: IAiNodeShape,
        path: string,
        memberIndexable: boolean | undefined,
        declaredTimeoutMs: number | undefined,
    ): IAiVisible {
        const { members } = nodeShape;
        const childrenLimit = nodeShape.childrenLimit === null ? Infinity : nodeShape.childrenLimit;
        const help = [nodeShape.help, options.originNote].filter(Boolean).join("\n\n");

        const provide = (name: string, ask?: IRemoteAsk): { value: unknown } | undefined =>
            provideMember(name, path, nodeShape, ask);
        const listedItems = new Map<string, IAiNodeShape | undefined>();
        const index = (key: DataKey, ask?: IRemoteAsk): unknown =>
            buildIndexed(nodeShape, path, key, declaredTimeoutMs, ask, listedItems);
        const summarize = (ask?: IRemoteAsk): Promise<unknown> =>
            read({ action: "ai:get", path, ...timeout(declaredTimeoutMs) }, ask && { ...ask, asValue: true });

        const descriptor: IAiVisionDescriptor = {
            kind: nodeShape.kind,
            summary: nodeShape.summary,
            ...(origin ? { origin } : {}),
            members: members.map(describeMember),
            ...(nodeShape.groups ? { groups: nodeShape.groups } : {}),
            ...(childrenLimit !== undefined ? { childrenLimit } : {}),
            ...(nodeShape.childrenMore !== undefined ? { childrenMore: nodeShape.childrenMore } : {}),
            ...(nodeShape.overview !== undefined ? { overview: nodeShape.overview } : {}),
            ...(nodeShape.elements ? { elements: nodeShape.elements } : {}),
            ...(help ? { help } : {}),
            ...(nodeShape.hasChildren ? { children: () => requestChildren(path) } : {}),
            ...(options.restricted ? { restricted: options.restricted } : {}),
            ...(nodeShape.indexable || memberIndexable ? { index: (key: DataKey) => index(key) } : {}),
            summarize: () => summarize(),
            provide: name => provide(name),
            assign: async (name, value) => {
                const declared = members.find(member => member.name === name);
                await request({ action: "ai:set", path: appendMember(path, name), value, ...timeout(declared?.timeoutMs) });
            },
        };
        registerRemoteReader(descriptor, {
            shape: nodeShape,
            findsNodes,
            provide,
            index,
            summarize: ask => summarize(ask) as Promise<RemoteAnswer>,
        });

        // Frozen, so that `node.title = "x"` in code of the host throws instead of changing nothing.
        const proxy: RemoteNode = Object.freeze({ aiVision: descriptor, __aiVisionPath: path });
        return proxy;
    }

    function provideMember(
        name: string,
        path: string,
        nodeShape: IAiNodeShape,
        ask: IRemoteAsk | undefined,
    ): { value: unknown } | undefined {
        const memberPath = appendMember(path, name);
        const member = nodeShape.members.find(item => item.name === name);
        if (!member) {
            if (!nodeShape.hasChildren) return undefined;
            assertRemoteName(name);
            return {
                value: ask?.call
                    ? (...args: unknown[]) => read({ action: "ai:invoke", path: memberPath, args }, ask)
                    : read({ action: "ai:get", path: memberPath }, ask),
            };
        }

        const timeoutMs = timeout(member.timeoutMs);
        // `elements` and `highlight` are screen controls only on a node that declares elements. On
        // any other node they are the app's own members.
        if (nodeShape.elements && name === "elements" && member.kind === "property") {
            return { value: read({ action: "ai:elements", path, ...timeoutMs }, ask) };
        }
        if (nodeShape.elements && name === "highlight" && member.kind === "method") {
            return {
                value: (elementName: string, message?: string): Promise<unknown> => read({
                    action: "ai:highlight",
                    path,
                    name: elementName,
                    ...(message !== undefined ? { message } : {}),
                    ...timeoutMs,
                }, ask),
            };
        }
        if (member.node) {
            return { value: buildNode(member.node, memberPath, member.indexable, member.timeoutMs) };
        }
        // Each request for something below it would read the member again, and that is not free.
        const once = isSensitive("read", member);
        if (member.indexable && !once) {
            const collection: IAiNodeShape = {
                kind: "RemoteCollection",
                summary: member.summary,
                members: [],
                indexable: true,
                ...(member.item ? { item: member.item } : {}),
            };
            return { value: buildNode(collection, memberPath, true, member.timeoutMs) };
        }
        if (member.kind === "method") {
            return { value: (...args: unknown[]) => read({ action: "ai:invoke", path: memberPath, args, ...timeoutMs }, ask) };
        }
        return { value: read({ action: "ai:get", path: memberPath, ...timeoutMs }, ask && once ? { ...ask, asValue: true } : ask) };
    }

    function buildIndexed(
        nodeShape: IAiNodeShape,
        path: string,
        key: DataKey,
        declaredTimeoutMs: number | undefined,
        ask: IRemoteAsk | undefined,
        listedItems: Map<string, IAiNodeShape | undefined>,
    ): unknown {
        assertRemoteName(key);
        const itemPath = appendIndex(path, key);
        const node = (shape: IAiNodeShape): IAiVisible => buildNode(shape, itemPath, undefined, declaredTimeoutMs);
        const base: IAiRemoteRequest = { action: "ai:get", path: itemPath, ...timeout(declaredTimeoutMs) };
        if (!ask || !findsNodes) return nodeShape.item ? node(nodeShape.item) : read(base, ask);

        // The shape of the first item is known, but another one may be of another kind.
        const kind = ask.listedKind;
        if (kind !== undefined && listedItems.has(kind)) {
            const known = listedItems.get(kind);
            return known && node(known);
        }
        return read(base, ask, nodeShape.item).then(item => {
            const shape = remoteReader(getAiVision(item))?.shape;
            if (kind !== undefined) listedItems.set(kind, shape);
            return item;
        });
    }

    // ── Requests ────────────────────────────────────────────────────────────────────────────────

    /**
     * One value. The walk passes `ask` and gets a `RemoteAnswer`, or a node when the remote says that the value is one;
     * without it the plain value.
     * @param expected the shape for an answer that does not say whether the value is a node.
     */
    async function read(base: IAiRemoteRequest, ask: IRemoteAsk | undefined, expected?: IAiNodeShape): Promise<unknown> {
        if (!ask) return (await request(base)).result;

        // A host may put the answer to `ai:elements` together from several views, so it stays a
        // whole list; the walk continues in it.
        const followable = base.action === "ai:get" || base.action === "ai:invoke";
        const into = followable ? ask.into : [];
        const maxLength = wireLength(followable ? ask.maxLength : Math.max(ask.maxLength, DEFAULT_MAX_LENGTH));
        const nodes = findsNodes && base.action === "ai:get" && base.path !== "" && !ask.asValue;
        const response = await request({
            ...base,
            ...(into.length ? { into } : {}),
            ...(nodes ? { nodes } : {}),
            ...(maxLength !== undefined ? { maxLength } : {}),
        });
        const followed = Math.min(response.into ?? 0, into.length);
        const node = nodes ? response.node ?? (response.node === undefined ? expected : undefined) : undefined;
        if (node) {
            const path = into.slice(0, response.node ? followed : 0).reduce<string>(appendDataKey, base.path);
            const reached = buildNode(node, path, undefined, base.timeoutMs);
            return response.node && followed > 0 ? new RemoteAnswer(reached, followed, undefined, {}) : reached;
        }
        const lifted = liftMoreItems(response.result);
        // `ai:get` may run again. Its keys then go into the path itself, which every remote answers,
        // so each of them is checked: the remote, not this host, walks them.
        const reread = base.action !== "ai:get" ? undefined : (keys: readonly DataKey[]) => {
            for (const key of keys) assertRemoteName(key);
            const path = [...into.slice(0, followed), ...keys].reduce<string>(appendDataKey, base.path);
            return read({ ...base, path }, { into: [], maxLength: ask.maxLength, asValue: true }) as Promise<RemoteAnswer>;
        };
        // A remote of 1.7 follows the keys too, but gives no reason.
        const missing = response.into !== undefined && followed < into.length ? response.missing ?? "" : undefined;
        return new RemoteAnswer(lifted.value, followed, missing, { ...lifted.flags, ...flagsOf(response) }, reread);
    }

    async function requestChildren(path: string): Promise<readonly IAiChild[]> {
        const response = await request({ action: "ai:children", path, maxLength: CHILDREN_MAX_LENGTH });
        const lifted = liftMoreItems(response.result);
        const { children, rest } = parseChildren(lifted.value, message =>
            onWarning(`Remote children of "${path || "(root)"}": ${message}`));
        const sent = Array.isArray(lifted.value) ? lifted.value.length : 0;
        const total = response.total ?? lifted.flags.total ?? sent;
        setChildrenTotal(children, children.length + rest + Math.max(0, total - sent));
        return children;
    }

    async function request(message: IAiRemoteRequest): Promise<SuccessResponse> {
        const validation = await options.revalidate?.();
        if (validation === false) throw new Error(STALE_REMOTE_SHAPE_MESSAGE);
        if (typeof validation === "string" && validation) throw new Error(validation);
        const response = parseRemoteResponse(await send(message), onWarning);
        if (response.ok) return response;
        throw response.code
            ? Object.assign(new Error(response.error), { code: response.code })
            : new Error(response.error);
    }
}

function describeMember(member: IAiMemberShape): IAiMember {
    const { node, item: _item, ...fields } = member;
    return { ...fields, ...(node ? { node: true } : {}) };
}

function flagsOf(response: SuccessResponse): ICutFlags {
    const { truncated, totalLength, shown, total } = response;
    if (!truncated) return {};
    return {
        truncated,
        ...(totalLength !== undefined ? { totalLength } : {}),
        ...(shown !== undefined ? { shown } : {}),
        ...(total !== undefined ? { total } : {}),
    };
}

function timeout(timeoutMs: number | undefined): { readonly timeoutMs?: number } {
    return timeoutMs !== undefined ? { timeoutMs } : {};
}

/** JSON has no `Infinity`, and a remote reads the `null` it becomes as zero characters. */
function wireLength(maxLength: number): number | undefined {
    if (!(maxLength > 0)) return undefined;
    return Math.min(Math.floor(maxLength) || 1, Number.MAX_SAFE_INTEGER);
}

function appendMember(path: string, name: string): string {
    return path ? `${path}.${name}` : name;
}

function appendIndex(path: string, key: DataKey): string {
    return `${path}[${JSON.stringify(key)}]`;
}

/** Brackets read an entry of plain data under any name; only `length` is not an entry. */
function appendDataKey(path: string, key: DataKey): string {
    return key === "length" ? appendMember(path, key) : appendIndex(path, key);
}
