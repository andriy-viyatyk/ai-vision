# AV-001: Approval hook — per-path approval for agent calls

**Status:** Part 1, the library, is implemented and not released. Release target 2.0.0. **Part 2, the use in Persephone, is open and not decided.**

## Goal

An app that embeds the library decides about each thing an agent is about to do: allow, deny, or ask its user first. This brings back the
approval that MCP clients offer per tool, at a finer grain: per path. What counts as critical stays the app's decision.

## Background

### Why

With flat MCP tools, a client approves each tool by name and can auto-approve tools annotated
`readOnlyHint`. ai-vision exposes one `call` tool, so the client sees one tool, and that
granularity is lost — the main fair criticism of single-tool designs (the site page
[One tool, not hundreds](https://andriy-viyatyk.github.io/ai-vision/mcp-at-scale/), "The
trade-offs"; lazy-mcp documents the same gap). Today ai-vision only *informs*: a member's `caution`
text is printed in the hint. Enforcement is ad hoc, inside individual Persephone members (board
trust dialog, tool registration consent).

The resolver sees more than any MCP client can: the full path, the node's kind, the member, whether
it is a read, a write or a call, the arguments, and the member's `caution`. So the decision can be
much better than "allow tool `call`?".

### Where it is in the library

- [walk.ts](../../../src/core/walk.ts), `Walk.perform`: every read of a member or an item, every call and every assignment passes there, also in the
  middle of a path and in a remote. With a guard, `guarded` runs first: it asks, then checks the place again. Without one nothing is added.
- [approval.ts](../../../src/core/approval.ts): the question, the answer, the texts, and the guards. [request.ts](../../../src/core/request.ts): what a request asks for and
  doing it, shared by `resolveCall` and [`classifyCall`](../../../src/core/classify-call.ts), so the forecast and the question come from the same code.
- [errors.ts](../../../src/core/errors.ts): `PathError` with its `reason`.

### Where it fits in Persephone (the main consumer, `C:\projects\persephone`)

- Persephone `src/renderer/scripting/ai-vision/call.ts` —
  `aiCall` is the MCP `call` entry; `resolveAiCall` builds the `AiRoot` and calls `resolveCall`.
- Persephone `src/renderer/scripting/api-wrapper/AppWrapper.ts`
  (line ~126) — **scripts** also resolve paths through `resolveCall` (`app.call`). A user's own
  script must not be gated like an agent, so the hook is passed per call site, not set globally.
- Persephone `src/main/mcp/tools/call-tools.ts` (line ~221) — the
  main-process root (`main.*`) resolves separately; it needs the same hook.
- Persephone `src/renderer/scripting/ai-vision/attention.ts`
  — `resolveWithAttention` already returns `{ pending: true, attention }` when a call opens a dialog
  and the user has not answered yet. An approval dialog is exactly that case, so a slow approval
  needs no new mechanism on the Persephone side.

## Implementation plan

### Part 1 — the library

- [x] `resolveCall(root, request, seenKinds, { approve, approveReads })`: asked for each call, each assignment and each read of a member with a `caution`.
- [x] Fails closed: only `true` allows. An error, no answer or anything else denies.
- [x] After the answer: copies of the arguments, the same node, the same declaration, nothing restricted, else `reason: "changed"`.
- [x] `reason` on every error of the library, and `called` when something on the path ran before the denied action.
- [x] `classifyCall(root, request)`: what a request would do, without running it.
- [x] `helpSearch` does nothing that the hook would be asked about.
- [x] README "Approval" with an example that runs, CHANGELOG.

### Part 2 — Persephone integration (after the library release)

This part is done in the Persephone repository; create a Persephone task for it (its own task
workflow, `doc/active-work.md` there) when Part 1 is released.

7. `npm install ai-vision@^x.y.z --prefer-online`.
8. Pass `approve` only on the **agent** paths: `aiCall` (renderer MCP `call`) and the main-process
   `call-tools.ts` root. Not on `AppWrapper` (`app.call` from user scripts).
9. Persephone's policy (a new module, e.g. `src/renderer/scripting/ai-vision/approval.ts`):
   - allow reads and the agent's own output channel (`pages.logView.*`) silently;
   - ask for members whose `caution` marks real risk — `fs` writes, `proc`, `shell`,
     `script.execute`, `main.script.execute`, destructive page actions — via a Persephone dialog
     with **Allow once / Allow for this session / Deny**;
   - "Allow for this session" remembers the canonical branch (e.g. `fs.write*`) per MCP session;
   - members that already show their own consent dialog (board trust, tool registration) are not
     asked twice;
   - a setting to turn approvals off (trusted local setups) and maybe a per-branch "always allow"
     list editable in Settings.
   While the dialog is open the call returns `pending` + `attention` through the existing
   `resolveWithAttention`, so long approvals don't hit the MCP timeout.
10. Docs: `/document` (scripting/MCP architecture docs) and `/userdoc` (the MCP guide: what gets
    asked and how to change it).

## Decisions

- **Which reads?** Those with a `caution`, and all with `approveReads: true`. A `node: true` member is not asked about: its declaration says that reading it is
  safe, and its `caution` is about its members. Otherwise every path below such a node would ask twice.
- **The answer is `true`, `false` or a text**, as in `revalidate` and `restricted()`, where a text is a refusal. A hook can be as short as
  `request => confirm(request.text)`.
- **"Always allow" is a `key` made by the library**, not a pattern. Which path is stable is easy to get wrong: `rows[0]` is another row tomorrow. The key exists only where the
  place can be recognized again.
- **No policy builder.** Rules with patterns would be a second language next to paths. A `Set` of keys and an `if` are enough; the README shows them.
- **No `effect` field on `IAiMember`.** The hook gets the member object as the app declared it, with any field of its own (`readOnly`, `risk`). Nobody has asked for a
  common vocabulary yet, and a remote could not be trusted to fill it in. It can be added later.
- **`restricted()` and the hook are different things.** `restricted` closes a node for everyone; the hook decides about one action of one caller.
- **Remote models.** The host asks about their members like about its own, and marks them with `origin`; their texts are quoted in `text`. Whether a trusted
  board needs no question is a policy of the app, which has `origin` and the path.
- **What was approved is what runs, also if it means an error.** When a path leads to another node after the answer, nothing is done. Running it on the old node
  would often be right, but not for a node that stands for a place, and the library cannot tell them apart.
- **An item of a remote that is named by number** is compared by what a read of it shows: the shape has no identity for items. A list whose
  items show changing values (a progress, a clock) can then only be approved by key.
- **`helpSearch` never calls**, also without a hook. An app that passes a hook and offers `helpSearch` as the README shows would otherwise run listed methods without a question.
- **Not a sandbox.** Approval guards this tool. A method that runs a script can do whatever the script can.

## Limits

- A node that the app makes anew for each access and that has no `identity()` cannot be told from another one of the same kind.
- A member such as `selected` of a remote is looked up by the remote when the request arrives.
- The `reason` of an error that a remote found (a missing item there) does not cross the wire.
- `classifyCall` does not ask a remote whether an item exists.

## Acceptance criteria

- Existing callers get the same answers as before, plus `reason` on errors.
- Calls, assignments and `caution` reads reach the hook with the documented request; `$help`, `$describe`, hints, search and plain reads do not.
- A denied action does not run, locally and in a remote, and its answer has `reason: "denied"`.
- While an answer is awaited, a change of the node, the order of items, the arguments, `restricted()` or the remote's shape cannot make something else run.
- `classifyCall` agrees with the first question of the hook, and says what it cannot see.

## Files changed

| File | Change |
|---|---|
| `src/core/approval.ts` (new) | Types, texts and guards |
| `src/core/classify-call.ts`, `src/core/request.ts` (new) | The forecast; the part of a request that it shares with the resolver |
| `src/core/walk.ts` | The guard in front of each effect, the check after the answer |
| `src/core/resolver.ts`, `src/core/errors.ts`, `src/core/node-access.ts` | The option, `reason`, `called` |
| `src/core/help-search.ts` | Only reads |
| `src/core/remote-proxy.ts`, `src/core/remote-data.ts` | A proxy node knows its shape |
| `README.md`, `CHANGELOG.md` | "Approval", `reason` |
