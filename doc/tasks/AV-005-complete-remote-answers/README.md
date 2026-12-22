# AV-005: Complete answers from a remote model

**Status:** Implemented, not released. Release target 1.7.0 (a minor version).

## Goal

A value that comes from a remote model is complete, or says what is missing. The host accepts only what it has checked, and one
module owns those checks.

## Background

- The remote shapes a value for reading before it sends it: cut at `maxLength`, lists at 500 items. The proxy
  ([remote-proxy.ts](../../../src/core/remote-proxy.ts)) never passed `maxLength`, dropped the cut flags, and the resolver walked on inside
  the cut copy.
- Hosts decide about a request by its `action` and `path` (read, assign, call), route by `path`, and some remotes are written by
  hand and know only a few actions. So the rest of a path must not change either of the two.
- The approval hook ([AV-001](../AV-001-approval-hook/README.md)) has to see each remote member that is assigned or called, with its full path.
- Two hosts wrote the same checks for shapes, answers and signals on their own.

## Implementation plan

- [x] Wire format: optional `into` on the request (keys to follow inside the value of `path`) and on the answer (how many were
  followed). Only for `ai:get` and `ai:invoke`; a host may put an `ai:elements` answer together from several views.
- [x] `remote-data.ts` (new, internal): the mark "this is data", `RemoteAnswer` with its flags, and the reader the walk uses on a proxy
  node. The public `provide`, `index` and `summarize` of a proxy still give plain values.
- [x] `node-access.ts`: `readMember` and `readItem` take what to ask for. `resolver.ts` collects the keys, carries the flags, and asks a
  remote without `into` again, by full path, only for something that was cut off.
- [x] `result-shaper.ts`: `followShown`, the steps that stay inside what a read shows. `expose.ts` answers `into` with it.
- [x] `remote-intake.ts` (new): `parseRemoteShape`, `parseRemoteResponse`, `parseHostSignal`, `REMOTE_LIMITS`, and the check of children lists that both
  sides use.
- [x] `text.ts` (new): one-line texts, used by hints, search, events and the intake. `origin` on descriptors.
- [x] `events.ts`: a cursor of another log. `expose.ts`: version and signal of a published model.
- [x] `scripts/generate-version.mjs`, run by the build and by `npm version`.
- [x] `README.md`, `CHANGELOG.md`, `CLAUDE.md`.

## Concerns / Open questions

- *Why not the whole path in `path`?* It would change what hosts classify and route, a hand-written remote refuses it, and an older remote would
  answer it by its own rules. With `into`, an older remote gives the same answer as before.
- *A refused assignment* to a declared member is still reported only through `onError`. That needs the `assign` hook, a separate task.
- *The root of a remote model cannot be indexed*: the path grammar has no path that starts with brackets.
- *A restarted event log* cannot be recognized once it has passed the old cursor. A host that keeps cursors longer has to
  store them per log.

## Acceptance criteria

- Reads, items, nested members, method calls, assignment, notifications and `$help` work as before between this version and 1.6.1, in both
  directions.
- With this version on both sides, a path into remote data gives the same answer as on a local model, whatever its size, and every cut value
  has its flags.
- No answer, shape or children list of a remote makes `resolveCall` throw or print lines that look like the host's.
- `npm run build` passes, and `AI_VISION_VERSION` is right after `npm version`.

## Files changed

| File | Change |
|---|---|
| `src/core/remote-data.ts`, `src/core/remote-intake.ts`, `src/core/text.ts` (new) | As described above |
| `src/core/remote-proxy.ts`, `src/core/remote-types.ts`, `src/remote/expose.ts` | `into`, `maxLength`, flags, children, checks, published version |
| `src/core/resolver.ts`, `src/core/node-access.ts`, `src/core/result-shaper.ts` | The walk over remote values |
| `src/core/hint.ts`, `src/core/help-search.ts`, `src/core/events.ts`, `src/core/types.ts`, `src/core/index.ts` | One-line texts, `origin`, `childrenTotal`, cursors, exports |
| `src/core/version.generated.ts`, `scripts/generate-version.mjs` (new), `package.json` | Generated version |

**No changes needed:** `src/dom/*`, `src/core/path-parser.ts`, `src/core/argument-validation.ts`.
