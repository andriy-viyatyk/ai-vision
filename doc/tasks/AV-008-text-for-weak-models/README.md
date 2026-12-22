# AV-008: Text for weak models

**Status:** Implemented, not released. Release target 2.0.0.

## Goal

An agent with a small model and a small context gets the text that names its next call, once, and is never told less than the truth.

## Background

- A session remembered member lists by `kind` alone. Two nodes of one kind with different members hid each other, in hints and in `helpSearch`.
- After the list was sent, an unknown name was answered with the summary of the node and a pointer to `$help`: the agent had to ask again for names.
- One failing node ended `helpSearch` for the whole app. Links from children to their parent used up its 300 visits, without a sign.
- Optional arguments refused `null`, an empty list of choices accepted everything, and optional arguments were typed as always given.

## Implementation plan

- [x] [types.ts](../../../src/core/types.ts): `memberListSeenKey` (kind, author, and a hash of names, signatures and marks) and `isMemberListSeen`. The summaries
  do not count: an app may put a state in them, and the list would be sent with every call.
- [x] [hint.ts](../../../src/core/hint.ts): `IHint.seen`, everything a host adds to its set; `buildErrorHint` gives one line of names (or of writable names) when the
  list was sent; the `overview` of a returned node is left out.
- [x] [resolver.ts](../../../src/core/resolver.ts): no hint for a "drop the ()" error once the list was sent, because the message says it all.
- [x] [help-search.ts](../../../src/core/help-search.ts): each node once (object, or kind and `identity()`), a failing node costs only itself, a text that nodes share is
  collected once, and a last entry of the origin `note` says what was left out.
- [x] [path-parser.ts](../../../src/core/path-parser.ts): `$help()`, members such as `$helper`, advice for `pages['id']`.
- [x] [argument-validation.ts](../../../src/core/argument-validation.ts): `null` skips an optional argument, an empty list of choices accepts nothing, types.
- [x] README and CHANGELOG; both documents read as a whole and shortened.

## Size of the texts

Characters, before → after. The large model has 30 members and 200 children.

| Text | README model | Large model |
|---|---|---|
| First hint | 186 → 186 | 3,852 → 3,852 |
| Repeated hint | 36 → 36 | 1,251 → 1,251 |
| Unknown name, list not sent yet | 283 → 283 | 3,945 → 3,945 |
| Unknown name, list sent | 169 → 180 | 217 → 439 |
| A property called with `()`, list sent | 181 → 81 | 231 → 81 |
| Not writable, list sent | 170 → 172 | 216 → 163 |
| `$help` | 203 → 203 | 3,873 → 3,873 |

The line of names has at most 1,000 characters.

## Concerns / Open questions

- *A host that rebuilds its set from `hint.kind`* works as before 2.0: the kind alone counts as "seen" when no list of this kind is recorded. It has to add `hint.seen` to
  see both lists.
- *Names next to "Did you mean"?* No. The suggestion is the shortest correct answer.
- *The note of `helpSearch` is an entry of the list*, so that hosts which pass the list on show it without a change.
- *An app that makes a new object for each access and gives no `identity()`* can still use up the search with links to a parent. The note then says so.

## Acceptance criteria

- Two nodes of one kind with different members both get their list, and each only once per session.
- An unknown name is always answered with valid names or a suggestion.
- `helpSearch` answers when a node fails, and an incomplete answer says that it is incomplete.

## Files changed

| File | Change |
|---|---|
| `src/core/types.ts`, `src/core/hint.ts`, `src/core/resolver.ts`, `src/core/text.ts`, `src/core/shown-content.ts` | Member lists by content, line of names |
| `src/core/help-search.ts` | Complete, or says what is missing |
| `src/core/path-parser.ts`, `src/core/argument-validation.ts` | Spellings and arguments |
| `src/core/remote-intake.ts` | A remote cannot use a kind that looks like an entry of the session set |
