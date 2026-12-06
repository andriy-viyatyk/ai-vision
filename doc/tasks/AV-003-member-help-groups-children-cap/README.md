# AV-003: Member help, shared member groups and a live-children cap (1.6.0)

**Status:** Implemented in the working tree, not released. Release target 1.6.0.

## Goal

Let hosts make agent-facing text much shorter without hiding anything: long member detail moves
behind `<member>.$help`, members shared by several kinds are printed in full once per session,
and long live-children lists are capped with a "+N more" line.

## Background

The consumer is Persephone's epic EPIC-224 ("Laconic ai-vision descriptors", decisions 3 and 7):

- Member lines should be one short sentence; detail needs a home that is reachable but not printed
  in every member list.
- A browser page facade, a board facade and `window.screen` carry the same ~40 automation members;
  each kind's first hint repeats them (~14,000 chars per host).
- Persephone's `boards` node lists 76 boards on every read (~9,600 chars).

Code involved:

- [src/core/types.ts](../../../src/core/types.ts): `IAiMember`, `IAiVisionDescriptor`, `visibleMembers`.
- [src/core/hint.ts](../../../src/core/hint.ts): `buildHint`, `buildErrorHint`, `buildHelp`,
  `buildDescription`, `formatMembers`, `formatChildren`, `formatRelativeChildren`.
- [src/core/resolver.ts](../../../src/core/resolver.ts): `resolveCall` walk (the `$help` branch, the
  uncalled-method branch), `nodeHint`, `errorNodeHint`, `SeenKinds`.
- [src/core/remote-types.ts](../../../src/core/remote-types.ts), [src/core/remote-proxy.ts](../../../src/core/remote-proxy.ts),
  [src/remote/expose.ts](../../../src/remote/expose.ts): the shape that crosses the remote boundary.
- [src/core/help-search.ts](../../../src/core/help-search.ts): `collectKindHits`.

Cross-process seen set: in Persephone the main process owns `SeenKinds` per MCP session, passes it
to the renderer as an array on each call, and records only `hint.kind` from the result
(`src/main/mcp/tools/call-tools.ts`). Group state therefore has to come back in the hint.

## Implementation plan

- [x] `types.ts`: `IAiMember.help?`, `IAiMember.group?`; `IAiMemberGroup { key, title }`;
  `IAiVisionDescriptor.groups?`, `childrenLimit?`, `childrenMore?`; `DEFAULT_CHILDREN_LIMIT = 20`;
  `MEMBER_GROUP_SEEN_PREFIX = "$group:"` and `memberGroupSeenKey(key)`.
- [x] `hint.ts`:
  - `IHint.groups?`: seen-set keys of the groups printed in full.
  - `renderMembers` (internal): declared order; a group's members printed at the first member's
    position under `  <title>:` with lines indented two more spaces; a group already in the seen set
    prints `  <title>: a, b, c — full lines were listed earlier in this session; details:
    "<path>.$help" or "<path>.<member>.$help".` (relative hints say `"$help" on this object`).
  - `formatMembers(members, groups?)`; `buildHint(..., seen?)` and `buildErrorHint(..., seen?)`
    take the seen set read-only and report `groups`; `buildHelp` prints groups in full.
  - `IChildrenCap`, `childrenCapOf(descriptor)`; `formatChildren(path, children, cap?)` and the
    relative list end with `  … +N more — full list: call "<path>.$describe" (its "children"
    field).` or `  … +N more — <childrenMore>`. No cap argument = old behavior.
  - `buildMemberHelp(memberPath, member)`: member line, `help`, and for a method the call note.
  - `buildDescription` adds `groups` when declared; children stay complete.
- [x] `resolver.ts`: track the last named (not called) declared member; `<method>.$help` returns
  `buildMemberHelp` prose; a bare method keeps the object and gains `help`; `<prop>.$help`
  prepends member help to the node help, or returns it instead of the no-descriptor error.
  `nodeHint`/`errorNodeHint` pass the set (undefined for `hints: "always"`) and add `hint.groups`.
- [x] Remote: `IAiMemberShape` picks `help` and `group`; `IAiNodeShape` gains `groups`,
  `childrenLimit` (`null` = `Infinity`), `childrenMore`; `expose` writes them, `createRemoteProxy`
  reads them with validation (`sanitizeGroups`).
- [x] `help-search.ts`: index each member `help` line as `help-text` at `<member path>.$help`.
- [x] `index.ts`: `AI_VISION_VERSION = "1.6.0"`; `package.json` and `package-lock.json` root version 1.6.0.
- [x] README (descriptor and member tables, new "Member help" and "Hints and the session set"
  sections, search, `$describe`, remote contract), CHANGELOG 1.6.0.

**Persephone follow-up (its own task, after release):** raise the dependency; in
`src/main/mcp/tools/call-tools.ts` record every `hint.groups` entry next to `hint.kind`; the
board shim (`src/board-shim/ai-vision-api.ts`) spreads member and node shapes, so the new fields
pass through without code changes. Whether boards being able to declare `help`/`group`/
`childrenLimit` warrants a `BOARD_BRIDGE_VERSION` bump is Persephone's call (the `window.persephone`
API signatures do not change).

## Concerns / Open questions

- `<method>.$help` changes from the method object to a prose string. `$help` wording is not a
  contract (the README says so), and every other `$help` is prose. Persephone tests or QA files
  that match the old object need updating (EPIC-224 US-2286 covers descriptor-text tests).
- `<prop>.$help` still reads the property value (as before) to find out whether it is a node.
- A property member without `help` keeps the old no-descriptor error on `$help`.
- helpSearch indexes member help in every kind that carries the member (shared group members are
  indexed per kind, as member lines already were).
- The default more-line points at `$describe`, which the README advises hosts not to advertise in
  tool descriptions; hosts with a list or search method should set `childrenMore`.

## Acceptance criteria

- `npm run build` passes.
- First kind with a group prints it in full and `IHint.groups` is `["$group:<key>"]`; a second kind
  with the same group (shared set) prints one compact line; `hints: "always"` prints it in full.
- `$help` prints every group in full under its title.
- `<method>.$help` and `<prop>.$help` show the member's `help`; member lists never show it.
- A node with 30 children lists 20 plus `… +10 more — …`; `childrenLimit`/`childrenMore` override;
  `$describe` lists all 30 and members carry `help` and `group`.
- Through `expose()` + `createRemoteProxy`, groups and member help behave the same.

## Files changed

| File | Change |
|---|---|
| `src/core/types.ts` | `help`, `group` on members; `IAiMemberGroup`; `groups`, `childrenLimit`, `childrenMore` on descriptors; group seen-key helpers; `DEFAULT_CHILDREN_LIMIT` |
| `src/core/hint.ts` | Group rendering, `IHint.groups`, children cap, `buildMemberHelp`, `$describe` groups |
| `src/core/resolver.ts` | Member `$help`, method object `help`, group recording in the seen set |
| `src/core/remote-types.ts` | New optional shape fields |
| `src/core/remote-proxy.ts` | Read new shape fields |
| `src/remote/expose.ts` | Write new shape fields |
| `src/core/help-search.ts` | Index member help |
| `src/core/index.ts` | `AI_VISION_VERSION` 1.6.0 |
| `package.json`, `package-lock.json` | Version 1.6.0 |
| `README.md`, `CHANGELOG.md` | Documentation |

No changes: `path-parser.ts`, `member-suggestion.ts` (uses `visibleMembers`; grouping does not
affect suggestions), `argument-validation.ts`, `result-shaper.ts`, `events.ts`, `src/dom/`.
