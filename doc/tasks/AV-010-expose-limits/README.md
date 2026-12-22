# AV-010: Limits of `expose`

**Status:** Implemented, not released. Release target 2.0.0.

## Goal

A model behind `expose` can have any size and any items, and a path in it reaches the same nodes as in a local model.

## Background

- The shape was written once, with the first item standing for all. Items of another kind had the wrong members; items of a list that was empty, or with an async
  `index()`, and nodes inside plain data were plain data for the host.
- The cycle check compared objects. A model that wraps its nodes anew at each access has no cycles in that sense, and `expose()` did not end.

## Implementation plan

- [x] [shape-writer.ts](../../../src/remote/shape-writer.ts) (new): writes a shape, the nearest nodes first, with limits on levels and nodes. A node above is recognized by object or by
  `identity()`. `onWarning` names the first node that is left out.
- [x] Wire: `nodes: true` in the shape says that the remote can do it; `nodes: true` in an `ai:get` asks for it; `node` in the answer is the shape of the node that was met, after
  `into` keys. `node: null` says that there is none. The action stays `ai:get`, so hosts that classify by `action` and `path` need no change.
- [x] [remote-proxy.ts](../../../src/core/remote-proxy.ts): builds the node at its own path, and the walk goes on from there with all its checks.
- [x] [walk.ts](../../../src/core/walk.ts): `readInto` can stop at a node. A remote value may turn out to be a node, so a request with a call behind it is not classified as a
  read. The check after an approval follows such steps together.
- [x] [remote-intake.ts](../../../src/core/remote-intake.ts): the shape in an answer has the same checks as the first one.
- [x] `indexable` and `timeoutMs` in `IAiMember`.

## Concerns / Open questions

- *One more request for an item:* the first asks what the item is, the second reads from it. An item that is plain data still takes one. A search asks once for
  each `kind` in the list of children.
- *Why not a new action?* An older remote answers an unknown action like a read, a hand-written one refuses it, and hosts have rules for each action.
- *What a method returns stays data in a remote,* and the value of a property with a `caution` too. Only this call or read leads to it, so the next step would run it again.
- *A host that changes the shape* (labels, cautions) has to do it with `node` in an answer too, or drop `nodes` from the shape. A host that copies known fields only drops it already.
- *Three levels:* when a remote holds a proxy of another remote, a node inside plain data of the inner one is still read through its summary.

## Acceptance criteria

- The same path gives the same answer locally and through a remote for lists of different kinds, lists that were filled later, async `index()`, and nodes in arrays and objects.
- `expose()` returns for a model with endless links, and the shape can be written as JSON.
- 1.6.1 works on either side, as before.

## Files changed

| File | Change |
|---|---|
| `src/remote/shape-writer.ts` (new), `src/remote/expose.ts` | The shape, and nodes in answers |
| `src/core/remote-proxy.ts`, `src/core/remote-data.ts`, `src/core/remote-types.ts`, `src/core/remote-intake.ts` | The host side and the wire |
| `src/core/walk.ts`, `src/core/approval.ts` | Nodes met on the way |
| `src/core/types.ts` | `indexable`, `timeoutMs` |
