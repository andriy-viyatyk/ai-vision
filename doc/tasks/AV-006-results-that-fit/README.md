# AV-006: Results that fit

**Status:** Implemented, not released. Release target 1.7.0 (a minor version).

## Goal

An answer that is too long is still useful: it shows as much as fits, says in plain words what is missing, and names the call that
gets the rest. The library writes that text itself, so no host can lose a flag.

## Background

- [result-shaper.ts](../../../src/core/result-shaper.ts) shaped the whole value first and cut it afterwards, entry by entry until one did not fit. One
  long field gave `{}`, a list of more than 500 items had no flag, and one getter that threw made everything unreadable.
- A nested `summarize()` was copied out as it was, with class internals, maps and cycles.
- `$describe` and `$help` ignored `maxLength`, though a hint sends agents to `$describe`.
- Each host turned the envelope of `resolveCall` into text on its own, and some dropped `truncated`, `warning` or `events`.

## Implementation plan

- [x] `value-kind.ts` (new, internal): plain object, map, set, date, error and binary data, also from a frame or another context.
- [x] `shown-content.ts` (new, internal): what a read shows of an object, as a list of entries. The shaper prints it and `followShown` (moved here)
  takes the steps of a path in it, so the two cannot differ.
- [x] `result-shaper.ts`: a shaper with a budget. A value that fits is whole. Otherwise short entries stay whole and long ones share
  what is left; every entry is read once and guarded on its own; the work depends on `maxLength`, not on the value.
- [x] Every cut sets `truncated`. Lists and objects at the top have flags and no mark; inside, a mark is at the place of the cut.
- [x] `$help`, `$describe` and method descriptions keep to `maxLength`; `membersTotal` and `childrenTotal` for a cut description.
- [x] `format-result.ts` (new): `formatCallResult`. `timeout.ts`: `resolveTimeout` with the level.
- [x] `README.md` (sections "Results and their size" and "The answer as text", the sample adapter), `CHANGELOG.md`.

## Concerns / Open questions

- *How does a program get all of `$describe`?* With `maxLength: Infinity`. There is no new flag, because programs that read it as data already
  pass a very large `maxLength`.
- *A list cap next to `maxLength`?* 500 items as before for the default length, and more for a larger one. So "a larger maxLength" is always
  true advice, and a program that asks for everything gets everything.
- *Depth* is 12 levels instead of 8, and a cut there now sets `truncated`. No limit at all would let a graph of objects that refer to each
  other grow without an end for a program that asks for everything.
- *Marks* are read by hosts of other versions: `N more items` and `depth limit` stay as they were at their start.
- *Remotes of 1.6 and older* still send `{}` for an object with one long field. Only their own update changes that.

## Acceptance criteria

- With any value and any `maxLength` the result is not longer than `maxLength`, and `truncated` is set exactly when something is missing.
- A getter, `summarize()` or proxy that throws inside a value costs only its own entry.
- A large value costs no more time than reading its keys.
- This version and 1.6.1 work together in both directions.
- `formatCallResult` shows each field of an envelope.

## Files changed

| File | Change |
|---|---|
| `src/core/value-kind.ts`, `src/core/shown-content.ts`, `src/core/format-result.ts` (new) | As described above |
| `src/core/result-shaper.ts`, `src/core/timeout.ts` | Rewritten |
| `src/core/resolver.ts`, `src/core/hint.ts` | `maxLength` for help and descriptions, `called`, the advice on the `… +N more` line |
| `src/core/remote-data.ts`, `src/core/node-access.ts`, `src/remote/expose.ts` | Use the shared kind and content functions |
| `src/core/index.ts` | Exports |

**No changes needed:** `src/dom/*`, `src/core/remote-proxy.ts`, `src/core/remote-intake.ts`.
