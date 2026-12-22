import { buildDescription, buildHelp, buildMemberHelp } from "./hint.js";
import { findMemberSuggestions, formatSuggestions } from "./member-suggestion.js";
import { assignMember, callAdvice, IDENTIFIER, isObject, isRemoteName, readItem, readMember } from "./node-access.js";
import { formatPath, joinChildPath } from "./path-parser.js";
import type { PathSegment } from "./path-parser.js";
import { childrenTotal, describeCut, isRemoteData, RemoteAnswer, remoteReader } from "./remote-data.js";
import type { DataKey, IRemoteAsk } from "./remote-data.js";
import { DEFAULT_MAX_LENGTH, isCutInside, shapeDescription, shapeRemoteAnswer, shapeResult } from "./result-shaper.js";
import type { IShapedResult } from "./result-shaper.js";
import { dataEntry, kindOfData, noEntryReason, shownValue } from "./shown-content.js";
import { oneLine } from "./text.js";
import { getAiVision } from "./types.js";
import type { IAiChild, IAiMember, IAiVisionDescriptor } from "./types.js";
import { isMap } from "./value-kind.js";

/**
 * The walk along a path, from a root to one value. The resolver, `expose` and `helpSearch` all use this
 * one, so a path means the same everywhere.
 *
 * - Every hop is awaited, so async facades need no special syntax.
 * - A node whose `restricted()` returns text stops the walk; only `$help` and `$describe` still answer.
 * - On a node with a descriptor, a name must be in `members` or be a live child.
 * - Brackets take an item. On a node without items they are another spelling of a member name
 *   (`node["my-name"]`), held to the same list, that can only be read.
 * - A value without a descriptor is data: a path reads the entries that a read of the value shows, and
 *   does nothing else with it (`undescribed: "open"` on a node above lifts this).
 * - Naming a method without calling it does nothing. The walk stops there: `method` is set.
 * - A node of a remote model is asked for exactly what the path names: the keys that follow a member
 *   travel with its request, because the value that comes back is shaped for reading and may be cut.
 */

/** A segment that moves the walk on. */
export type Step = Exclude<PathSegment, { type: "help" | "describe" }>;

/** What a path asks about the place where its steps end, instead of the value there. */
export type About = "help" | "describe";

export function splitPath(segments: readonly PathSegment[]): { readonly steps: readonly Step[]; readonly about?: About } {
    const last = segments.at(-1);
    return last?.type === "help" || last?.type === "describe"
        ? { steps: segments.slice(0, -1) as Step[], about: last.type }
        : { steps: segments as readonly Step[] };
}

/** A path that the model does not have or does not allow, as opposed to code of the app that threw. */
export class PathError extends Error {
    /** @param hint what to send with it about the node: the usual hint, the member list for a wrong
     *   name, or nothing because the message names the right one. */
    constructor(message: string, readonly hint: "node" | "members" | "none" = "node") {
        super(message);
        this.name = "PathError";
    }
}

/** One thing that a path does to a node of the app. */
interface IEffect {
    readonly action: "read" | "call" | "write";
    /** The step that is taken; the full path is the path so far with it. */
    readonly step: Step;
    /** The member; absent for an item. */
    readonly name?: string;
    /** Its declaration; absent for a live child that is not a method, and in data that is open. */
    readonly member?: IAiMember;
    readonly args?: readonly unknown[];
    readonly value?: unknown;
}

interface RemotePlace {
    readonly answer: RemoteAnswer;
    /** The keys the walk followed on this side, below `answer.value`. */
    readonly inside: readonly DataKey[];
}

export class Walk {
    /** The steps so far, each in the spelling that a path would use. */
    readonly path: Step[] = [];
    /** The value in front of each step, and the current one. `undefined` where only a remote was. */
    private readonly values: unknown[];
    /** The declared member that the last step named and did not call. */
    private member?: IAiMember;
    /** Set when the last step named a method and did not call it. `current` is then the function. */
    method?: { readonly name: string; readonly inBrackets: boolean };
    /** A method on the path ran. */
    called = false;
    /** Set while the current value is one that a remote sent, or a part of one. */
    private place?: RemotePlace;
    /** The descriptor of the current value, once it was read. */
    private described?: { readonly descriptor: IAiVisionDescriptor | undefined };

