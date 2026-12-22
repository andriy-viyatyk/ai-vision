/**
 * AiVision — the interface an object in the app object model implements to describe itself to an
 * AI agent.
 *
 * Shared across application boundaries. Nothing here imports from a host application or runtime.
 *
 * Two halves per node:
 * - the *kind-level* shape (`kind`, `summary`, `members`, `help`) — the same for every instance,
 *   cheap, and sent once per agent session;
 * - the *instance-level* shape (`children()`, `restricted()`, `index()`, `summarize()`) — what
 *   exists under this node right now. The object enumerates it itself and is responsible for doing
 *   so without side effects; the resolver never probes getters it was not asked for.
 */

import { isRemoteData } from "./remote-data.js";

export interface IAiMember {
    readonly name: string;
    readonly kind: "property" | "method";
    /** One sentence for the member list. */
    readonly summary: string;
    /** Methods: one-line signature, e.g. `addRows(count = 1, insertIndex?: number)`. */
    readonly signature?: string;
    /** A getter with side effects or a destructive method; the hint prints it as a warning. */
    readonly caution?: string;
    /** Properties only: the agent may assign to it via the `value` parameter. */
    readonly writable?: boolean;
    /**
     * The value is itself an AiVision node; `helpSearch` may follow this property. Says that
     * *reading* it is safe — independent of `caution`, which describes what its members do.
     * Never set it on a getter with side effects.
     */
    readonly node?: boolean;
    /**
     * Resolves like any other member but is left out of discovery: member lists, `$help`,
     * `$describe`, `helpSearch` and "Did you mean" suggestions. For aliases of listed members and
     * for host-internal members an agent should not be steered to.
     */
    readonly hidden?: boolean;
    /**
     * Long-form text for this one member. Never printed in member lists (hints, `$help` member
     * lines); returned by `<path>.<member>.$help` and carried in `$describe` members. Keep the
     * `summary` to one short sentence and move the detail here.
     */
    readonly help?: string;
    /**
     * Key of a shared member group (see `IAiVisionDescriptor.groups`). Members of one group are
     * printed together under the group's title, and in full only once per session: a later kind
     * carrying the same group prints one line with the member names. The member still belongs
     * to this descriptor's `members` and resolves like any other.
     */
    readonly group?: string;
    /** In a model behind `expose`: the value has items, and a host may ask for `<path>.<member>[key]`. Not needed
     *  when the value is a `node`, which says so itself. */
    readonly indexable?: boolean;
    /** In a model behind `expose`: how long the host should wait for this member, in milliseconds. The host decides
     *  (`resolveTimeout`). */
    readonly timeoutMs?: number;
}

/** A shared member group: the header printed above the group's member lines. */
export interface IAiMemberGroup {
    /** The key members name in `IAiMember.group`. */
    readonly key: string;
    /** Short header text, e.g. `automation (shared by browser pages and boards)`. */
    readonly title: string;
}

/** Children listed in hints and `$help` when a descriptor sets no `childrenLimit`. */
export const DEFAULT_CHILDREN_LIMIT = 20;

/**
 * Prefix of the per-session seen-set entries that record a member group printed in full. The `$`
 * keeps the entries apart from kind names, which are type names.
 */
export const MEMBER_GROUP_SEEN_PREFIX = "$group:";

/** The seen-set entry for a member group key: `$group:<key>`. */
export function memberGroupSeenKey(key: string): string {
    return MEMBER_GROUP_SEEN_PREFIX + key;
}

/** Prefix of the per-session seen-set entries that record a printed member list, by its content. */
export const MEMBER_LIST_SEEN_PREFIX = "$members:";

/**
 * The seen-set entry for a node's member list: `$members:<kind>#<hash>`. Two nodes share it when they have the same
 * kind and author and an agent would use their members in the same way: the same names, signatures and marks. The
 * summaries do not count, because some apps put a state in them.
 */
