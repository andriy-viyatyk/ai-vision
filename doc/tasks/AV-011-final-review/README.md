# AV-011: Fixes from the final review of 2.0.0

**Status:** Implemented, not released. Release target 2.0.0.

## Goal

What the user approves is what the dialog shows, and nothing with a `caution` is read without a question. Before 2.0.0 fixes the public names, the package root exports only what an app needs.

## Background

An independent review compared 1.6.1 with the state after AV-001 to AV-010. It found four gaps in the approval, all where two steps meet, and eleven small things. The hook is new
in 2.0.0, so no release had the gaps.

## Implementation plan

- [x] [approval.ts](../../../src/core/approval.ts), the text: the action, the name of the member, the author and the caution are written first and never cut. The way to the node, the
  arguments, the value and the summary share the rest of 600 characters. Characters that nobody sees are made visible before the length is measured, and there is one Unicode rule for them.
- [x] A member with a `caution` and a name in brackets: the remote refuses to read it, because only it knows whether the name is an item or the member. The host takes it for the member when the
  shape has it, so its hook is asked ([walk.ts](../../../src/core/walk.ts)). A declared name that is no identifier stays in the host's copy of the shape, hidden, and is refused
  ([remote-intake.ts](../../../src/core/remote-intake.ts)).
- [x] A text that reads as a whole number, and a number in an `identity()`, are positions: no key for "always", and the item is compared after the answer.
- [x] [shape-writer.ts](../../../src/remote/shape-writer.ts) does not read a member with a `caution`. For a host its value is data, also when it is `indexable`.
- [x] An item that cannot be read to compare it: the error says so. It stays an error, because two items with the same failure could not be told apart.
- [x] A cut list has the mark at its end again for a host that sends no `maxLength` ([expose.ts](../../../src/remote/expose.ts)).
- [x] `called` on every cut answer; `args` that is not an array; a warning when `$help` or `$describe` ignores `args` or `value`; the version in the automatic id of a callout.
- [x] [index.ts](../../../src/core/index.ts) names each public value. README and CHANGELOG.

## Concerns / Open questions

- *A caution of 2,000 characters makes a long dialog.* A cut one could hide the part that matters. It comes last, after the action and the author.
- *An item of a remote whose key is the name of a member with a `caution`* cannot be read by that key: the member is asked about and read. In the shape, an array and a node with its own
  `index()` look the same.
- *An older remote and an `indexable` member that is not a `node`:* its shape says nothing about the members of the value, and it reads them in brackets. Only 2.0 on both sides closes this.
- *Numeric ids in a remote* have no "always". Most lists take `"0"` for the first item, and a host cannot see whether this one does.
- *Two requests for a path through an item* stay. To send the rest of the path along, the remote would have to decide where the host has to ask.

## Acceptance criteria

- With random arguments, paths, values and summaries, the text of each question has the action, the name, the author and the caution, and no invisible character.
- Random models, local and remote: nothing runs without a question, and `classifyCall` agrees with the hook.
- 1.6.1 works on either side, as before.

## Files changed

| File | Change |
|---|---|
| `src/core/approval.ts`, `src/core/walk.ts` | The text, names in brackets, positions, the failed comparison |
| `src/core/remote-intake.ts`, `src/core/remote-proxy.ts` | Members with a `caution` |
| `src/remote/shape-writer.ts`, `src/remote/expose.ts`, `src/core/result-shaper.ts` | No probe behind a `caution`; the mark for older hosts |
| `src/core/request.ts`, `src/core/resolver.ts` | `args`, warnings, `called` |
| `src/core/index.ts` | The public names |
| `src/dom/ui-highlight.js` | Automatic ids |
