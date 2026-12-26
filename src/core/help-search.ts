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
 * A member is one result, however many texts of it match and however many nodes have it. Results are ranked by where
 * the words of the query stand (see `WEIGHTS`), by how rare they are in this tree, and by how many of them match.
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
    /** Other nodes that have the same member: its path on each of them, at most 5. */
    alsoAt?: string[];
}

/** One thing that can be found, with its texts. */
interface SearchEntry {
    /** Where it is: more than one place for a member that several kinds share. */
    readonly places: { readonly path: string; readonly kind: string; readonly about: Words }[];
    /** The words of its name; none when it has no name of its own. */
    readonly name: Words;
    readonly line: string;
    readonly lineWords: Words;
    readonly origin: IHelpSearchOrigin;
    /** Help lines, read when they match better than the line does. */
    readonly help: readonly { readonly text: string; readonly words: Words }[];
    /** The path of a result that only the help explains. */
    readonly helpPath?: string;
    readonly written: string;
}

type Words = ReadonlySet<string>;

/**
 * What a word of the query is worth by where it stands. The name of a member says best what it is for. `about` is the kind
 * and summary of the node: it finds nothing alone, but it prefers the `click` of a web page for "click in a web page".
 */
const WEIGHTS = { name: 3, line: 1.5, help: 1, about: 0.6 } as const;
/** A word that only begins with the word of the query, as `rows` for `row`. */
const PREFIX_MATCH = 0.6;
/** Share of the score that does not depend on how many words of the query match. */
const COVERAGE_BASE = 0.4;
/** Share of the name's weight that does not depend on how much of the name the query says: `openFile` before `openFileWithDialog`. */
const NAME_BASE = 0.7;
const MAX_PLACES_SHOWN = 5;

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
    const entries = new Map<string, SearchEntry>();
    const { failed, beyond } = await searchTree(root, entries);

    const boundedLimit = Number.isFinite(limit) ? Math.max(1, limit) : 20;
    const hits = rank([...entries.values()], queryTokens).slice(0, boundedLimit);
    const note = incompleteNote(failed, beyond);
    return note ? [...hits, note] : hits;
}

/** A place that the search still has to look at. */
interface Place {
    readonly path: string;
    readonly depth: number;
    /** `undefined` when it is not a node. */
    enter(): Promise<Walk | undefined>;
}