    /**
     * @param maxLength the size limit of the answer; a remote is asked for no more.
     * @param open `undescribed` as inherited from above the root.
     * @param listed the live children of the root, when the caller has just read them.
     */
    constructor(
        root: unknown,
        private readonly maxLength = DEFAULT_MAX_LENGTH,
        private open = false,
        private readonly listed?: readonly IAiChild[],
    ) {
        this.values = [root];
    }

    get current(): unknown {
        return this.values.at(-1);
    }

    /** The descriptor of the current value. Read once at each place, and only when it is needed. */
    get descriptor(): IAiVisionDescriptor | undefined {
        if (!this.described) {
            const descriptor = getAiVision(this.current);
            this.described = { descriptor };
            if (descriptor?.undescribed) this.open = descriptor.undescribed === "open";
        }
        return this.described.descriptor;
    }

    /** The path so far as text; empty at the root. */
    get address(): string {
        return formatPath(this.path);
    }

    /** The path so far, for a message. */
    private get here(): string {
        return `"${this.address || "(root)"}"`;
    }

    /**
     * The path that will lead here again: from the nearest node that knows its own path (`identity`),
     * else from the root. `undefined` when what a method returned lies in between.
     */
    canonicalPath(): string | undefined {
        for (let at = this.path.length; at >= 0; at--) {
            const identity = getAiVision(this.values[at])?.identity?.();
            const rest = this.path.slice(at);
            if (identity !== undefined) return rest.length ? joinChildPath(identity, formatPath(rest)) : identity;
            if (this.path[at - 1]?.type === "call") return undefined;
        }
        return this.address;
    }

    /** Another walk that starts at the current value, under the same rules. */
    branch(listed?: readonly IAiChild[]): Walk {
        void this.descriptor; // it decides about `open`
        return new Walk(this.current, this.maxLength, this.open, listed);
    }

    // ── Moving ──────────────────────────────────────────────────────────────────────────────────

    async follow(steps: readonly Step[]): Promise<void> {
        for (let at = 0; at < steps.length;) at += await this.take(steps[at], steps.slice(at + 1));
    }

    /** Calls the method that the last step named (`method`). */
    async callNamed(args: readonly unknown[]): Promise<void> {
        const { name, inBrackets } = this.method!; // the caller has checked it
        if (inBrackets) {
            // Hosts classify a call by its path, and a path that ends in brackets is a read.
            const advice = IDENTIFIER.test(name) ? ` Call it as "${this.address}".` : "";
            throw new PathError(`Nothing was called: a name in brackets is only read.${advice}`);
        }
        this.values.pop();
        this.path.pop();
        this.method = this.member = this.described = undefined;
        await this.take({ type: "call", name, args: [...args] }, []);
    }

    async assign(name: string, value: unknown): Promise<void> {
        const descriptor = this.enter();
        if (!descriptor && !this.isOpen()) {
            throw new PathError(`"${name}" cannot be assigned: ${this.here} is ${kindOfData(this.current)}, not a node of the model.`);
        }
        const member = await this.declared(name);
        if (descriptor && !member?.writable) {
            throw new PathError(`"${name}" is not writable on ${descriptor.kind}.`, "members");
        }
        await this.perform({ action: "write", step: { type: "member", name }, name, member, value });
    }

