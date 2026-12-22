import { joinChildPath, parsePath, PathSyntaxError } from "./path-parser.js";
import { formatMember } from "./hint.js";
import { oneLine, originMark } from "./text.js";
import { READ_ONLY_GUARD } from "./approval.js";
import { memberListSeenKey, visibleMembers } from "./types.js";
import type { IAiChild, IAiVisionDescriptor } from "./types.js";
import { PathError } from "./errors.js";
import { splitPath, Walk } from "./walk.js";

/**
 * Full-text search over the descriptor graph.
 *
 * Walks from the root through `children()` and through properties a descriptor marked `node: true`,
 * so the walk is side-effect free by construction: it visits only what a node declared safe. It never calls: a child
 * that is listed with a call (`.find("x")`) is a result, but the search does not look behind it.
 * Results are ranked by query coverage, exact-word matches, hit origin, then concrete instance path.
 *
 * A node that fails costs only itself, and a tree that is too large is searched in part. In both cases the
 * last entry of the answer says which paths were left out, because an agent takes an empty list for "there is no such thing".
 */

/** `note` is not a hit: it is the last entry when a part of the tree was not searched, and `matchedLine` says which. */
export type IHelpSearchOrigin = "member" | "kind-summary" | "element" | "help-text" | "child-entry" | "note";

export interface IHelpSearchHit {
    path: string;
    kind: string;
    matchedLine: string;
    /** The descriptor data that produced this result. */
    origin?: IHelpSearchOrigin;
}

interface SearchCandidate {
    hit: IHelpSearchHit;
    matchedTokens: number;
    exactTokens: number;
    traversalOrder: number;
}

interface MatchScore {
    matchedTokens: number;
    exactTokens: number;
}

/** Nodes that are searched, how far below the root, and how many places are looked at to find them. */
const MAX_NODES = 300;
const MAX_DEPTH = 5;
const MAX_STEPS = 1_000;
/** Paths that the note about an incomplete search names. */
const MAX_NOTED_PATHS = 3;

const STOP_WORDS = new Set((
    "a about above after again against all am an and any are as at be because been before " +
    "being below between both but by can could did do does doing down during each few for " +
    "from further had has have having he her here hers herself him himself his how i if in " +
    "into is it its itself me more most my myself no nor not of off on once only or other " +
    "our ours ourselves out over own same she should so some such than that the their theirs " +
    "them themselves then there these they this those through to too under until up very " +
    "was we were what when where which while who whom why will with would you your yours " +
    "yourself yourselves"
).split(/\s+/));

export async function helpSearch(root: unknown, query: string, limit = 20): Promise<IHelpSearchHit[]> {
    const allQueryTokens = tokenize(query);
    if (allQueryTokens.length === 0) return [];
    const substantiveTokens = allQueryTokens.filter(token => !STOP_WORDS.has(token));
    // Keep short all-stop-word searches useful (for example, searching for "to").
    const queryTokens = substantiveTokens.length > 0 ? substantiveTokens : allQueryTokens;
    const candidates: SearchCandidate[] = [];
    const collect: Collect = (text, hit) => addCandidate(text, queryTokens, hit, candidates);
    const { failed, beyond } = await searchTree(root, collect);

    candidates.sort(compareCandidates);
    const boundedLimit = Number.isFinite(limit) ? Math.max(1, limit) : 20;
    const hits = dedupe(candidates).slice(0, boundedLimit).map(candidate => candidate.hit);
    const note = incompleteNote(failed, beyond);
    return note ? [...hits, note] : hits;
}

type Collect = (searchableText: string, hit: IHelpSearchHit) => void;

/** A place that the search still has to look at. */
interface Place {
    readonly path: string;
    readonly depth: number;
    /** `undefined` when it is not a node. */
    enter(): Promise<Walk | undefined>;
}