/** Adds what every node that it reaches has to `entries`, nearest nodes first. Returns the paths it left out. */
async function searchTree(root: unknown, entries: Map<string, SearchEntry>): Promise<{ readonly failed: string[]; readonly beyond: string[] }> {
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
            collectNode(path, descriptor, collected, entries);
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
                const line = `${childPath} - ${oneLine(child.kind)}: ${oneLine(child.summary)}`;
                addEntry(entries, { path: childPath, kind: child.kind }, { line, origin: "child-entry", written: originMark(descriptor.origin) });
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
 * The texts of one node. What all nodes of a kind share is collected once: a member match on Page reads the same for
 * every page. A member that another kind has too gets one more place.
 */
function collectNode(path: string, descriptor: IAiVisionDescriptor, collected: Set<string>, entries: Map<string, SearchEntry>): void {
    const written = originMark(descriptor.origin);
    const nodeLine = `${oneLine(descriptor.kind)} - ${oneLine(descriptor.summary)}`;
    const about = wordsOf(nodeLine);
    const add = (at: string, texts: EntryTexts): void => addEntry(entries, { path: at, kind: descriptor.kind, about }, { ...texts, written });

    // An app may put the title of a document into the summary. The entry in the list of children has it already.
    const listKey = memberListSeenKey(descriptor);
    if (!collected.has(listKey)) add(path || "(root)", { line: nodeLine, origin: "kind-summary" });
    collected.add(listKey);

    for (const member of visibleMembers(descriptor.members)) {
        add(joinChildPath(path, member.kind === "method" ? `${member.name}()` : member.name), {
            name: member.name,
            line: formatMember(member).trim(),
            origin: "member",
            help: member.help,
            helpPath: `${joinChildPath(path, member.name)}.$help`,
        });
    }

    // A request like "where do I change the language" is about a control on screen, not about the
    // property that sets it. Without this, `helpSearch` answers only `page.language` and the agent
    // never finds the button it was asked to point at.
    for (const element of descriptor.elements ?? []) {
        const where = element.where === undefined ? "" : `; where: ${element.where}`;
        add(joinChildPath(path, "elements"), {
            name: element.name,
            line: `element "${element.name}" - ${element.purpose}${where}`,
            shown: ` Show it to the user with ${joinChildPath(path, `highlight("${element.name}")`)}.`,
            origin: "element",
        });
    }

    const help = typeof descriptor.help === "function" ? descriptor.help() : descriptor.help;
    if (help?.trim()) {
        const helpPath = path ? `${path}.$help` : "$help";
        add(helpPath, { line: "", origin: "help-text", help, helpPath });
    }
}

interface EntryTexts {
    readonly name?: string;
    readonly line: string;
    /** Printed after the line, but not searched. */
    readonly shown?: string;
    readonly origin: IHelpSearchOrigin;
    readonly help?: string;
    readonly helpPath?: string;
    readonly written?: string;
}

/** Adds an entry, or one more place to the entry with the same texts: once for each kind. */
function addEntry(entries: Map<string, SearchEntry>, place: { path: string; kind: string; about?: Words }, texts: EntryTexts): void {
    const { name = "", line, shown = "", origin, help = "", helpPath, written = "" } = texts;
    const key = JSON.stringify([origin, written, name, line, help]);
    const { path, kind, about = NO_WORDS } = place;
    const known = entries.get(key);
    if (known) {
        if (!known.places.some(other => other.kind === kind)) known.places.push({ path, kind, about });
        return;
    }
    entries.set(key, {
        places: [{ path, kind, about }],
        name: wordsOf(name),
        line: line + shown,
        lineWords: wordsOf(line),
        origin,
        help: help.split("\n").filter(text => text.trim()).map(text => ({ text: text.trim(), words: wordsOf(text) })),
        helpPath,
        written,
    });
}

const NO_WORDS: Words = new Set();

function wordsOf(text: string): Words {
    return new Set(tokenize(text));
}

/** 1 for the word itself, less for a longer word that begins with it (or its singular), 0 for none. */
function matchIn(words: Words, token: string): number {
    if (words.has(token)) return 1;
    const singular = token.length > 3 && token.endsWith("s") ? token.slice(0, -1) : token;
    for (const word of words) if (word.startsWith(token) || word === singular) return PREFIX_MATCH;
    return 0;
}

function rank(entries: readonly SearchEntry[], queryTokens: readonly string[]): IHelpSearchHit[] {
    // A word that many entries have says little about the one that is meant.
    const rarity = queryTokens.map(token => {
        const having = entries.filter(({ name, lineWords, help }) =>
            matchIn(name, token) || matchIn(lineWords, token) || help.some(line => matchIn(line.words, token))).length;
        return Math.log(1 + entries.length / Math.max(1, having));
    });
    const shownPaths = new Set<string>();
    return entries
        .map((entry, order) => ({ ...scoreEntry(entry, queryTokens, rarity), order }))
        .filter(({ score }) => score > 0)
        // Between equals, a path to something that exists now comes first.
        .sort((a, b) => b.score - a.score
            || Number(b.hit.path.includes("[")) - Number(a.hit.path.includes("["))
            || a.order - b.order)
        .map(({ hit }) => hit)
        // A node is there as a member of its parent, as a child and by itself. The controls of a node share one path.
        .filter(({ path, origin }) => origin === "element" || (!shownPaths.has(path) && !!shownPaths.add(path)));
}

function scoreEntry(entry: SearchEntry, queryTokens: readonly string[], rarity: readonly number[]): { readonly score: number; readonly hit: IHelpSearchHit } {
    const weigh = (words: Words): number[] => queryTokens.map((token, index) => matchIn(words, token) * rarity[index]);
    const sum = (values: readonly number[]): number => values.reduce((total, value) => total + value, 0);
    const best = <T>(items: readonly T[], words: (item: T) => Words): { item: T; values: number[] } | undefined =>
        items.map(item => ({ item, values: weigh(words(item)) })).reduce<{ item: T; values: number[] } | undefined>(
            (found, next) => found && sum(found.values) >= sum(next.values) ? found : next, undefined);

    const place = best(entry.places, ({ about }) => about)!;
    const help = best(entry.help, ({ words }) => words);
    const name = weigh(entry.name);
    const line = weigh(entry.lineWords);
    const nameWeight = WEIGHTS.name * (NAME_BASE + (1 - NAME_BASE) * namedShare(entry.name, queryTokens));

    let total = 0;
    let matched = 0;
    for (let index = 0; index < queryTokens.length; index++) {
        const own = Math.max(name[index] * nameWeight, line[index] * WEIGHTS.line, (help?.values[index] ?? 0) * WEIGHTS.help);
        if (own > 0) matched++;
        total += Math.max(own, place.values[index] * WEIGHTS.about);
    }
    const score = matched === 0 ? 0 : total * (COVERAGE_BASE + (1 - COVERAGE_BASE) * matched / queryTokens.length);

    const { path, kind } = place.item;
    const isInLine = sum(name) + sum(line) > 0;
    // A help line that has a word of the query which the name and the line lack is shown too.
    const adds = help && help.values.some((value, index) => value > 0 && !name[index] && !line[index]);
    const alsoAt = entry.places.filter(other => other !== place.item).slice(0, MAX_PLACES_SHOWN).map(other => other.path);
    return {
        score,
        hit: {
            path: isInLine || !entry.helpPath ? path : helpPathOf(entry, path),
            kind,
            matchedLine: (isInLine ? entry.line + (adds ? ` | ${help.item.text}` : "") : help?.item.text ?? entry.line) + entry.written,
            origin: isInLine ? entry.origin : "help-text",
            ...(alsoAt.length ? { alsoAt } : {}),
        },
    };
}

/** The `$help` of a member at the place that is shown. */
function helpPathOf(entry: SearchEntry, path: string): string {
    return path === entry.places[0].path && entry.helpPath ? entry.helpPath : `${path.replace(/\(\)$/, "")}.$help`;
}

/** How much of a name the query says, 0 to 1. */
function namedShare(name: Words, queryTokens: readonly string[]): number {
    const parts = [...name].filter(word => ![...name].some(other => other !== word && word.includes(other)));
    if (parts.length === 0) return 0;
    return parts.filter(word => queryTokens.some(token => word === token || word.startsWith(token))).length / parts.length;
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
