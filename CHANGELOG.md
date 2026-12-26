# Changelog

## 2.1.0

- **`$help` does not repeat a member list that the session has.** It prints the long-form text and the member names, and says how to get the lines again:
  `hints: "always"`, or `<member>.$help` for one. A `$help` that prints the list in full now counts as having sent it, so the next hint leaves it out.
  A `$help` that was cut does not count.
  *Hosts that rebuild the session set:* also add every entry of the new `seen` of an answer. Without it nothing breaks; the list is sent once more.
- **`helpSearch` finds the member that is named like the query.** "open a file" gives `openFile` first. Words count by where they stand (name, line, help) and by how rare they are in the
  tree, and the kind and summary of the node decide between equals.
- **`helpSearch` lists a member once**, not once for its line, once for each line of its help and once for each kind that shares it. The new `alsoAt` of a result has the other paths.

## 2.0.0

**Breaking.** A path reaches only what the app declared, and an answer never looks like success when nothing happened. The wire format is
the same schema major 1: hosts and remotes of 1.x and 2.x work together.

What changes, and how to upgrade:

- **Below a value without a descriptor, a path only reads its plain data**: entries of plain objects, arrays, maps and sets, and the
  `length` of a list. Methods (`rows.slice(0, 5)`, `db.query()`), assignments (`settings.theme`), and everything inside a class instance are
  refused. *Upgrade:* describe the object, or declare a method or a `writable` member on the node that holds it. To move step by step, set
  `undescribed: "open"` on the root descriptor, which keeps the old behavior for the whole tree, and remove it when the paths your agents use are
  declared. It will be removed in 3.0.
- **A name that is not in plain data is an error** that lists what is there; it was `null`. *Upgrade:* code that polls for an optional
  field catches the error, or reads the object around it.
- **A call that could not run is an error or carries a `warning`**: `args` on something that has no method, a declared method that the object does
  not have, a path that goes on after an uncalled method (`save.x`). These answered `null`, a value, or the description of the method.
- **`()` and `args` call only members declared as `method`.** A `property` whose value is a function could be called with `()` when it was local.
- **An assignment to a remote member waits for the remote.** What it refuses is an error, with its `code`; the answer was always `ok`. *Upgrade:*
  remove the `onError` option of `createRemoteProxy`; nothing would call it. A proxy has no setters any more and is frozen: code that wrote
  `proxy.title = "x"` calls `await proxy.aiVision.assign("title", "x")`.
- **A `writable` member that only `provide()` serves needs the new `assign`.** Without it the assignment is an error; it added an unused property to the
  object and answered `ok`.
- An async `index()` that finds nothing is `No item …`, like a synchronous one; it was `null`.
- **`helpSearch` never calls a method and never reads a member with a `caution` that is not a `node`.** It ran a child that is listed with a call (`.find("x")`) to search behind it. The
  child is still a result.
- **`validateCallArguments` types an optional argument as `T | undefined`.** It was `T`, so the compiler allowed `title.length` on an argument that was not
  given. *Upgrade:* handle `undefined` where the compiler says so. An empty list of choices refuses every value; it accepted any.
- **`args` that is not an array is an error**, and nothing is called.
- **The package root exports only what an app needs.** Removed: `buildHint`, `buildErrorHint`, `buildHelp`, `buildDescription`, `buildMemberHelp`, `formatMember`, `formatMembers`,
  `findMemberSuggestions`, `formatSuggestions`, `noArgumentsWarning`, `runtimeType`, `isAiVisible`, `visibleMembers`, `memberGroupSeenKey` and `MEMBER_GROUP_SEEN_PREFIX`. *Upgrade:* `$help`, `$describe`,
  `hint.text` and `hint.seen` of an answer have what they built, and `getAiVision(value)` tells whether a value is a node. All types stay.
- **In a remote, the value of a property with a `caution` is data, also when it is `indexable`**, and `expose()` does not read it to describe it. Its items had members of their own, and each request for one
  ran the getter again. *Upgrade:* return the items from a method, or declare the property as a `node` when reading it is harmless.

New:

- **Approval.** `resolveCall(root, request, seenKinds, { approve })` asks your app before each method call, each assignment and each read of a member with a
  `caution`. Only `true` lets it run; `false`, a text, an error or anything else denies it. The hook gets the action, a line of text for a dialog, a
  key for "always allow this", the member, the arguments and, for a remote, who wrote it. The text always has the action, the member, its author and its caution in full. After the answer
  the place is checked again, so what was approved is what runs. Without the option nothing changes. See "Approval" in the README.
- `classifyCall(root, request)` says before a call whether it would only read, call or assign, and with which member, without running it.
- `reason` on every error of the library itself: `invalid-path`, `unknown-member`, `no-item`, `not-writable`, `restricted`, `denied` and others.
- **A wrong name is answered with the right ones, also the second time.** When the session has the member list, the hint is one line of names (or of the
  `writable` ones, after a refused assignment) in place of the summary of the node.
