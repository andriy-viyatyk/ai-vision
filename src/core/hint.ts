import {
    DEFAULT_CHILDREN_LIMIT,
    IAiChild,
    IAiMember,
    IAiMemberGroup,
    IAiVisionDescriptor,
    isMemberListSeen,
    memberGroupSeenKey,
    memberListSeenKey,
    visibleMembers,
} from "./types.js";
import { callAdvice } from "./node-access.js";
import { joinChildPath } from "./path-parser.js";
import { childrenTotal } from "./remote-data.js";
import { nameList, oneLine, originMark } from "./text.js";

/** Longest line of member names in an error hint, about 250 tokens. */
const MAX_NAMES_TEXT = 1_000;

/**
 * Hint text for a node. Two parts, matching the descriptor's two halves:
 * the member list (deduped per session by the caller) and the instance-level children
 * list (always shown, because it is what exists right now).
 */

export interface IHint {
    kind: string;
    text: string;
    /**
     * Everything this hint adds to the session's seen set: the kind, its member list (`memberListSeenKey`) and the
     * member groups that were printed in full (`memberGroupSeenKey`). `resolveCall` adds them to the set it was given.
     * A host that rebuilds the set, for example in another process, adds these. Absent when no member list was printed.
     */
    seen?: readonly string[];
    /** Only the member groups in `seen`. A host written for 1.6 adds `kind` and these. */
    groups?: readonly string[];
}

/** How many live children a list shows, and the advice on its `… +N more` line. */
export interface IChildrenCap {
    /** At most this many children are listed; `Infinity` lists all. */
    readonly limit: number;
    /** Replaces the default advice after `… +N more — `. */
    readonly more?: string;
    /** The node has `index()`: the default advice then names a child to read. */
    readonly indexable?: boolean;
}

/** The children cap a descriptor asks for: `childrenLimit` (default 20) and `childrenMore`. */
export function childrenCapOf(descriptor: IAiVisionDescriptor): IChildrenCap {
    const declared = descriptor.childrenLimit;
    const limit = declared === Infinity
        ? Infinity
        : typeof declared === "number" && Number.isFinite(declared) && declared >= 0
            ? Math.floor(declared)
            : DEFAULT_CHILDREN_LIMIT;
    const more = typeof descriptor.childrenMore === "string" && descriptor.childrenMore.trim()
        ? oneLine(descriptor.childrenMore)
        : undefined;
    return { limit, ...(more ? { more } : {}), ...(descriptor.index ? { indexable: true } : {}) };
}

function capChildren(children: readonly IAiChild[], cap: IChildrenCap | undefined): { shown: readonly IAiChild[]; rest: number } {
    const shown = cap && children.length > cap.limit ? children.slice(0, cap.limit) : children;
    return { shown, rest: childrenTotal(children) - shown.length };
}

/** The first line of a node: its kind and summary, and who wrote them when it was not the host. */
function headline(descriptor: IAiVisionDescriptor): string {
    return `${oneLine(descriptor.kind)} — ${oneLine(descriptor.summary)}${originMark(descriptor.origin)}`;
}

/**
 * `  … +N more — <advice>`. The list in `$describe` is cut too when it is long, so the advice says how
 * to get more of it, and names one child to read where the node takes a key.
 * @param path of the node, empty at the root; `undefined` means the list is relative to an unnamed object.
 * @param next the first child that is not listed.
 */
function moreLine(rest: number, cap: IChildrenCap, path: string | undefined, next: IAiChild | undefined): string {
    return `  … +${rest} more — ${cap.more ?? defaultMoreAdvice(cap, path, next)}`;
}

function defaultMoreAdvice(cap: IChildrenCap, path: string | undefined, next: IAiChild | undefined): string {
    const list = path === undefined
        ? `full list: "$describe" on this object (its "children" field)`
        : `full list: call "${path ? `${path}.$describe` : "$describe"}" (its "children" field)`;
    const one = cap.indexable && path !== undefined && next?.segment?.startsWith("[")
        ? `read one by its key, as in ${joinChildPath(path, next.segment)}; `
        : "";
    return `${one}${list}, with a larger maxLength if that is cut.`;
}

function childLine(prefix: string, child: IAiChild): string {
    const line = `  ${prefix} — ${oneLine(child.kind)}: ${oneLine(child.summary)}`;
    return child.restricted ? `${line} [restricted: ${oneLine(child.restricted)}]` : line;
}