    /** Takes one step, and as many of `next` as a remote has followed. Returns how many in all. */
    private async take(step: Step, next: readonly Step[]): Promise<number> {
        const descriptor = this.enter();
        if (!descriptor && step.type !== "call") {
            const entry = await this.readData(keyOf(step));
            if (entry) return this.arrive(step, entry.value, next, { place: entry.place });
        }
        if (!descriptor && !this.isOpen()) throw this.notInData(step);

        const name = step.type === "index" ? await this.memberInBrackets(step.key) : step.name;
        const ask = this.askFor(step, next);
        if (name === undefined) {
            const item = await this.perform({ action: "read", step }, ask);
            if (item === undefined) throw this.noEntry(keyOf(step));
            return this.arrive(step, item, next);
        }

        const member = await this.declared(name);
        if (step.type === "call") {
            if (member?.kind === "property" && !this.open) throw notAMethod(name);
            const result = await this.perform({ action: "call", step, name, member, args: step.args }, ask);
            this.called = true;
            return this.arrive(step, result, next);
        }
        const spelled = memberStep(name);
        const inBrackets = step.type === "index";
        if (member?.kind === "method") {
            // Not an effect: a method is only looked up until it is called.
            const method = readMember(this.current, descriptor, name, ask && { ...ask, call: true });
            if (typeof method !== "function") throw this.noMethod(name);
            return this.arrive(spelled, method, next, { member, method: { name, inBrackets } });
        }
        const value = await this.perform({ action: "read", step: spelled, name, member }, ask);
        if (value === undefined && !descriptor && !(name in (this.current as object))) throw this.noEntry(keyOf(step));
        if (typeof value === "function" && !member) {
            return this.arrive(spelled, value, next, { method: { name, inBrackets } });
        }
        return this.arrive(spelled, value, next, { member });
    }

    /** The checks in front of every step and assignment. */
    private enter(): IAiVisionDescriptor | undefined {
        const descriptor = this.descriptor;
        const restricted = descriptor?.restricted?.();
        if (restricted) throw new PathError(restricted);
        if (this.method && !descriptor) {
            throw new PathError(`"${this.address}" is a method and was not called, so nothing is under it. ${callAdvice(this.address)}`);
        }
        return descriptor;
    }

    private arrive(
        step: Step,
        reached: unknown,
        next: readonly Step[],
        as: { member?: IAiMember; method?: Walk["method"]; place?: RemotePlace } = {},
    ): number {
        this.path.push(step);
        this.described = undefined;
        this.member = as.member;
        this.method = as.method;
        this.place = as.place;
        if (!(reached instanceof RemoteAnswer)) {
            this.values.push(reached);
            return 1;
        }
        const { followed, missing, value } = reached;
        this.path.push(...next.slice(0, followed));
        this.values.push(...new Array<undefined>(followed), value);
        if (followed > 0) this.member = undefined;
        this.place = { answer: reached, inside: [] };
        if (missing !== undefined) throw this.noEntry(keyOf(next[followed]), missing);
        return 1 + followed;
    }

    /**
     * Everything that a path does to a node happens here: a member or an item is read, a method is
     * called, a property is assigned, also in the middle of a path and in a remote. What a path only
     * looks at does not pass: entries of data, a method that is named and not called, `$help`.
     */
    private async perform(effect: IEffect, ask?: IRemoteAsk): Promise<unknown> {
        const { current: node, descriptor } = this;
        const { action, step, name, args = [], value } = effect;
        if (name === undefined) return readItem(node, descriptor!, keyOf(step), ask); // only a described node has items
        if (action === "write") return assignMember(node, descriptor, name, value);
        const found = readMember(node, descriptor, name, ask);
        if (action === "read") return found;
        if (typeof found === "function") return (found as (...args: unknown[]) => unknown).apply(node, [...args]);
        // It may be a promise. Nobody reads it, and its failure must not stop the process.
        void Promise.resolve(found).catch(() => undefined);
        throw found === undefined ? this.noMethod(name) : notAMethod(name);
    }

    // ── Names ───────────────────────────────────────────────────────────────────────────────────

    /** The declaration of a member. A live child has none, but one that is listed with a call
     *  (`.find("x")`) is a method. Any other name is refused. */
    private async declared(name: string): Promise<IAiMember | undefined> {
        const { descriptor } = this;
        if (!descriptor) return undefined; // the value is open
        const member = descriptor.members.find(candidate => candidate.name === name);
        if (member) return member;
        const { children, complete } = await this.children();
        const method = children.find(child => child.segment.startsWith(`.${name}(`));
        if (method) return { name, kind: "method", summary: method.summary };
        if (!complete || children.some(child => child.segment === `.${name}`)) return undefined;
        const suggestion = suggestMember(descriptor, name);
        throw new PathError(
            `"${name}" is not a member of ${descriptor.kind}.${suggestion ? ` Did you mean ${suggestion}?` : ""}`,
            suggestion ? "none" : "members",
        );
    }