- **Member lists are remembered by their content.** Two nodes of one `kind` with different members, such as the models of two pages that are both called `App`,
  hid each other's list in hints and in `helpSearch`. *Hosts that rebuild the session set:* add every entry of the new `hint.seen`; with only `hint.kind` it
  works as before.
- **`helpSearch` says when it is not complete.** A node that fails is skipped (it failed the whole search), and each node is searched once, so links to a parent do not use up the
  limit of 300 nodes. When something was left out, one more entry with `origin: "note"` names the paths.
- **A node that is not in the shape of a remote is a node all the same:** items of different kinds in one list, items of a list that was empty or has an async `index()`,
  a node inside plain data. Their members, hints and methods work as in a local model. It needs this version on both sides; no `refresh()` is needed then. New optional
  fields: `nodes` in the shape and the request, `node` in the answer. The price: a path through an item (`items[1].title`) takes two requests in place of one, and the first runs
  the getters of the `node` members of the item.
- **`expose()` always ends.** A model that wraps its nodes anew at each access (`node.parent`, `node.next`) hung the page. A shape has at most 500 nodes in 16 levels, and
  a node with an `identity()` is recognized.
- `null` skips an optional argument in `validateCallArguments`, for every type.
- `timeoutMs` and `indexable` are fields of `IAiMember`.
- `$help` and `$describe` with `args` or `value` say in a `warning` that they ignored them.
- `$help()` and `$describe()` work, a member may be called `$helper`, and `pages['id']` is answered with the correct spelling. The `overview` of a node that a method returned is not in its
  hint any more, as for every node but the root.
- `assign(name, value)` on a descriptor: takes every assignment to a `writable` member, may be async, and throws to refuse.
- One walk for `resolveCall`, `expose` and `helpSearch`. The same path gives the same answer in each: async properties in the middle of a path work
  in a remote, `map.key`, `map["key"]` and `set[0]` work locally, and arrays and maps with a descriptor have their items without `index()`.
- A child that is listed with a call (`.find("x")`) is a method, also in a remote.
- **The highlight overlay works on pages that block inline scripts**, `eval` and inline styles: `installHighlightOverlay()` and `highlightElement()` run it as a function of the
  module. `highlightOverlaySource` and `ai-vision/ui-highlight.js` stay as they were. *Hosts that evaluate the source themselves because of such a policy can stop.*
- **A callout is above modal dialogs, popovers and fullscreen elements, and its buttons work there.** It was behind them. It is now a child of the dialog, popover
  or fullscreen element it belongs to, and is moved when one opens later.
- **`highlight` takes the first visible match.** It took the first one, also when it was hidden, and the callout was gone after half a second. When every match is hidden, it
  answers `found: true, highlighted: 0` and a new `reason`. *Hosts that wait for a button press:* check `highlighted`, not only `found`.
- **`visible` in `elements` and the overlay follow one rule**, now also `isVisible(element)` of the overlay. Fixed controls were "not visible"; hidden SVG elements, controls with
  `visibility: hidden` and controls in a closed `<details>` were "visible".
- `reveal` shows one hidden control and not every match, and the page's inline style comes back exactly, also after two highlights of one control.
- **Escape closes the callouts and does not reach the app**, which could close its own dialog with it. Keys with a modifier and Escape in an input method are left alone.
- Callouts for keyboard and screen reader: the text is announced, the card is a named group, Tab leads from the target to its buttons, a click leaves the focus where it was, and
  closing with the keyboard returns it.
- The look of a callout does not change with the page: resets, `!important` rules, inherited text styles, right-to-left pages, a CSS `zoom` or `transform`. In a small
  window a long text scrolls and the buttons stay in reach. In a forced-colors mode the card uses the colors of the user.
- Several copies of the overlay on one page: the newest serves all callers, and `clear()` also removes what an older one has drawn. The automatic id of a callout has the version of
  the overlay in it (`h3-1`, it was `h1`), so that two copies do not give the same one.
- The package can be loaded with `require()` where Node supports that for ES modules, and has no source maps any more: they named files that it does not contain.
- A path may start with an item of the root: `[0].title`. Hints and `$describe` already printed such paths.
- After a call, the hint has paths that work without calling again when a node on the way has an `identity()`.
- Keys of a request (`into`) are followed completely when the remote itself holds a proxy of another remote; long values were read from a cut copy. An
  answer may have the new field `missing`, the reason why a key does not exist.

## 1.7.0

*Not published on its own; part of 2.0.0.*

Complete answers from a remote model. Hosts and remotes of different versions keep working together within schema major 1;
what needs the new version on both sides is named below.