/**
 * The `children (live):` block. With a `cap`, at most `cap.limit` children are listed and the
 * rest are counted in a final `… +N more` line; without one, every child is listed.
 */
export function formatChildren(path: string, children: readonly IAiChild[], cap?: IChildrenCap): string {
    if (children.length === 0) return "";
    const { shown, rest } = capChildren(children, cap);
    const lines = shown.map(child => childLine(joinChildPath(path, child.segment), child));
    if (rest > 0 && cap) lines.push(moreLine(rest, cap, path, children[shown.length]));
    return `children (live):\n${lines.join("\n")}`;
}

function formatRelativeChildren(children: readonly IAiChild[], cap?: IChildrenCap): string {
    if (children.length === 0) return "";
    const { shown, rest } = capChildren(children, cap);
    const lines = shown.map(child => childLine(child.segment, child));
    if (rest > 0 && cap) lines.push(moreLine(rest, cap, undefined, undefined));
    return `children (relative to this object):\n${lines.join("\n")}`;
}

export function formatMember(member: IAiMember): string {
    const name = member.kind === "method" ? oneLine(member.signature ?? `${member.name}()`) : member.name;
    const flags: string[] = [];
    if (member.writable) flags.push("writable");
    if (member.caution) flags.push(`CAUTION: ${oneLine(member.caution)}`);
    const suffix = flags.length ? ` [${flags.join("; ")}]` : "";
    return `  ${name} — ${oneLine(member.summary)}${suffix}`;
}

interface MemberListOptions {
    readonly groups?: readonly IAiMemberGroup[];
    /** The session's seen set: a group already in it prints as one compact line. Omit to print
     *  every group in full. */
    readonly seen?: ReadonlySet<string>;
    /** Path the compact line points at for the full lines; `undefined` = an unnamed object. */
    readonly helpPath?: string;
}

interface MemberList {
    readonly text: string;
    /** Seen-set entries of the groups printed in full. */
    readonly fullGroups: readonly string[];
}

function groupTitle(key: string, groups: readonly IAiMemberGroup[] | undefined): string {
    const title = oneLine(groups?.find(group => group.key === key)?.title ?? "").replace(/:+$/, "").trim();
    return title || key;
}

/** How to get member lines again that the session has: all of them, or one member with its details. */
function repeatAdvice(helpPath: string | undefined): string {
    const one = helpPath === undefined ? "" : `, or read one with "${helpPath ? `${helpPath}.` : ""}<member>.$help"`;
    return `full lines were sent earlier in this session; for all of them again pass hints: "always"${one}`;
}

/**
 * Members in declared order; the members of a shared group are printed together, at the first
 * member's position, under the group's title. A group already in `seen` prints one line with the
 * member names only.
 */
function renderMembers(allMembers: readonly IAiMember[], options: MemberListOptions = {}): MemberList {
    const members = visibleMembers(allMembers);
    if (members.length === 0) return { text: "", fullGroups: [] };
    const lines: string[] = [];
    const fullGroups: string[] = [];
    const printedGroups = new Set<string>();
    for (const member of members) {
        if (!member.group) {
            lines.push(formatMember(member));
            continue;
        }
        if (printedGroups.has(member.group)) continue;
        printedGroups.add(member.group);
        const groupMembers = members.filter(item => item.group === member.group);
        const title = groupTitle(member.group, options.groups);
        const seenKey = memberGroupSeenKey(member.group);
        if (options.seen?.has(seenKey)) {
            lines.push(`  ${title}: ${groupMembers.map(item => item.name).join(", ")} — ${repeatAdvice(options.helpPath)}.`);
        } else {
            lines.push(`  ${title}:`);
            for (const item of groupMembers) lines.push(`  ${formatMember(item)}`);
            fullGroups.push(seenKey);
        }
    }
    return { text: `members:\n${lines.join("\n")}`, fullGroups };
}

/** The members of a list that the session has: their names only, each group on a line of its own. */
function renderMemberNames(allMembers: readonly IAiMember[], groups: readonly IAiMemberGroup[] | undefined, helpPath: string): string {
    const members = visibleMembers(allMembers);
    if (members.length === 0) return "";
    const byGroup = new Map<string | undefined, string[]>();
    for (const member of members) {
        const names = byGroup.get(member.group) ?? [];
        names.push(member.kind === "method" ? `${member.name}()` : member.name);
        byGroup.set(member.group, names);
    }
    const lines = [...byGroup].map(([group, names]) => `  ${group ? `${groupTitle(group, groups)}: ` : ""}${names.join(", ")}`);
    return `members (${repeatAdvice(helpPath)}):\n${lines.join("\n")}`;
}

