/**
 * What kind of built-in value an object is, wherever it was made: a value from a frame or another
 * context has its own `Object`, `Date` and `Map`, so `instanceof` does not know it.
 */

/** Data with named entries: an object literal, parsed JSON, or an object without a prototype. */
export function isPlainObject(value: object): boolean {
    const prototype = Object.getPrototypeOf(value) as object | null;
    return prototype === null || isObjectPrototype(prototype);
}

/** `Object.prototype` of any realm, told from a dictionary without a prototype by a member only it has. */
export function isObjectPrototype(object: object): boolean {
    return Object.getPrototypeOf(object) === null && Object.hasOwn(object, "__defineGetter__");
}

export function isMap(value: object): value is Map<unknown, unknown> {
    return tagOf(value) === "[object Map]";
}

export function isSet(value: object): value is Set<unknown> {
    return tagOf(value) === "[object Set]";
}

export function isDate(value: object): value is Date {
    return tagOf(value) === "[object Date]";
}

export function isError(value: object): value is Error {
    return value instanceof Error || tagOf(value) === "[object Error]";
}

/** The size of a typed array, a `DataView`, a `Buffer` or an `ArrayBuffer`; `undefined` for anything else. */
export function binarySize(value: object): number | undefined {
    if (ArrayBuffer.isView(value) || /^\[object (Shared)?ArrayBuffer\]$/.test(tagOf(value))) return (value as ArrayBuffer).byteLength;
    return undefined;
}

export function isPromiseLike(value: unknown): value is PromiseLike<unknown> {
    return typeof (value as { then?: unknown } | null | undefined)?.then === "function";
}

function tagOf(value: object): string {
    return Object.prototype.toString.call(value);
}