- **`maxLength` reaches the remote, and cut values say so.** A value from a remote is no longer cut at 20,000 characters without a
  sign: `truncated`, `totalLength`, `shown` and `total` are in the envelope. A list of more than 500 items from a remote has them
  too, in place of a marker entry at its end. An older host, which does not know them, still gets the entry.
- **A path into remote data is answered by the remote**, not from the shortened copy the host got: `rows[2500]`, `doc.title` next to a long
  `doc.body`, `rows.length`, `find("x").items[900]`. The keys travel in the new optional request field `into`, apart from `path`, so a
  host that classifies requests by `action` and `path` sees the same as before. With an older remote the host asks a second time
  for a value that was cut off; for a cut method result it answers with an error instead of `null`.
- Assigning into plain data from a remote (`settings.theme` where `settings` is not a node) is an error. It changed only the
  host's copy and answered `ok`.
- **Remote children lists are complete** up to 2,000 entries, with the real total after that (`childrenTotal` in `$describe`). A malformed
  entry is dropped with a warning; it made every read of the node fail.
- **Checks for what a remote sends**, used by `createRemoteProxy` and exported: `parseRemoteShape`, `parseRemoteResponse`,
  `parseHostSignal`, with the limits in `REMOTE_LIMITS`. `createRemoteProxy` throws for something that is not a shape of schema major 1. Remote
  members named `aiVision` or `__aiVisionPath` are ignored.
- **Data stays data.** An `aiVision` key in a remote's answer does not make it a node. Everywhere, a descriptor needs a `members` array.
- Line breaks in one-line texts (summaries, signatures, cautions, titles, child entries, events) become spaces, so a text cannot
  print lines of its own in a hint or an event list.
- `origin` on a descriptor and in the options of `createRemoteProxy`: every node of the model says `[written by the page]` in its first
  line and in search results. With an `originNote` and no `origin` it is `[written by the remote]`.
- Members named `elements` or `highlight` of a remote node that declares no screen elements are ordinary members. They failed before.
- `EventLog`: a cursor or `since(seq)` above `lastSeq`, as a restarted log gets it, returns every entry (`dropped: true` from `unseen`
  and `format`). Nothing was delivered until the new log had passed the old number.
- `expose()`: a published model that replaces another one counts its `version` on and disposes the old one, and every published model
  sends a `shape` signal right after `expose()`. Calling `refresh()` once after a late `expose()` is no longer needed.
- `AI_VISION_VERSION` is generated from `package.json`.
- A failing remote read under a path like `title()` (a property written as a call) no longer leaves an unhandled rejection.

Results that fit. A cut result looks different from before; code that reads marks inside a result should see the README section
"Results and their size".

- **An object or list with one long text no longer reads as `{}` or `[]`.** The entries share `maxLength`: short ones stay whole, and long
  ones are cut to what is left, with a mark such as `… [30000 chars total]`. `shown` equal to `total` means that only something inside
  the entries was cut.
- **`truncated` is set whenever something is missing**, at any depth. A list of more than 500 items at the top ends without the
  `{ kind: "truncated" }` entry and has `shown` and `total` instead. A larger `maxLength` now also raises the limit of 500 items, so a
  program that asks for everything gets the whole list.
- **`formatCallResult(answer)`**: the envelope as content blocks of a tool result, with every flag, image, event, warning and hint. A cut
  names the call that gets the rest. New `called` next to `truncated`: a method ran, and runs again when the call is repeated.
- **`$help`, `$describe` and method descriptions keep to `maxLength`.** A cut `$describe` has `membersTotal` and `childrenTotal`. A program that
  reads `$describe` as data passes `maxLength: Infinity`, or a very large number through JSON. The `… +N more` line names one child to
  read when the node has `index()`.
- **`resolveTimeout`**: the timeout and the level it came from. It and `resolveTimeoutMs` skip values that are not positive numbers. A timeout
  too long for a timer becomes the longest possible one; a timer fired at once with it.
- The summary of a node inside a list or object is shaped like any other value. It was copied as it was, with the fields of class
  instances, and a cycle or a bigint in it made the whole result unreadable.
- A getter or `summarize()` that throws inside a value gives `{ kind: "error", message }` in its place, and the rest is shown. An invalid
  date is `Invalid Date`.
- `NaN` and `Infinity` are text; they became `null`. Plain objects, dates, maps, sets and errors from a frame or another context are shown.
  A map whose keys are not names is a list of `{ key, value }`. Binary data is shown as its size.
- A `maxLength` that is not a positive number gives the default.
- Data nested deeper than 12 levels is cut; the limit was 8.
- A large value is read only as far as it is shown: an object with 500,000 keys took over a second.

## 1.6.2

*Not published on its own; part of 2.0.0.*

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
