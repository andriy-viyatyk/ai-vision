import { PathError } from "./errors.js";
import { remoteReader } from "./remote-data.js";
import type { IRemoteAsk } from "./remote-data.js";
import { dataEntry } from "./shown-content.js";
import { getAiVision } from "./types.js";
import type { IAiVisionDescriptor } from "./types.js";
import { isMap, isObjectPrototype, isPromiseLike } from "./value-kind.js";

/**
 * How a name reaches a value of the app: the names no path may use, and reading, calling and
 * assigning one member or item of a node. Which members a node has is decided before, in `walk.ts`.
 */

/** A member name a path can write after a dot. */
export const IDENTIFIER = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** How to call the method at a path. A name that needs brackets can be read, but not called. */
export function callAdvice(memberPath: string): string {
    return memberPath.endsWith("]")
        ? "Its name cannot be written after a dot, so a path cannot call it."
        : `Call it as "${memberPath}()" (or pass "args").`;
}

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

function languageNameError(name: string): PathError {
    return new PathError(`"${name}" belongs to the JavaScript language, not to the app; a path cannot use it.`, "unknown-member");
}

function holderOf(target: object, name: string): object | undefined {
    for (let object: object | null = target; object; object = Object.getPrototypeOf(object) as object | null) {
        if (Object.hasOwn(object, name)) return object;
    }
    return undefined;
}

/**
 * `Object.prototype` or `Function.prototype`, of any realm: a value from a frame has its own pair.
 * `Function.prototype` is the one function directly below `Object.prototype`.
 */
function isLanguagePrototype(object: object): boolean {
    const parent = Object.getPrototypeOf(object) as object | null;
    if (parent === null) return isObjectPrototype(object);
    return typeof object === "function" && Object.getPrototypeOf(parent) === null;
}

export function isObject(value: unknown): value is object {
    return (typeof value === "object" && value !== null) || typeof value === "function";
}

// ── One member or item ──────────────────────────────────────────────────────────────────────────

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
 * promise, which is passed on.
 * @param ask as in `readMember`.
 */
export function readItem(
    target: unknown,
    descriptor: IAiVisionDescriptor,
    key: string | number,
    ask?: IRemoteAsk,
): unknown {
    const remote = ask && remoteReader(descriptor);
    if (remote) return remote.index(key, ask);
    if (descriptor.index) return indexedItem(descriptor.index(key), key);
    if (isCollection(target)) return dataEntry(target, key)?.value;
    return readProperty(target, String(key));
}

/** An object that has items without an `index()`: they are its own. */
export function isCollection(target: unknown): target is unknown[] | Map<unknown, unknown> {
    return Array.isArray(target) || (isObject(target) && isMap(target));
}

/**
 * Assigns a member: through `assign()` when the descriptor has it, else to the object. Finished when
 * the promise is; it is rejected when the app refused.
 */
export async function assignMember(
    target: unknown,
    descriptor: IAiVisionDescriptor | undefined,
    name: string,
    value: unknown,
): Promise<void> {
    assertAppName(target, name);
    // The remote does the same on its side, where the current value is.
    const assigned = remoteReader(descriptor) ? value : await asHeld(value, () => readMember(target, descriptor, name));
    if (descriptor?.assign) {
        await descriptor.assign(name, assigned);
        return;
    }
    if (!isObject(target)) throw new Error("only an object has properties to assign.");
    if (!(name in target) && descriptor?.provide?.(name)) {
        throw new Error("the app provides its value and has no way to assign it.");
    }
    (target as Record<string, unknown>)[name] = assigned;
}

/**
 * MCP clients parse `value` as JSON, so an agent that means to write *text* that happens to be JSON
 * cannot get a string through: whatever it sends arrives already parsed into an object. Telling it to
 * "stringify first" is advice it cannot follow, because the client parses the result again. So when
 * the member holds a string and an object or array arrives, it is written as text.
 */
async function asHeld(value: unknown, readCurrent: () => unknown): Promise<unknown> {
    if (typeof value !== "object" || value === null) return value;
    return typeof await readCurrent() === "string" ? JSON.stringify(value, null, 2) : value;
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