export function memberListSeenKey({ kind, origin, members }: IAiVisionDescriptor): string {
    const content = visibleMembers(members).map(member =>
        [member.name, member.kind, member.signature ?? "", !!member.writable, !!member.caution]);
    return `${MEMBER_LIST_SEEN_PREFIX}${kind}#${shortHash(JSON.stringify([origin ?? "", content]))}`;
}

/**
 * True when the session has this member list. A host that rebuilds its set from `IHint.kind` alone has only the kind
 * in it: then every node of that kind counts as seen.
 */
export function isMemberListSeen(seen: ReadonlySet<string>, descriptor: IAiVisionDescriptor): boolean {
    if (seen.has(memberListSeenKey(descriptor))) return true;
    if (!seen.has(descriptor.kind)) return false;
    const ofKind = `${MEMBER_LIST_SEEN_PREFIX}${descriptor.kind}#`;
    return ![...seen].some(entry => entry.startsWith(ofKind));
}

/** FNV-1a, 32 bits: enough to tell the few lists of one kind apart, and the same in every process. */
function shortHash(text: string): string {
    let hash = 0x811c9dc5;
    for (let index = 0; index < text.length; index++) hash = Math.imul(hash ^ text.charCodeAt(index), 0x01000193);
    return (hash >>> 0).toString(36);
}

/** The members discovery shows: every member except `hidden` ones. */
export function visibleMembers(members: readonly IAiMember[]): readonly IAiMember[] {
    return members.some(member => member.hidden) ? members.filter(member => !member.hidden) : members;
}

export interface IAiElementDeclaration {
    readonly name: string;
    readonly purpose: string;
    readonly where?: string;
    readonly selector?: string;
    readonly reveal?: IAiElementReveal;
}

/** Renderer-only styling request for a curated element whose normal selector is hover-gated. */
export interface IAiElementReveal {
    readonly selector: string;
    readonly display: string;
}

export interface IAiElement {
    readonly name: string;
    readonly purpose: string;
    readonly where?: string;
    readonly selector: string;
    readonly visible: boolean;
}

export interface IAiChild {
    /** The segment to append to the parent's path: `[2]`, `["<id>"]`, `.grouped`, `.editor`. */
    readonly segment: string;
    readonly kind: string;
    readonly summary: string;
    /** Present when the child's `restricted()` returns text — listed, but nothing under it resolves. */
    readonly restricted?: string;
}

