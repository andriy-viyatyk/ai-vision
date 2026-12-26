import { approvalRequest, copyData, isSameRequest, isSensitive, outdated } from "./approval.js";
import type { CallAction, IApprovalRequest, IGuard } from "./approval.js";
import { errCode, errMessage, PathError } from "./errors.js";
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
import { oneLine, sentence } from "./text.js";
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
 *   (`node["my-name"]`), held to the same list, that can only be read. In a model behind `expose` such a member must
 *   not have a `caution`: a host may take the name for an item, and then asks nobody.
 * - A value without a descriptor is data: a path reads the entries that a read of the value shows, and
 *   does nothing else with it (`undescribed: "open"` on a node above lifts this).
 * - Naming a method without calling it does nothing. The walk stops there: `method` is set.
 * - A node of a remote model is asked for exactly what the path names: the keys that follow a member
 *   travel with its request, because the value that comes back is shaped for reading and may be cut.
 * - A guard, when there is one, stands in front of everything that the path does (`approval.ts`).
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

/** One thing that a path does to a node of the app. */
interface IEffect {
    readonly action: CallAction;
    /** The step that is taken; the full path is the path so far with it. */
    readonly step: Step;
    /** The member; absent for an item. */
    readonly name?: string;
    /** Its declaration; absent for a live child that is not a method, and in data that is open. */
    readonly member?: IAiMember;
    readonly args?: readonly unknown[];
    readonly value?: unknown;
}

export interface IWalkOptions {
    /** The size limit of the answer; a remote is asked for no more. */
    readonly maxLength?: number;
    /** `undescribed` as inherited from above the root. */
    readonly open?: boolean;
    /** The live children of the root, when the caller has just read them. */
    readonly listed?: readonly IAiChild[];
    readonly guard?: IGuard;
    /** The walk answers a host, in a model behind `expose`. */
    readonly exposed?: boolean;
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
    /** How many steps are behind the last one that must not be taken twice: a call, or a read with a `caution`. */
    private taken = 0;
    private readonly maxLength: number;
    private open: boolean;
    private readonly listed?: readonly IAiChild[];
    private readonly guard?: IGuard;
    private readonly exposed: boolean;

    constructor(root: unknown, { maxLength = DEFAULT_MAX_LENGTH, open = false, listed, guard, exposed = false }: IWalkOptions = {}) {
        this.values = [root];
        this.maxLength = maxLength;
        this.open = open;
        this.listed = listed;
        this.guard = guard;
        this.exposed = exposed;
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
        return this.anchor()?.path;
    }

    /** `canonicalPath`, and whether a position is in the part that no `identity` gave. */
    private anchor(): { readonly path: string; readonly positional: boolean } | undefined {
        for (let at = this.path.length; at >= 0; at--) {
            const identity = getAiVision(this.values[at])?.identity?.();
            if (identity !== undefined || at === 0) {
                const rest = this.path.slice(at);
                return {
                    path: rest.length ? joinChildPath(identity ?? "", formatPath(rest)) : identity ?? "",
                    positional: rest.some(isPosition) || (identity !== undefined && hasNumber(identity)),
                };
            }
            if (this.path[at - 1].type === "call") return undefined;
        }
        return undefined;
    }

    /** The values on the way here, the current one included. */
    get passed(): readonly unknown[] {
        return this.values;
    }

    /** Another walk that starts at the current value, under the same rules. */
    branch(listed?: readonly IAiChild[]): Walk {
        void this.descriptor; // it decides about `open`
        return new Walk(this.current, { maxLength: this.maxLength, open: this.open, listed, guard: this.guard });
    }

    // ── Moving ──────────────────────────────────────────────────────────────────────────────────

    /** @param more the caller goes on from where they lead, so none of them is the last thing that the path does. */
    async follow(steps: readonly Step[], more = false): Promise<void> {
        for (let at = 0; at < steps.length;) at += await this.take(steps[at], steps.slice(at + 1), more);
    }