    /**
     * The member name that `[key]` stands for, or `undefined` when it asks for an item: of a node with
     * `index()`, an array or a map, or a live child that is listed under this key.
     */
    private async memberInBrackets(key: DataKey): Promise<string | undefined> {
        const { current, descriptor } = this;
        const name = String(key);
        if (!descriptor) return name;
        if (descriptor.index || (typeof key === "number" && Array.isArray(current))) return undefined;
        const isMember = descriptor.members.some(member => member.name === name);
        if (isObject(current) && isMap(current) && (!isMember || dataEntry(current, key))) return undefined;
        if (isMember) return name;
        const { children, complete } = await this.children();
        return !complete || children.some(child => child.segment === `[${JSON.stringify(key)}]`) ? undefined : name;
    }

    /** The live children. A list that a remote sent only in part is not `complete`: what is not in it may
     *  still exist, and the remote will say. */
    private async children(): Promise<{ readonly children: readonly IAiChild[]; readonly complete: boolean }> {
        const known = this.path.length === 0 ? this.listed : undefined;
        const children = known ?? await this.descriptor?.children?.() ?? [];
        return { children, complete: childrenTotal(children) <= children.length };
    }

    // ── Data ────────────────────────────────────────────────────────────────────────────────────

    /** True for an object that the app has opened (`undescribed`). What a remote sent never is. */
    private isOpen(): boolean {
        return this.open && isObject(this.current) && !isRemoteData(this.current);
    }

    /** The entry `[key]` of the current value. What is not in a cut answer is asked for again. */
    private async readData(key: DataKey): Promise<{ readonly value: unknown; readonly place?: RemotePlace } | undefined> {
        const { place, current } = this;
        const entry = dataEntry(current, key);
        // The length of a cut list is there, but it is the length of what arrived.
        if (place && isCutAt(place, current) && (!entry || (key === "length" && Array.isArray(current)))) {
            const { reread, flags } = place.answer;
            if (reread) return { value: await reread([...place.inside, key]) };
            throw new Error(`${JSON.stringify(key)} is not in the part of the answer that arrived: the remote sent ${describeCut(flags)}. A larger "maxLength" returns more; a method on the path then runs again.`);
        }
        return entry && {
            value: await entry.value ?? null,
            ...(place ? { place: { answer: place.answer, inside: [...place.inside, key] } } : {}),
        };
    }

    /**
     * What to request from a remote along with a step: the size limit, and the keys after it. They end
     * where the path stops reading data: at a call, or at a name no remote is asked for.
     */
    private askFor(step: Step, next: readonly Step[]): IRemoteAsk | undefined {
        if (!remoteReader(this.descriptor)) return undefined;
        const into: DataKey[] = [];
        for (const following of next) {
            if (following.type === "call" || !isRemoteName(keyOf(following))) break;
            into.push(keyOf(following));
        }
        return { into, maxLength: this.maxLength, call: step.type === "call" };
    }

    /**
     * Follows keys that came apart from the path (`IAiRemoteRequest.into`). They only read, and only
     * what a read of the current value shows: also of a described node, whose summary they enter. A key
     * that does not exist is no error here, because only the host knows the whole path: `missing` says why.
     */
    async readInto(keys: readonly DataKey[]): Promise<{ readonly followed: number; readonly missing?: string }> {
        for (const [followed, key] of keys.entries()) {
            const shown = this.descriptor ? await shownValue(this.current) : this.current;
            this.values.splice(-1, 1, shown);
            this.described = { descriptor: undefined };
            const entry = await this.readData(key);
            if (!entry) return { followed, missing: noEntryReason(shown, key) };
            this.arrive({ type: "index", key }, entry.value, [], { place: entry.place });
        }
        return { followed: keys.length };
    }

