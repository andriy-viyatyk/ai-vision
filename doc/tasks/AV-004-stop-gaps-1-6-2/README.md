# AV-004: Small fixes for 1.6.2: declared names, safe envelopes, clear arguments

**Status:** Implemented, not released. Release target 1.6.2 (a patch).

## Goal

Make three promises of the README true on every path, without breaking a declared use: an agent reaches only what the app
declared, `resolveCall` always answers with an envelope, and a refused request runs nothing.

## Background

- Three places walk a path: [resolver.ts](../../../src/core/resolver.ts), [expose.ts](../../../src/remote/expose.ts)
  (`resolvePath`) and [help-search.ts](../../../src/core/help-search.ts) (`stepTo`). Each read names its own way.
- Code of the app that ran outside the `try` of the walk (descriptor functions, hints, result shaping) could reject the
  whole call.
- Hosts classify a call by its path before they run it (read, call or assign), and treat a path that ends in brackets as a
  read. The library must not make such a path call or assign.

## Implementation plan

- [x] New `src/core/node-access.ts`, the one owner of "what a name in a path may reach": `isLanguageMember`,
  `assertAppName`, `assertRemoteName`, `readMember`, `readItem`, `memberInBrackets`, `isLiveChildMember`. All three walks
  and the remote proxy use it. It is internal, not exported from the package root.
- [x] `resolver.ts`: `resolveCall` is the guarded boundary around `walkPath`; `nodeHint` never throws, and records a kind in
  the session set only when the hint was built; a result that cannot be shaped is an `error` for a read and a `warning`
  after a call. `value` and conflicting arguments are checked before the walk.
- [x] `argument-validation.ts`: bounded values and choice lists in messages.
- [x] `result-shaper.ts`, `events.ts`: no member names of one application; `EventLog` option `recentPath`.
- [x] `package.json`: `sideEffects` names the raw overlay script.
- [x] `README.md`: the sample adapter, names in paths, errors. `CHANGELOG.md`: 1.6.2.

## Concerns / Open questions

- *Empty `args` next to literals in the path* (`save(5)` with `args: []`): an error, not "the literals win". A host that
  checks the arguments of a call looks at `args` first, so running the literals would run something it did not check.
- *Values without a descriptor* still allow ordinary property access and calls to their own methods. Narrowing that is a
  breaking change and a separate task.
- *Remote names*: the proxy cannot see the remote object, so it refuses `__proto__` and `constructor` by name. A remote item
  whose id is exactly `constructor` cannot be read through the proxy.

## Acceptance criteria

- `node["name"]` and `node.name` give the same answer for an undeclared name; declared names, live children, `index()`,
  arrays, Maps, method calls, assignment, `$help`, `$describe` and `helpSearch` work as in 1.6.1.
- `resolveCall` does not reject when a descriptor function throws, and a result is never lost after a call.
- `npm run build` passes.

## Files changed

| File | Change |
|---|---|
| `src/core/node-access.ts` (new) | The rule for names in paths, and the reads that follow it |
| `src/core/resolver.ts` | Guarded boundary, early checks, brackets as member names |
| `src/remote/expose.ts`, `src/core/help-search.ts`, `src/core/remote-proxy.ts` | Use `node-access.ts` |
| `src/core/hint.ts` | The advice how to call a method comes from `node-access.ts` |
| `src/core/argument-validation.ts`, `src/core/result-shaper.ts`, `src/core/events.ts`, `src/core/errors.ts` | Bounded and neutral texts |
| `package.json`, `README.md`, `CHANGELOG.md` | As described above |

**No changes needed:** `src/dom/*`, `src/core/path-parser.ts`, `src/core/types.ts`, `src/core/remote-types.ts`.
