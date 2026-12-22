# Changelog

## 1.6.2

Fixes only; every declared member keeps working under the paths that worked before.

- **Only what the app declared.** A name in brackets on a described node without `index()` (`node["title"]`) is held to
  the member list like `node.title`. A declared name that cannot be written after a dot is read this way. Brackets only
  read: `args` on a bracketed method answers with the path to call instead.
- **Names of the JavaScript object system are refused** in every place that reads, writes or calls by a name from a path:
  the resolver, `expose`, the remote proxy and `helpSearch`. Your own data and members with such a name (a `constructor`
  field in a record, a `toString` or `apply` method of a class) are not affected. `helpSearch` also follows a child
  segment sent by a remote only through declared members.
- **`resolveCall` always answers with an envelope.** A descriptor whose `restricted()`, `children()`, `help()`,
  `summarize()` or `identity()` throws used to reject the promise, also after the called method had run. Now a
  value that cannot be read is an `error`, and a failure after a call is a `warning` next to the result.
- `value` with a path that ends in a call or an index is refused before anything on the path runs.
- Arguments in the path next to a different `args` (`save(5)` with `args: []`) are an error, and nothing is called. The
  literals used to be replaced silently.
- The text for an object without a descriptor no longer names a member that only one application has.
- `EventLog` option `recentPath`: the call that the formatted text names for reading retained events. Default
  `events.recent()`, as before.
- Argument errors and warnings show at most 120 characters of a value, then its length; a long list of valid values is cut
  with a count.
- `import "ai-vision/ui-highlight.js"` is no longer removed by bundlers.
- README: the sample `call` adapter returns the whole envelope, image results as images, and keeps one session set per
  session.

## 1.6.1 — 2026-12-06

- The `elements` and `highlight` members that `createElements()` adds are shorter: one sentence each, with the
  detail in member `help`. `highlight` no longer carries a caution (it only draws an overlay and returns at once).

## 1.6.0

- `IAiMember.help`: long-form text for one member, never printed in member lists. It is returned by
  `<path>.<member>.$help`, carried in `$describe` members, and indexed by `helpSearch` as help text
  at the member's `$help` path. `<method>.$help` now returns prose (member line, help, how to call
  it) instead of the method object; naming a method alone still returns the object, with `help`
  added. `<property>.$help` puts the member's help ahead of the value's node help, and for a plain
  value returns it instead of the "no AiVision descriptor" error.
- Shared member groups: `IAiMember.group` and `IAiVisionDescriptor.groups` (`{ key, title }`).
  Member lists print a group's members together under its title. A hint prints a group in full once
  per session and records `$group:<key>` (`memberGroupSeenKey`) in the session set; later kinds with
  the same group print one line with the member names. `hints: "always"` and `$help` print groups in
  full. `IHint.groups` lists the seen-set keys a hint printed in full: hosts that rebuild the set
  across processes must record them next to `hint.kind`.
- Live children cap: hints and `$help` list at most `childrenLimit` children (default 20,
  `DEFAULT_CHILDREN_LIMIT`; `Infinity` lists all) followed by `… +N more — <advice>`; the advice
  defaults to the node's `$describe` path and can be replaced with `childrenMore`. `$describe` is
  never capped.
- Remote: `IAiMemberShape` carries `help` and `group`; `IAiNodeShape` carries `groups`,
  `childrenLimit` (`null` = list all) and `childrenMore`. All optional: older remotes and hosts
  keep working.
- Added exports `IAiMemberGroup`, `DEFAULT_CHILDREN_LIMIT`, `MEMBER_GROUP_SEEN_PREFIX`,
  `memberGroupSeenKey`, `IChildrenCap`, `childrenCapOf`, `buildMemberHelp`; optional parameters on
  `formatMembers` (groups), `formatChildren` (cap), `buildHint` and `buildErrorHint` (seen set).
- `AI_VISION_VERSION` reports `1.6.0` (it had stayed at `1.5.0` in 1.5.1).

## 1.5.1

- Result shaping marks an object `{ kind: "circular" }` only when it contains itself (it is one of
  its own ancestors). An object reached twice through different branches, such as one constant
  array shared by several list items, was marked circular from its second appearance on; it is
  now shaped each time.

## 1.5.0

- `IAiMember.hidden`: the member resolves normally but is left out of discovery: hints, `$help`,
  `$describe`, `helpSearch` and "Did you mean" suggestions. For aliases of listed members and
  host-internal members. It crosses `remote` (`IAiMemberShape.hidden`).
- `IAiVisionDescriptor.suggest(name)`: a host-specific suggestion for an unknown member, used
  instead of the fuzzy name match (`<error> Did you mean <text>?`); `undefined` keeps the fuzzy
  match. Local descriptors only.
- Added `visibleMembers(members)`, the member list discovery shows.

## 1.4.0

- A failed call keeps the thrown error's own string `code` as `ICallResult.code` (thrown
  members, rejected promises, index hops and failed assignments). Errors without a string code,
  and the resolver's own path errors, are unchanged: no `code` key.
- The remote error response `{ ok: false, error, code? }` carries the code too, and
  `createRemoteProxy` rethrows it with that `code`, so a code thrown inside an `expose()`d model
  reaches the host's envelope.
- Added `errCode(error)`, exported next to `errMessage(error)`.
- `AI_VISION_VERSION` reports the package version again (it had stayed at `1.2.0`).

## 1.3.0

- `helpSearch` tokenizes punctuation and camelCase while retaining complete identifiers, supports
  exact and prefix word matching, and ignores common English stop words when substantive terms
  remain.
- Search results rank by token coverage, exact-word matches, and hit origin; concrete instance
  paths break ties within those tiers.

## 1.2.1

- `shapeResult` no longer truncates a top-level image record (`{ type: "image", data, mimeType }`):
  its `data` is returned whole regardless of `maxLength`, so a screenshot reaches the client as a
  valid image. Other fields are still shaped; images nested in arrays or objects stay bounded.

## 1.2.0

- Added the `$describe` terminal path segment: the structured sibling of `$help`, returning a
  node's descriptor as data (`IAiDescription`) for programmatic consumers instead of prose.
  Answered ahead of the `restricted()` gate, exactly like `$help`, and carrying the `restricted`
  text in its payload.
- `$describe` is answered by remote hosts (`expose`) as well as local roots, so a remote model is
  browsable by the same code.
- Remote models may no longer declare a member named `$describe` (it was already true of `$help`).

## 1.1.0

- Added the bounded event log and `ICallResult.events` block type.
- Added lazy remote-shape revalidation for `createRemoteProxy`.
- Added remote versioning, host signals, and `notify()`.
- Added callout buttons and `onButton` callbacks.

## 1.0.0

- Initial release.