/**
 * The `<path>.<member>.$help` text for one member: its member line, its own `help`, and for a
 * method how to call it. `memberPath` is the member's full path.
 */
export function buildMemberHelp(memberPath: string, member: IAiMember): string {
    const parts = [formatMember(member).trim()];
    const help = member.help?.trim();
    if (help) parts.push(help);
    if (member.kind === "method") parts.push(callAdvice(memberPath));
    return parts.join("\n\n");
}

/**
 * Build the hint returned alongside a result.
 * @param includeMembers false once the session has this member list (`isMemberListSeen`).
 * @param seen the session's seen set, read only: shared member groups already in it print as one
 *   compact line. Omit it (as for `hints: "always"`) to print every group in full. The caller
 *   records `IHint.seen`.
 */
export async function buildHint(
    path: string,
    descriptor: IAiVisionDescriptor,
    includeMembers: boolean,
    relativeChildren = false,
    seen?: ReadonlySet<string>,
): Promise<IHint> {
    const parts: string[] = [headline(descriptor)];
    const restricted = descriptor.restricted?.();
    if (restricted) parts.push(`restricted: ${restricted}`);
    const children = await descriptor.children?.() ?? [];
    const cap = childrenCapOf(descriptor);
    const childrenText = relativeChildren
        ? formatRelativeChildren(children, cap)
        : formatChildren(path, children, cap);
    if (childrenText) parts.push(childrenText);
    if (path === "" && !relativeChildren && descriptor.overview) parts.push(descriptor.overview);
    if (!includeMembers) return { kind: descriptor.kind, text: parts.join("\n") };
    const { text, fullGroups } = renderMembers(descriptor.members, {
        groups: descriptor.groups,
        seen,
        helpPath: relativeChildren ? undefined : path,
    });
    if (text) parts.push(text);
    if (!relativeChildren) parts.push(detailsLine(path));
    return {
        kind: descriptor.kind,
        text: parts.join("\n"),
        seen: [descriptor.kind, memberListSeenKey(descriptor), ...fullGroups],
        ...(fullGroups.length ? { groups: fullGroups } : {}),
    };
}

function detailsLine(path: string): string {
    return `Details: call with path "${path ? `${path}.$help` : "$help"}".`;
}

/**
 * The hint next to an error about a name. When the session has the member list already, only what the agent needs to
 * correct the name: the names, or the ones that can be assigned.
 */
export async function buildErrorHint(
    path: string,
    descriptor: IAiVisionDescriptor,
    includeMembers: boolean,
    relativeChildren = false,
    seen?: ReadonlySet<string>,
    names: "all" | "writable" = "all",
): Promise<IHint> {
    if (includeMembers) return buildHint(path, descriptor, true, relativeChildren, seen);
    const line = names === "all" ? await memberNames(descriptor) : writableNames(descriptor);
    return {
        kind: descriptor.kind,
        text: relativeChildren ? line : `${line}\n${detailsLine(path)}`,
    };
}