/** Gives the texts of every node that it reaches to `collect`, nearest nodes first. Returns the paths it left out. */
async function searchTree(root: unknown, collect: Collect): Promise<{ readonly failed: string[]; readonly beyond: string[] }> {
    const failed: string[] = [];
    const beyond: string[] = [];
    const visited = new Set<unknown>();
    const collected = new Set<string>();
    let nodes = 0;
    // Nobody reads the values on the way, so a remote need not send them.
    const start = new Walk(root, { guard: READ_ONLY_GUARD, maxLength: 1 });
    const queue: Place[] = [{ path: "", depth: 0, enter: async () => start }];

    for (let at = 0; at < queue.length; at++) {
        const { path, depth, enter } = queue[at];
        if (at >= MAX_STEPS) {
            beyond.push(...queue.slice(at).map(place => place.path));
            break;
        }
        try {
            const walk = await enter();
            const descriptor = walk?.descriptor;
            if (!walk || !descriptor || !isNew(walk.current, descriptor, visited)) continue;
            if (depth > MAX_DEPTH || nodes >= MAX_NODES) {
                if (hasUnknownText(descriptor, collected)) beyond.push(path);
                continue;
            }
            nodes++;
            collectNode(path, descriptor, collected, collect);
            if (descriptor.restricted?.()) continue;
            for (const member of visibleMembers(descriptor.members)) {
                // `node: true` is the author's statement that *reading* this property is safe; a
                // `caution` on it describes what its members do (fs writes), not the read itself.
                if (member.kind !== "property" || member.node !== true) continue;
                queue.push({ path: joinChildPath(path, `.${member.name}`), depth: depth + 1, enter: () => stepTo(walk, `.${member.name}`) });
            }
            const children = await descriptor.children?.() ?? [];
            for (const child of children) {
                const childPath = joinChildPath(path, child.segment);
                const childLine = `${childPath} - ${oneLine(child.kind)}: ${oneLine(child.summary)}`;
                collect(childLine, {
                    path: childPath,
                    kind: child.kind,
                    matchedLine: childLine + originMark(descriptor.origin),
                    origin: "child-entry",
                });
                if (!child.restricted) queue.push({ path: childPath, depth: depth + 1, enter: () => stepTo(walk, child.segment, children) });
            }
        } catch {
            failed.push(path); // what it gave before stays, and so do the nodes below it that are known
        }
    }
    return { failed, beyond };
}

/**
 * False for a node that was searched already under another path: the same object, or a new wrapper with the same
 * `identity()`. A link from each child to its parent would use up the search otherwise.
 */
function isNew(node: unknown, descriptor: IAiVisionDescriptor, visited: Set<unknown>): boolean {
    const identity = descriptor.identity?.();
    const keys = [node, ...(identity === undefined ? [] : [`${descriptor.kind} ${identity}`])];
    const isKnown = keys.some(key => visited.has(key));
    for (const key of keys) visited.add(key);
    return !isKnown;
}

/** False for the 301st item of a list of simple items: all that a search finds in it was collected from the others. */
function hasUnknownText(descriptor: IAiVisionDescriptor, collected: ReadonlySet<string>): boolean {
    return !collected.has(memberListSeenKey(descriptor))
        || !!descriptor.children
        || visibleMembers(descriptor.members).some(member => member.node === true);
}

function incompleteNote(failed: readonly string[], beyond: readonly string[]): IHelpSearchHit | undefined {
    const parts = [
        failed.length ? `Failed: ${pathList(failed)}.` : "",
        beyond.length ? `Too many or too deep: ${pathList(beyond)}.` : "",
    ].filter(Boolean);
    if (parts.length === 0) return undefined;
    const path = joinChildPath((failed[0] ?? beyond[0]) || "", "$help");
    return { path, kind: "note", matchedLine: `Not everything was searched. ${parts.join(" ")} Look there yourself, first with "${path}".`, origin: "note" };
}

function pathList(paths: readonly string[]): string {
    const rest = paths.length - MAX_NOTED_PATHS;
    return paths.slice(0, MAX_NOTED_PATHS).map(path => path || "(root)").join(", ") + (rest > 0 ? ` and ${rest} more` : "");
}

/**
 * The texts of one node. A text that all nodes of a kind share is collected once: a member match on Page reads the
 * same for every page.
 */