    // ── What is here ────────────────────────────────────────────────────────────────────────────

    /** What a read of this place shows. */
    async read(): Promise<IShapedResult> {
        const { place, maxLength } = this;
        if (this.method && this.member) return this.describeMethod(this.member);
        const remote = remoteReader(this.descriptor);
        if (remote) return shapeRemoteAnswer(await remote.summarize({ into: [], maxLength }), maxLength);
        // The flags of an answer are about its own entries; a part of it is complete, or carries a mark.
        if (place && place.inside.length === 0) return shapeRemoteAnswer(place.answer, maxLength);
        return shapeResult(await shownValue(this.current), maxLength);
    }

    /** `$help` or `$describe` of this place; `undefined` when it has no descriptor and no help of its own. */
    async explain(about: About): Promise<IShapedResult | undefined> {
        const { descriptor, member, maxLength, address } = this;
        if (about === "describe") {
            if (descriptor) return shapeDescription(await buildDescription(address, descriptor), maxLength);
            return this.method && member ? this.describeMethod(member) : undefined;
        }
        // The member's own help comes ahead of the help of the node it holds.
        const ofMember = member && (member.help?.trim() || (this.method && !descriptor))
            ? buildMemberHelp(address, member)
            : undefined;
        const ofNode = descriptor && await buildHelp(address, descriptor);
        const text = [ofMember, ofNode].filter(Boolean).join("\n\n");
        return text ? shapeResult(text, maxLength) : undefined;
    }

    /** What a path to a method shows when nothing calls it. */
    private describeMethod(member: IAiMember): IShapedResult {
        const help = member.help?.trim();
        return shapeResult({
            kind: "method",
            signature: member.signature ?? `${member.name}()`,
            summary: member.summary,
            ...(help ? { help } : {}),
            note: callAdvice(this.address),
        }, this.maxLength);
    }

    // ── Errors ──────────────────────────────────────────────────────────────────────────────────

    private noEntry(key: DataKey, reason?: string): PathError {
        const isItem = typeof key === "number" || this.descriptor;
        const what = `No ${isItem ? "item" : "property"} ${JSON.stringify(key)} in ${this.here}.`;
        const why = reason ?? (this.descriptor || this.isOpen() ? "" : noEntryReason(this.current, key));
        return new PathError(why ? `${what} ${why}` : what);
    }

    private notInData(step: Step): PathError {
        if (step.type !== "call") return this.noEntry(keyOf(step));
        return new PathError(`"${step.name}" was not called: ${this.here} is ${kindOfData(this.current)}, and a path calls only the methods that a node declares.`);
    }

    private noMethod(name: string): PathError {
        if (!this.descriptor) return this.noEntry(name, "Nothing was called.");
        return new PathError(`"${name}" cannot be called: ${this.descriptor.kind} lists it, but has no such method now. Nothing was called.`, "members");
    }
}

function notAMethod(name: string): PathError {
    return new PathError(`"${name}" is a property, not a method — drop the "()".`, "members");
}

/** The step to a member: its name after a dot when it can be written there, else in brackets. */
function memberStep(name: string): Step {
    return IDENTIFIER.test(name) ? { type: "member", name } : { type: "index", key: name };
}

function keyOf(step: Step): DataKey {
    return step.type === "index" ? step.key : step.name;
}

/** True when `value`, at `place`, holds less than the remote's own value. */
function isCutAt(place: RemotePlace, value: unknown): boolean {
    return (place.inside.length === 0 && !!place.answer.flags.truncated) || isCutInside(value);
}

/** What to offer for an unknown name: the app's own suggestion, else the names that are close to it. */
function suggestMember(descriptor: IAiVisionDescriptor, name: string): string | undefined {
    try {
        const suggestion = descriptor.suggest?.(name);
        const text = suggestion && oneLine(suggestion);
        if (text) return text;
    } catch {
        // The close names answer instead.
    }
    return formatSuggestions(findMemberSuggestions(name, descriptor.members)) || undefined;
}
