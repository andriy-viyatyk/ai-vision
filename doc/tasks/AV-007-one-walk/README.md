# AV-007: One walk, only declared members

**Status:** Implemented, not released. Release target 2.0.0 (breaking).

## Goal

A path means the same in the resolver, in a model behind `expose` and in `helpSearch`, and it reaches only what the app declared. What
could not be done is an error, never `null` or `ok`.

## Background

- The resolver, `expose` and `helpSearch` each had their own loop over the segments of a path. They differed on brackets, maps, async
  properties and errors.
- Below a value without a descriptor everything was open: class instances, their methods, assignments.
- A misspelled name, a missing method and a refused assignment in a remote answered `null` or `ok: true`.

## Implementation plan

- [x] [walk.ts](../../../src/core/walk.ts) (new, internal): the class `Walk`. It takes the steps, holds the place it has reached, and says what
  is there (`read`, `explain`). The three users keep only what is theirs: the resolver the envelope, hints and warnings; `expose` the wire
  answers; `helpSearch` the search.
- [x] [shown-content.ts](../../../src/core/shown-content.ts): `dataEntry` is the one rule for the inside of plain data, for steps of a path and for the
  `into` keys of a remote request. `noEntryReason` says what is there instead.
- [x] [node-access.ts](../../../src/core/node-access.ts): reads and assigns one member or item; which names exist is decided in the walk.
- [x] `IAiVisionDescriptor.assign`, used by the remote proxy in place of its setters.
- [x] `IAiVisionDescriptor.undescribed`: `"open"` keeps the behavior of 1.x below a node.
- [x] A path may start with an item of the root.
- [x] README ("What a path reaches", "Values without a descriptor", "Assigning"), CHANGELOG with the upgrade steps.

**The place for the approval hook (AV-001):** `Walk.perform`. Every member or item that a path reads, every method it calls and every property it
assigns passes there, also in the middle of a path and for remote members. It gets the action, the step, the declaration, the arguments and the
value; the walk knows the path so far (`path`) and the path that stays valid (`canonicalPath()`). Reads inside plain data, methods that are only named,
`$help` and `$describe` do not pass.

## Concerns / Open questions

- *Where does the option for undescribed values belong?* On the descriptor. There it holds in all three walks without a parameter for each, it can
  cover one subtree, and an agent's request cannot switch it on.
- *Should `args: []` on a value be an error?* No. Models send it along with reads, so the answer is the value with a warning. It is an error where there
  is nothing to read either.
- *A described node inside plain data of a remote* (an array of nodes) is read through its summary when the keys travel in `into`; locally it is a
  node with its members. The shape does not contain such nodes, so the host cannot know them.
- *Member names that need brackets* do not cross to a host: `createRemoteProxy` drops them, as before.

## Acceptance criteria

- The same path gives the same answer locally, through `expose` with a proxy, and by a request written by hand, for described nodes, plain data, class
  instances, arrays, maps, sets, functions and remote values.
- Nothing below an undescribed value can be called or assigned, unless the app opened it.
- A refused assignment is an error with the reason and the code of the app, also from a remote.
- This version works with 1.6.1 and 1.7 on the other side, in both directions.

## Files changed

| File | Change |
|---|---|
| `src/core/walk.ts` (new) | The walk |
| `src/core/resolver.ts`, `src/remote/expose.ts`, `src/core/help-search.ts` | Use it; their own loops are gone |
| `src/core/node-access.ts`, `src/core/shown-content.ts`, `src/core/member-suggestion.ts` | The rules for names, data and suggestions that the walk uses |
| `src/core/remote-proxy.ts`, `src/core/remote-data.ts`, `src/core/remote-intake.ts`, `src/core/remote-types.ts` | `assign`, calls of live children, `missing` |
| `src/core/types.ts` | `assign`, `undescribed` |
| `src/core/path-parser.ts`, `src/core/hint.ts` | Items of the root |
| `src/core/result-shaper.ts` | The note for a function |

**No changes needed:** `src/dom/*`, `src/core/format-result.ts`, `src/core/events.ts`, `src/core/argument-validation.ts`.