function collectNode(path: string, descriptor: IAiVisionDescriptor, collected: Set<string>, collectHit: Collect): void {
    const written = originMark(descriptor.origin);
    const isFirst = (key: string): boolean => !collected.has(key) && !!collected.add(key);
    const collect: Collect = (text, hit) => {
        if (isFirst(JSON.stringify([descriptor.kind, written, hit.origin, text]))) collectHit(text, hit);
    };
    const nodeLine = `${oneLine(descriptor.kind)} - ${oneLine(descriptor.summary)}`;
    // An app may put the title of a document into the summary. The entry in the list of children has it already.
    if (isFirst(memberListSeenKey(descriptor))) {
        collect(nodeLine, { path: path || "(root)", kind: descriptor.kind, matchedLine: nodeLine + written, origin: "kind-summary" });
    }

    for (const member of visibleMembers(descriptor.members)) {
        const line = formatMember(member).trim();
        collect(`${member.name} ${line}`, {
            path: joinChildPath(path, member.kind === "method" ? `${member.name}()` : member.name),
            kind: descriptor.kind,
            matchedLine: line + written,
            origin: "member",
        });
        // A member's own help is indexed like a node's help: per line, in the lowest origin tier,
        // pointing at the `$help` path that shows it.
        for (const helpLine of member.help?.split("\n") ?? []) {
            if (!helpLine.trim()) continue;
            collect(`${member.name} ${helpLine}`, {
                path: `${joinChildPath(path, member.name)}.$help`,
                kind: descriptor.kind,
                matchedLine: helpLine.trim() + written,
                origin: "help-text",
            });
        }
    }

    // A request like "where do I change the language" is about a control on screen, not about the
    // property that sets it. Without this, `helpSearch` answers only `page.language` and the agent
    // never finds the button it was asked to point at.
    for (const element of descriptor.elements ?? []) {
        const matchedText = `${element.name} ${element.purpose}${element.where !== undefined ? ` ${element.where}` : ""}`;
        const line = element.where === undefined
            ? `element "${element.name}" - ${element.purpose}`
            : `element "${element.name}" - ${element.purpose}; where: ${element.where}`;
        collect(matchedText, {
            path: joinChildPath(path, "elements"),
            kind: descriptor.kind,
            matchedLine: `${line} Show it to the user with ${joinChildPath(path, `highlight("${element.name}")`)}.${written}`,
            origin: "element",
        });
    }

    const help = typeof descriptor.help === "function" ? descriptor.help() : descriptor.help;
    if (help) {
        for (const line of help.split("\n")) {
            if (!line.trim()) continue;
            collect(line, {
                path: path ? `${path}.$help` : "$help",
                kind: descriptor.kind,
                matchedLine: line.trim() + written,
                origin: "help-text",
            });
        }
    }
}

function addCandidate(
    searchableText: string,
    queryTokens: string[],
    hit: IHelpSearchHit,
    candidates: SearchCandidate[],
): void {
    const score = scoreMatch(searchableText, queryTokens);
    if (!score) return;
    candidates.push({ hit, ...score, traversalOrder: candidates.length });
}

function scoreMatch(text: string, queryTokens: string[]): MatchScore | undefined {
    const indexedTokens = new Set(tokenize(text));
    let matchedTokens = 0;
    let exactTokens = 0;
    for (const queryToken of queryTokens) {
        const matches = [...indexedTokens].filter(indexedToken => indexedToken.startsWith(queryToken));
        if (matches.length === 0) continue;
        matchedTokens++;
        if (matches.includes(queryToken)) exactTokens++;
    }
    return matchedTokens > 0 ? { matchedTokens, exactTokens } : undefined;
}

/** Split punctuation and camelCase, retaining each complete identifier alongside its words. */
function tokenize(text: string): string[] {
    const tokens = new Set<string>();
    for (const identifier of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
        const lowerIdentifier = identifier.toLowerCase();
        tokens.add(lowerIdentifier);
        const words = identifier
            .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
            .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
            .split(/\s+/);
        for (const word of words) tokens.add(word.toLowerCase());
    }
    return [...tokens];
}

function compareCandidates(a: SearchCandidate, b: SearchCandidate): number {
    // Coverage is the primary relevance tier; exact word matches break ties above prefixes.
    return b.matchedTokens - a.matchedTokens
        || b.exactTokens - a.exactTokens
        || originRank(b.hit.origin) - originRank(a.hit.origin)
        || Number(b.hit.path.includes("[")) - Number(a.hit.path.includes("["))
        || a.traversalOrder - b.traversalOrder;
}

function originRank(origin: IHelpSearchOrigin | undefined): number {
    switch (origin) {
        case "member":
        case "kind-summary":
        case "element":
            return 2;
        case "child-entry":
            return 1;
        default:
            return 0;
    }
}

/**
 * Follows a member or a child segment from a node, by the rules of any path. `undefined` when it does
 * not lead to a node, or only through something that an approval hook would be asked about. Throws when code of the
 * app or a remote fails.
 * @param listed the children of the node, when the segment is one of them.
 */
async function stepTo(from: Walk, segment: string, listed?: readonly IAiChild[]): Promise<Walk | undefined> {
    try {
        const { steps, about } = splitPath(parsePath(segment.startsWith(".") ? segment.slice(1) : segment));
        if (about) return undefined;
        const walk = from.branch(listed);
        await walk.follow(steps);
        return walk.descriptor && walk;
    } catch (error) {
        if (error instanceof PathError || error instanceof PathSyntaxError) return undefined;
        throw error;
    }
}

function dedupe(candidates: SearchCandidate[]): SearchCandidate[] {
    const seen = new Set<string>();
    return candidates.filter(candidate => {
        const { path, matchedLine } = candidate.hit;
        const key = `${path}|${matchedLine}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}