/** `Members of Page: title, close(), editor`: what a path can name on the node, in one line. */
async function memberNames(descriptor: IAiVisionDescriptor): Promise<string> {
    const names = visibleMembers(descriptor.members).map(member => member.kind === "method" ? `${member.name}()` : member.name);
    for (const { segment } of await descriptor.children?.() ?? []) {
        const [, name, call] = /^\.([\w$]+)(\()?/.exec(segment) ?? [];
        if (name) names.push(call ? `${name}()` : name);
    }
    const unique = [...new Set(names)];
    return unique.length ? `Members of ${ownerOf(descriptor)}: ${nameList(unique, MAX_NAMES_TEXT)}` : `${ownerOf(descriptor)} has no members.`;
}

function writableNames(descriptor: IAiVisionDescriptor): string {
    const names = visibleMembers(descriptor.members).filter(member => member.writable).map(member => member.name);
    return names.length
        ? `Writable members of ${ownerOf(descriptor)}: ${nameList(names, MAX_NAMES_TEXT)}`
        : `No member of ${ownerOf(descriptor)} is writable.`;
}

function ownerOf(descriptor: IAiVisionDescriptor): string {
    return `${oneLine(descriptor.kind)}${originMark(descriptor.origin)}`;
}

/**
 * A child in a `$describe` payload: the raw `IAiChild` plus the absolute path it resolves at, so a
 * consumer building a tree does not have to re-implement `joinChildPath`.
 */
export interface IAiDescriptionChild extends IAiChild {
    readonly path: string;
}

/**
 * The `$describe` payload — the same descriptor `$help` renders as prose, projected to data.
 *
 * For programmatic consumers (a tree view, a generated client, a test harness). Agents should keep
 * using `$help`: prose is the better artifact for them, and its wording is free to change, whereas
 * this shape is a contract.
 */
export interface IAiDescription {
    /** Where this node was resolved; "" at the root. */
    readonly path: string;
    readonly kind: string;
    readonly summary: string;
    /** Visible members, including their `help` and `group` fields. */
    readonly members: readonly IAiMember[];
    /** How many members there are, when `maxLength` cut the list. */
    readonly membersTotal?: number;
    /** Every live child: `$describe` is never capped by `childrenLimit`. */
    readonly children: readonly IAiDescriptionChild[];
    /** How many children there are, when `maxLength` cut the list, or a remote model has more than one
     *  answer carries. */
    readonly childrenTotal?: number;
    /** `IAiVisionDescriptor.origin`. */
    readonly origin?: string;
    /** Titles of the shared member groups, when the descriptor declares them. */
    readonly groups?: readonly IAiMemberGroup[];
    /** The descriptor's compact first-step map, when it declares one. */
    readonly overview?: string;
    /** Long-form help, already resolved when the descriptor supplies it as a function. */
    readonly help?: string;
    /** Canonical root-relative path, when the node is addressable. */
    readonly identity?: string;
    /** The node is described but nothing under it resolves — same rule as `$help`. */
    readonly restricted?: string;
}

/** The structured `$describe` rendering: the `$help` descriptor as data rather than prose. Complete;
 *  `shapeDescription` bounds it. */
export async function buildDescription(path: string, descriptor: IAiVisionDescriptor): Promise<IAiDescription> {
    const help = typeof descriptor.help === "function" ? descriptor.help() : descriptor.help;
    const children = await descriptor.children?.() ?? [];
    const identity = descriptor.identity?.();
    const restricted = descriptor.restricted?.();
    return {
        path,
        kind: descriptor.kind,
        summary: descriptor.summary,
        members: visibleMembers(descriptor.members),
        children: children.map(child => ({ ...child, path: joinChildPath(path, child.segment) })),
        ...(childrenTotal(children) > children.length ? { childrenTotal: childrenTotal(children) } : {}),
        ...(descriptor.origin ? { origin: descriptor.origin } : {}),
        ...(descriptor.groups?.length ? { groups: descriptor.groups } : {}),
        ...(descriptor.overview ? { overview: descriptor.overview } : {}),
        ...(help ? { help: help.trim() } : {}),
        ...(identity ? { identity } : {}),
        ...(restricted ? { restricted } : {}),
    };
}

/** A `$help` text, and what it adds to the session's seen set when the agent gets all of it (see `IHint.seen`). */
export interface IHelpText {
    readonly text: string;
    readonly seen: readonly string[];
}

/**
 * The full `$help` rendering: long-form help, then members, then live children, which follow the descriptor's cap.
 * @param seen the session's seen set, read only: a member list that is in it prints as names, and so does a shared
 *   group. Omit it (as for `hints: "always"`) to print every line.
 */
export async function buildHelp(path: string, descriptor: IAiVisionDescriptor, seen?: ReadonlySet<string>): Promise<IHelpText> {
    const parts: string[] = [headline(descriptor)];
    if (descriptor.overview) parts.push(descriptor.overview);
    const help = typeof descriptor.help === "function" ? descriptor.help() : descriptor.help;
    if (help) parts.push(help.trim());
    const isSent = !!seen && isMemberListSeen(seen, descriptor);
    const { text, fullGroups } = isSent
        ? { text: renderMemberNames(descriptor.members, descriptor.groups, path), fullGroups: [] }
        : renderMembers(descriptor.members, { groups: descriptor.groups, seen, helpPath: path });
    if (text) parts.push(text);
    const childrenText = formatChildren(path, await descriptor.children?.() ?? [], childrenCapOf(descriptor));
    if (childrenText) parts.push(childrenText);
    return { text: parts.join("\n\n"), seen: isSent ? [] : [descriptor.kind, memberListSeenKey(descriptor), ...fullGroups] };
}