export interface IAiVisionDescriptor {
    /** Stable type name, e.g. "Page", "GridEditor". The member list is sent once per session for a kind; again
     *  only for a node of this kind with other members (`memberListSeenKey`). */
    readonly kind: string;
    /** One sentence shown wherever this node is listed. */
    readonly summary: string;
    /** Static members the agent may name in a path. Never produced by reflection. */
    readonly members: readonly IAiMember[];
    /** Titles of the shared member groups named by `IAiMember.group`. A group key without an
     *  entry here is printed with the key as its title. */
    readonly groups?: readonly IAiMemberGroup[];
    /**
     * At most this many live children are listed in hints and `$help` (default
     * `DEFAULT_CHILDREN_LIMIT`); the rest are counted in a final `… +N more` line. `Infinity`
     * lists all. `$describe` is never capped.
     */
    readonly childrenLimit?: number;
    /** Replaces the default advice on the `… +N more` line, e.g. naming a list or search method. */
    readonly childrenMore?: string;
    /** Compact first-step map emitted by the empty-path hint and root `$help`, when present. */
    readonly overview?: string;
    /** Long-form guidance returned for `<path>.$help`. */
    readonly help?: string | (() => string);
    /** Canonical root-relative path for a returned node, when it is addressable. */
    readonly identity?: () => string | undefined;
    /**
     * Who wrote this node's texts and values, when it is not the host: `page`, `board`. The first
     * line of its hint and `$help` and its search results then end in `[written by the page]`.
     * `createRemoteProxy` sets it.
     */
    readonly origin?: string;
    /** Dynamic children that exist right now. Must be cheap and side-effect free. */
    children?(): readonly IAiChild[] | Promise<readonly IAiChild[]>;
    /**
     * When this returns text the node is listed and summarised, and `$help` works, but nothing
     * under it resolves — the resolver answers with the text. Instance-level by design: the
     * condition depends on state (a private browser page, a disabled setting), not on the class.
     */
    restricted?(): string | undefined;
    /** Makes the node indexable: `pages[2]`, `pages["<id>"]`. Return `undefined`, or a promise of it,
     *  for "no item". */
    index?(key: string | number): unknown;
    /** Values for advertised members the target object does not itself implement. */
    provide?(name: string): { value: unknown } | undefined;
    /**
     * Assigns a member. With this hook every assignment to a member declared `writable` comes here, and
     * nothing is written to the object itself. The answer waits for the promise; throw to refuse.
     * Needed for a writable member whose value comes from `provide()`.
     */
    assign?(name: string, value: unknown): void | Promise<void>;
    /**
     * What a path may do with values below this node that have no descriptor. `"data"`, the default: read
     * what a read of them shows, nothing else. `"open"`: also read any property, call and assign, as
     * before 2.0; this will be removed in 3.0. Nodes further down inherit it. It does not cross
     * `remote`, and data that came from a remote is never open.
     */
    readonly undescribed?: "data" | "open";
    /**
     * Host-specific suggestion for an unknown member name, used instead of the fuzzy name match:
     * the resolver answers `<error> Did you mean <returned text>?`. Return `undefined` to fall back
     * to the fuzzy match. Local descriptors only; it does not cross `remote`.
     */
    suggest?(name: string): string | undefined;
    /**
     * Curated on-screen controls this node owns, for `helpSearch` to index by purpose — so
     * "where do I change the language" finds the control and not only the API that sets it.
     * Search metadata only: the live `elements` value and `highlight` come from `provide`.
     */
    readonly elements?: readonly IAiElementDeclaration[];
    /** JSON-able summary of the instance for result shaping. Default: `{ kind }`. */
    summarize?(): unknown | Promise<unknown>;
}

export interface IAiVisible {
    readonly aiVision: IAiVisionDescriptor;
}

export function isAiVisible(value: unknown): value is IAiVisible {
    if (!value || (typeof value !== "object" && typeof value !== "function") || isRemoteData(value)) return false;
    const descriptor = (value as { aiVision?: unknown }).aiVision as IAiVisionDescriptor | null | undefined;
    return !!descriptor && typeof descriptor === "object"
        && typeof descriptor.kind === "string" && Array.isArray(descriptor.members);
}

// ── Registry for objects we do not own ──────────────────────────────────────────────────────────
// A descriptor factory keyed by constructor, consulted when an instance carries no `aiVision` of
// its own. Lets plain classes (or third-party values) join the tree without being modified.

type Constructor = abstract new (...args: never[]) => unknown;
type DescriptorFactory = (instance: unknown) => IAiVisionDescriptor;

const registry = new Map<Constructor, DescriptorFactory>();
const instanceRegistry = new WeakMap<object, DescriptorFactory>();

export function registerAiVision(ctor: Constructor, describe: DescriptorFactory): void {
    registry.set(ctor, describe);
}

export function registerAiVisionFor(instance: object, describe: DescriptorFactory): void {
    instanceRegistry.set(instance, describe);
}

/** The descriptor for a value: its own `aiVision`, else the registry (walking the prototype chain). */
export function getAiVision(value: unknown): IAiVisionDescriptor | undefined {
    if (isAiVisible(value)) return value.aiVision;
    if (!value || typeof value !== "object") return undefined;
    const instanceFactory = instanceRegistry.get(value);
    if (instanceFactory) return instanceFactory(value);
    if (registry.size === 0) return undefined;
    let proto = Object.getPrototypeOf(value) as object | null;
    while (proto && proto !== Object.prototype) {
        const factory = registry.get(proto.constructor as Constructor);
        if (factory) return factory(value);
        proto = Object.getPrototypeOf(proto) as object | null;
    }
    return undefined;
}


