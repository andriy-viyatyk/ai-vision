/** The longest wait a JavaScript timer can hold, about 24 days. With a longer one it fires at once. */
const LONGEST_TIMER_MS = 2_147_483_647;

/** Where a timeout came from, from most to least specific. */
export type TimeoutLevel = "call" | "declared" | "runtime" | "fallback";

export interface IResolvedTimeout {
    readonly ms: number;
    /** For the timeout error: it should say which setting to change. */
    readonly level: TimeoutLevel;
}

/**
 * The first usable timeout, from most to least specific: this call, the member's declared
 * `timeoutMs`, the host's setting, the built-in fallback. Only positive numbers count: a timer with
 * `0` or `NaN` would end every call at once. One that is too long for a timer (`Infinity`) becomes the
 * longest one.
 */
export function resolveTimeout(
    perCall: number | undefined,
    declared: number | undefined,
    runtime: number | undefined,
    fallback: number,
): IResolvedTimeout {
    const levels: readonly (readonly [TimeoutLevel, number | undefined])[] = [
        ["call", perCall],
        ["declared", declared],
        ["runtime", runtime],
    ];
    for (const [level, ms] of levels) {
        if (typeof ms === "number" && ms > 0) return { ms: Math.min(ms, LONGEST_TIMER_MS), level };
    }
    return { ms: Math.min(fallback, LONGEST_TIMER_MS), level: "fallback" };
}

/** The value of `resolveTimeout` alone. */
export function resolveTimeoutMs(
    perCall: number | undefined,
    declared: number | undefined,
    runtime: number | undefined,
    fallback: number,
): number {
    return resolveTimeout(perCall, declared, runtime, fallback).ms;
}
