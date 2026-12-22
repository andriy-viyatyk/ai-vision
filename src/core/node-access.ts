import { childrenTotal, remoteReader } from "./remote-data.js";
import type { IRemoteAsk } from "./remote-data.js";
import { getAiVision } from "./types.js";
import type { IAiChild, IAiVisionDescriptor } from "./types.js";
import type { PathSegment } from "./path-parser.js";

/**
 * How one path segment reaches a value of the app: which names a path may use, and what a name in
 * brackets means. The resolver, `expose` and `helpSearch` each walk a path with their own error
 * texts, but they all touch an object through this module, so a name that is refused in one walk is
 * refused in every one.
 */

/** A member name a path can write after a dot. */
export const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

// ── Names of the language ───────────────────────────────────────────────────────────────────────

/**
 * True when `name` on `target` is part of the JavaScript object system and not of the app: a
 * prototype, a constructor, or a member every object or function inherits. An app's own member
 * with such a name is not affected, whether it is data (`{ constructor: "Ferrari" }`), an override
 * (`toString` on a class) or a method called `apply`.
 */
export function isLanguageMember(target: object, name: string): boolean {
    if (name === "__proto__" || isLanguagePrototype(target)) return true;
    const holder = holderOf(target, name);
    if (!holder) return false;
    if (name === "constructor") return typeof Object.getOwnPropertyDescriptor(holder, name)?.value === "function";
    if (name === "prototype") return typeof holder === "function";
    return isLanguagePrototype(holder);
}

/**
 * The same rule where the object is out of reach, in a remote: only the name can be judged. These
 * two lead out of the app's data on any object; `prototype` does so only on a function, and is a
 * plausible item id.
 */
export function isRemoteName(name: string | number): boolean {
    return name !== "__proto__" && name !== "constructor";
}

export function assertRemoteName(name: string | number): void {
    if (!isRemoteName(name)) throw languageNameError(String(name));
}

/** Throws unless a path may read, write or call `name` on `target`. */
export function assertAppName(target: unknown, name: string): void {
    if (isObject(target) && isLanguageMember(target, name)) throw languageNameError(name);
}

function languageNameError(name: string): Error {
    return new Error(`"${name}" belongs to the JavaScript language, not to the app; a path cannot use it.`);
}

function holderOf(target: object, name: string): object | undefined {
    for (let object: object | null = target; object; object = Object.getPrototypeOf(object) as object | null) {
        if (Object.hasOwn(object, name)) return object;
    }
    return undefined;
}

/**
 * `Object.prototype` or `Function.prototype`, of any realm: a value from a frame has its own pair.
 * `Object.prototype` is told from a dictionary without a prototype by a member only it has;
 * `Function.prototype` is the one function directly below it.
 */
function isLanguagePrototype(object: object): boolean {
    const parent = Object.getPrototypeOf(object) as object | null;
    if (parent === null) return Object.hasOwn(object, "__defineGetter__");
    return typeof object === "function" && Object.getPrototypeOf(parent) === null;
}

function isObject(value: unknown): value is object {
    return (typeof value === "object" && value !== null) || typeof value === "function";
}

// ── Reading one step ────────────────────────────────────────────────────────────────────────────

/**
 * The value of a member: from `provide()` when the descriptor supplies it, else from the object.
 * @param ask on the node of a remote model: what to request. The value, or what a method returns,
 *   is then a promise of a `RemoteAnswer`.
 */
export function readMember(
    target: unknown,
    descriptor: IAiVisionDescriptor | undefined,
    name: string,
    ask?: IRemoteAsk,
): unknown {
    const remote = ask && remoteReader(descriptor);
    const provided = remote ? remote.provide(name, ask) : descriptor?.provide?.(name);
    return provided ? provided.value : readProperty(target, name);
}

/**
 * The item `[key]` of a node, `undefined` when there is none. An `index()` hook may return a
 * promise, which is passed on. Ask `memberInBrackets` first: the key may be a member name.
 * @param ask as in `readMember`.
 */
export function readItem(
    target: unknown,
    descriptor: IAiVisionDescriptor | undefined,
    key: string | number,
    ask?: IRemoteAsk,
): unknown {
    const remote = ask && remoteReader(descriptor);
    if (remote) return remote.index(key, ask);
    if (descriptor?.index) return indexedItem(descriptor.index(key), key);
    if (Array.isArray(target)) return typeof key === "number" ? target[key] : undefined;
    return typeof target === "object" ? readProperty(target, String(key)) : undefined;
}

function readProperty(target: unknown, name: string): unknown {
    if (!isObject(target)) return undefined;
    assertAppName(target, name);
    return (target as Record<string, unknown>)[name];
}

/** An `index()` written as `key => items[key]` also answers the names every object inherits. */
function indexedItem(item: unknown, key: string | number): unknown {
    if (typeof key !== "string" || !Object.hasOwn(Object.prototype, key)) return item;
    const check = (found: unknown): unknown => {
        if (key === "__proto__" || (typeof found === "function" && !getAiVision(found))) throw languageNameError(key);
        return found;
    };
    return isPromiseLike(item) ? item.then(check) : check(item);
}

function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

// ── What a segment names ────────────────────────────────────────────────────────────────────────

/**
 * The member name `[key]` stands for, or `undefined` when the key asks for an item. On a described
 * node that is not indexable, a key is a member name in another spelling (`node["my-name"]`), so it
 * is held to the declared list like a name after a dot. Items the node lists as live children and
 * the elements of an array stay items.
 */
export async function memberInBrackets(
    target: unknown,
    descriptor: IAiVisionDescriptor | undefined,
    key: string | number,
): Promise<string | undefined> {
    if (!descriptor || descriptor.index) return undefined;
    if (typeof key === "number" && Array.isArray(target)) return undefined;
    const name = String(key);
    if (descriptor.members.some(member => member.name === name)) return name;
    const children = await descriptor.children?.() ?? [];
    return isListed(children, segment => segment === `[${JSON.stringify(key)}]`) ? undefined : name;
}

/** `children()` may list `.grouped` or `.editor`: those names are valid even if not in `members`. */
export async function isLiveChildMember(descriptor: IAiVisionDescriptor, name: string): Promise<boolean> {
    const children = await descriptor.children?.() ?? [];
    return isListed(children, segment => segment === `.${name}` || segment.startsWith(`.${name}(`));
}

/** A list that a remote sent only in part proves nothing about the rest; the remote will answer. */
function isListed(children: readonly IAiChild[], matches: (segment: string) => boolean): boolean {
    return children.some(child => matches(child.segment)) || childrenTotal(children) > children.length;
}

/** The segment that writes a member name in a path: after a dot when it can be, else in brackets. */
export function memberSegment(name: string): Extract<PathSegment, { type: "member" | "index" }> {
    return IDENTIFIER.test(name) ? { type: "member", name } : { type: "index", key: name };
}

/** How to call the method at a path. A name that needs brackets can be read, but not called. */
export function callAdvice(memberPath: string): string {
    return memberPath.endsWith("]")
        ? "Its name cannot be written after a dot, so a path cannot call it."
        : `Call it as "${memberPath}()" (or pass "args").`;
}