    /** Calls the method that the last step named (`method`). */
    async callNamed(args: readonly unknown[]): Promise<void> {
        const { name, inBrackets } = this.method!; // the caller has checked it
        if (inBrackets) {
            // Hosts classify a call by its path, and a path that ends in brackets is a read.
            const advice = IDENTIFIER.test(name) ? ` Call it as "${this.address}".` : "";
            throw new PathError(`Nothing was called: a name in brackets is only read.${advice}`, "not-callable");
        }
        this.values.pop();
        this.path.pop();
        this.method = this.member = this.described = undefined;
        await this.take({ type: "call", name, args: [...args] }, []);
    }

    async assign(name: string, value: unknown): Promise<void> {
        const descriptor = this.enter();
        if (!descriptor && !this.isOpen()) {
            throw new PathError(`"${name}" cannot be assigned: ${this.here} is ${kindOfData(this.current)}, not a node of the model.`, "not-writable");
        }
        const member = await this.declared(name);
        if (descriptor && !member?.writable) {
            throw new PathError(`"${name}" is not writable on ${descriptor.kind}.`, "not-writable", "members");
        }
        await this.perform({ action: "write", step: { type: "member", name }, name, member, value }, true);
    }

    /** Takes one step, and as many of `next` as a remote has followed. Returns how many in all. */
    private async take(step: Step, next: readonly Step[], more = false): Promise<number> {
        const descriptor = this.enter();
        if (!descriptor && step.type !== "call") {
            const entry = await this.readData(keyOf(step));
            if (entry) return this.arrive(step, entry.value, next, { place: entry.place });
        }
        if (!descriptor && !this.isOpen()) throw this.notInData(step);

        const name = step.type === "index" ? await this.memberInBrackets(step.key) : step.name;
        const ask = this.askFor(step, next);
        const last = !more && (next.length === 0 || (next.length === ask?.into.length && !this.mayBeRemoteNode(step, name)));
        if (name === undefined) {
            const item = await this.perform({ action: "read", step }, last, ask);
            if (item === undefined) throw this.noEntry(keyOf(step));
            return this.arrive(step, item, next);
        }

        const member = await this.declared(name);
        if (step.type === "call") {
            if (member?.kind === "property" && !this.open) throw notAMethod(name);
            const result = await this.perform({ action: "call", step, name, member, args: step.args }, last, ask);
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
        if (inBrackets && isSensitive("read", member) && (this.exposed || (remoteReader(descriptor) && !IDENTIFIER.test(name)))) {
            throw notInBrackets(name);
        }
        const value = await this.perform({ action: "read", step: spelled, name, member }, last, ask);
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
        if (restricted) throw new PathError(restricted, "restricted");
        if (this.method && !descriptor) {
            throw new PathError(`"${this.address}" is a method and was not called, so nothing is under it. ${callAdvice(this.address)}`, "unknown-member");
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
        const answer = reached instanceof RemoteAnswer ? reached : undefined;
        const followed = answer?.followed ?? 0;
        this.path.push(...next.slice(0, followed));
        this.values.push(...new Array<undefined>(followed), answer ? answer.value : reached);
        if (step.type === "call" || (!as.method && isSensitive("read", as.member))) this.taken = this.path.length;
        if (!answer) return 1;
        const { missing } = answer;
        if (followed > 0) this.member = undefined;
        this.place = this.descriptor ? undefined : { answer, inside: [] };
        if (missing !== undefined) throw this.noEntry(keyOf(next[followed]), missing);
        return 1 + followed;
    }

    /**
     * Everything that a path does to a node happens here: a member or an item is read, a method is
     * called, a property is assigned, also in the middle of a path and in a remote. What a path only
     * looks at does not pass: entries of data, a method that is named and not called, `$help`.
     * @param last what follows on the path, if anything, is only read from the value.
     */
    private async perform(planned: IEffect, last: boolean, ask?: IRemoteAsk): Promise<unknown> {
        const effect = this.guard ? await this.guarded(this.guard, planned, last, ask) : planned;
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

    // ── In front of an effect ───────────────────────────────────────────────────────────────────

    /**
     * Returns the effect when the guard lets it pass. After an answer that was waited for, that is what the question
     * was about: the arguments and the value are copies from before it, and the place is checked again.
     */
    private async guarded(guard: IGuard, effect: IEffect, last: boolean, ask?: IRemoteAsk): Promise<IEffect> {
        const { action, name, member } = effect;
        // Nobody is asked about a method that is not there.
        if (action === "call" && member?.kind === "method" && !this.open
            && typeof readMember(this.current, this.descriptor, name!, ask) !== "function") throw this.noMethod(name!);
        const sensitive = isSensitive(action, member);
        if (!guard.meet({ sensitive, last, describe: () => this.describe(effect) })) return effect;

        const kept: IEffect = {
            ...effect,
            ...(effect.args ? { args: copyData(effect.args) as unknown[] } : {}),
            value: copyData(effect.value),
        };
        const request = this.describe(kept);
        const items = await this.readRemotePositions();
        try {
            await guard.decide?.(request);
            await this.checkAgain(kept, request, items);
        } catch (error) {
            // What ran before it cannot be taken back, and a repeated request would run it again.
            if (!(error instanceof PathError) || this.taken === 0) throw error;
            const ran = formatPath(this.path.slice(0, this.taken));
            throw new PathError(`${sentence(error.message)} The path up to "${ran}" has run already.`, error.reason, error.hint);
        }
        return kept;
    }

    private describe({ action, step, name, member, args, value }: IEffect): IApprovalRequest {
        const { descriptor } = this;
        const target = name === undefined ? step : memberStep(name);
        const spelled = formatPath([target]);
        const anchor = this.anchor();
        const origin = descriptor?.origin ?? (remoteReader(descriptor) ? "remote" : undefined);
        return approvalRequest({
            action,
            path: formatPath([...this.path, target]),
            target: spelled,
            ...(anchor ? { canonicalPath: joinChildPath(anchor.path, spelled) } : {}),
            positional: !anchor || anchor.positional || (name === undefined && isPosition(step)),
            ...(descriptor ? { kind: descriptor.kind } : {}),
            ...(member ? { member } : {}),
            ...(origin ? { origin } : {}),
            ...(args ? { args } : {}),
            value,
        });
    }

    /**
     * Throws unless the approved effect is still the one that was described. While a user thinks, a node may be
     * closed, restricted or replaced, a member may change, and the items of a list may move.
     */
    private async checkAgain(effect: IEffect, request: IApprovalRequest, items: string): Promise<void> {
        await this.walkAgain(request);
        const now = await this.readRemotePositions().catch(() => undefined);
        if (now !== items) {
            throw outdated(request, "an item on its path changed, moved or went away",
                "Read the list again. Name the item by its key if the list takes one, as in list[\"id\"]; a new request is a new question.");
        }
        this.described = undefined;
        const member = effect.name === undefined ? undefined : await this.declared(effect.name);
        // Nothing waits from here on.
        this.described = undefined;
        for (const value of this.values) {
            const restricted = getAiVision(value)?.restricted?.();
            if (restricted) throw new PathError(restricted, "restricted");
        }
        if (!isSameRequest(request, this.describe({ ...effect, member }))) throw outdated(request, "it changed in the app");
    }

    /**
     * Follows the path once more and compares the nodes with the ones it led to before. The effect stays with those: they
     * are what was approved. Steps that must not be taken twice are left out.
     */
    private async walkAgain(request: IApprovalRequest): Promise<void> {
        const again = new Walk(this.values[this.taken], { open: true });
        let steps: Step[] = [];
        for (const [offset, step] of this.path.slice(this.taken).entries()) {
            const at = this.taken + offset + 1;
            const here = `"${formatPath(this.path.slice(0, at))}"`;
            const held = this.values[at];
            steps.push(step);
            // Only the remote was at this value, on the way to one that it sent.
            if (held === undefined && at < this.path.length) continue;
            const together = steps;
            steps = [];
            const parent = again.branch();
            try {
                await again.follow(together);
            } catch (error) {
                if (error instanceof PathError) throw error.reason === "restricted" ? error : outdated(request, `${here} went away`);
                // A remote says in its own words that an item is gone.
                throw remoteReader(parent.descriptor) ? outdated(request, `${here} could not be read any more (${errMessage(error)})`) : error;
            }
            // Of data in between, only the nodes in it matter.
            if (!getAiVision(held) && !getAiVision(again.current) && at < this.path.length) continue;
            let same = isSameNode(held, again.current);
            if (same === undefined) {
                // Many apps make a new object for each access. Then two in a row differ as well, and no more can be told.
                await parent.follow(together);
                same = parent.current !== again.current;
            }
            if (!same) throw outdated(request, `${here} became another object`);
        }
    }

    /**
     * What a read shows of each remote node on the path that is reached by the number of an item, as text. This side
     * holds no object for it: the remote looks the number up when the request arrives. An item that cannot be read cannot be
     * recognized after the answer, so nobody is asked about it.
     */
    private async readRemotePositions(): Promise<string> {
        const shown: string[] = [];
        let positional = false;
        for (const [at, step] of this.path.entries()) {
            positional ||= isPosition(step);
            const remote = positional ? remoteReader(getAiVision(this.values[at + 1])) : undefined;
            if (!remote) continue;
            positional = false;
            try {
                shown.push(JSON.stringify((await remote.summarize({ into: [], maxLength: DEFAULT_MAX_LENGTH })).value) ?? "");
            } catch (error) {
                throw Object.assign(new Error(
                    `It was not done, and nobody was asked to approve it: "${formatPath(this.path.slice(0, at + 1))}" is named by its number, and it `
                    + `could not be read to recognize it after the answer (${errMessage(error)}). Name it by its key if the list takes one, as in list["id"].`,
                ), { code: errCode(error) });
            }
        }
        return shown.join("\n");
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
            "unknown-member",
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
        const member = descriptor.members.find(candidate => candidate.name === name);
        // Every remote node with items has an `index` here. In the remote it may be an array, where this name is the member.
        if (remoteReader(descriptor) && member?.kind === "property" && isSensitive("read", member)) return name;
        if (descriptor.index || (typeof key === "number" && Array.isArray(current))) return undefined;
        if (isObject(current) && isMap(current) && (!member || dataEntry(current, key))) return undefined;
        if (member) return name;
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
        const listed = this.path.length === 0 ? this.listed?.find(child => child.segment === formatPath([step])) : undefined;
        return { into, maxLength: this.maxLength, call: step.type === "call", ...(listed ? { listedKind: listed.kind } : {}) };
    }

    /** Whether a step from this remote node can lead to a node: then what follows on the path may do something. */
    private mayBeRemoteNode(step: Step, name: string | undefined): boolean {
        const remote = remoteReader(this.descriptor);
        if (!remote || step.type === "call") return false; // what a method returns is data here
        if (name === undefined) return remote.findsNodes || !!remote.shape.item;
        const member = remote.shape.members.find(candidate => candidate.name === name);
        if (isSensitive("read", member)) return false;
        return !!member?.node || !!member?.indexable || (remote.findsNodes && member?.kind !== "method");
    }

    /**
     * Follows keys that came apart from the path (`IAiRemoteRequest.into`). They only read, and only
     * what a read of the current value shows: also of a described node, whose summary they enter. A key
     * that does not exist is no error here, because only the host knows the whole path: `missing` says why.
     * @param toNode stop at the first node instead; the caller then goes on from it by its own path.
     */
    async readInto(keys: readonly DataKey[], toNode = false): Promise<{ readonly followed: number; readonly missing?: string }> {
        for (const [followed, key] of keys.entries()) {
            if (toNode && this.descriptor) return { followed };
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

    /**
     * `$help` or `$describe` of this place; `undefined` when it has no descriptor and no help of its own.
     * @param sent the session's seen set, read only: `$help` prints a member list that is in it as names.
     *   The `seen` of the answer is what the caller adds to it.
     */
    async explain(about: About, sent?: ReadonlySet<string>): Promise<IShapedResult & { readonly seen?: readonly string[] } | undefined> {
        const { descriptor, member, maxLength, address } = this;
        if (about === "describe") {
            if (descriptor) return shapeDescription(await buildDescription(address, descriptor), maxLength);
            return this.method && member ? this.describeMethod(member) : undefined;
        }
        // The member's own help comes ahead of the help of the node it holds.
        const ofMember = member && (member.help?.trim() || (this.method && !descriptor))
            ? buildMemberHelp(address, member)
            : undefined;
        const ofNode = descriptor && await buildHelp(address, descriptor, sent);
        const text = [ofMember, ofNode?.text].filter(Boolean).join("\n\n");
        if (!text) return undefined;
        const shaped = shapeResult(text, maxLength);
        // The agent did not get the whole list when the text was cut.
        return ofNode?.seen.length && !shaped.truncated ? { ...shaped, seen: ofNode.seen } : shaped;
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
        return new PathError(why ? `${what} ${why}` : what, "no-item");
    }

    private notInData(step: Step): PathError {
        if (step.type !== "call") return this.noEntry(keyOf(step));
        return new PathError(`"${step.name}" was not called: ${this.here} is ${kindOfData(this.current)}, and a path calls only the methods that a node declares.`, "not-callable");
    }

    private noMethod(name: string): PathError {
        if (!this.descriptor) return new PathError(this.noEntry(name, "Nothing was called.").message, "not-callable");
        return new PathError(`"${name}" cannot be called: ${this.descriptor.kind} lists it, but has no such method now. Nothing was called.`, "not-callable", "members");
    }
}

function notAMethod(name: string): PathError {
    return new PathError(`"${name}" is a property, not a method — drop the "()".`, "not-callable", "members");
}

function notInBrackets(name: string): PathError {
    const advice = IDENTIFIER.test(name)
        ? `Write its name after a dot and not in brackets: ".${name}".`
        : "Its name cannot be written after a dot, so it cannot be read from here.";
    return new PathError(`Nothing was read: ${JSON.stringify(name)} is a member with a caution. ${advice}`, "unknown-member", "none");
}

/** The step to a member: its name after a dot when it can be written there, else in brackets. */
function memberStep(name: string): Step {
    return IDENTIFIER.test(name) ? { type: "member", name } : { type: "index", key: name };
}

/** An item named by its place in a list, where another one may be tomorrow. A text that reads as a whole number counts too:
 *  `index: key => items[key]` takes both. */
function isPosition(step: Step): boolean {
    return step.type === "index" && Number.isInteger(Number(step.key));
}

/** Whether an `identity()` names an item by a number. A text in it is the app's own word that the key stays with the item. */
function hasNumber(identity: string): boolean {
    return /\[\s*-?\d/.test(identity);
}

/** Whether two values of one place are the same node; `undefined` when nothing about them says so. */
function isSameNode(held: unknown, now: unknown): boolean | undefined {
    if (held === now) return true;
    const before = getAiVision(held);
    const after = getAiVision(now);
    if (before?.kind !== after?.kind || typeof held !== typeof now) return false;
    const [shape, newShape] = [remoteReader(before)?.shape, remoteReader(after)?.shape];
    if (shape || newShape) return shape === newShape || JSON.stringify(shape) === JSON.stringify(newShape);
    const [identity, newIdentity] = [before?.identity?.(), after?.identity?.()];
    if (identity !== newIdentity) return false;
    return identity === undefined || hasNumber(identity) ? undefined : true;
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
