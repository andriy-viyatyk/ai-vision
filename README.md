# ai-vision

This is an agent-facing object model over an application: a way to let an AI agent read and drive your app through named paths. It is explicitly not computer vision or image analysis; neighbouring npm packages with similar names are image SDKs. Your app exposes one `call` tool, and the agent discovers everything else from the object model itself.

**Website:** [andriy-viyatyk.github.io/ai-vision](https://andriy-viyatyk.github.io/ai-vision/) — a demo video of an agent driving Persephone, and an overview.

## Why one `call` instead of many tools

**Discovery is incremental.** The agent does not need to be handed the whole surface before it can start. It calls `call` with no path, reads the overview, and then descends only into the branch the task is about. Each result carries a hint listing what is under the node it landed on, so the next step is always in front of it.

**A tool per action does not scale.** An application with many screens turns into hundreds of hand-written, hand-maintained MCP tools — and every one of them is spent from the agent's context window on every turn, including the ones this task will never touch. A single self-describing object model replaces them all and costs nothing for the parts the agent is not looking at.

**The name is literal.** *Vision* here means attention: the agent looks at the one part of the application the task is about, the way you look at one part of a screen, instead of reading the documentation for everything in order to do one thing.

This engine was built for [Persephone](https://github.com/andriy-viyatyk/persephone), where `call` replaced the entire MCP tool set. A small model that got lost choosing among the individual tools drives the same application through paths with few mistakes.

### What makes it self-correcting

Every node describes itself with `kind`, `summary`, `members`, and `$help`. Members are allow-listed, so a wrong name is answered with the right ones: "Did you mean …?" when one is close, else the member list, or only the names when the agent has the list already. `helpSearch` finds a member by purpose when the agent does not know where to look.

## Install

```sh
npm install ai-vision
```

The package is ESM-only, has zero runtime dependencies, and runs in Node and browsers.

## Quick start

### 1. Describe an ordinary object

```js
import { resolveCall } from "ai-vision";

const model = {
    message: "hello",
    count: 0,
    greet(name) {
        return `${this.message}, ${name}!`;
    },
    aiVision: {
        kind: "GreetingApp",
        summary: "A tiny greeting model.",
        members: [
            { name: "message", kind: "property", summary: "Greeting prefix." },
            { name: "count", kind: "property", summary: "Number of greetings.", writable: true },
            { name: "greet", kind: "method", signature: "greet(name)", summary: "Greet one person." },
        ],
        help: "Read message or set count. Call greet with a name.",
        summarize: () => ({ message: model.message, count: model.count }),
    },
};
```

### 2. Resolve a call

```js
const call = await resolveCall(model, { path: "" });
console.log(JSON.stringify(call.result));
console.log(call.hint?.text);
```

The output from the model above is:

```text
{"message":"hello","count":0}
GreetingApp — A tiny greeting model.
members:
  message — Greeting prefix.
  count — Number of greetings. [writable]
  greet(name) — Greet one person.
Details: call with path "$help".
```

### 3. Put it behind one `call` tool

The host keeps one `seenKinds` set per agent session (see [Hints and the session set](#hints-and-the-session-set)), so create one tool per session. This small adapter accepts already-decoded tool input; an MCP schema can describe `path` as a string, `args` as a JSON array, and `value` as any JSON value.

```js
import { formatCallResult, resolveCall } from "ai-vision";

/** One `call` tool for one agent session. */
export function createCallTool(root) {
    const seenKinds = new Set();

    return async function callTool(input) {
        const answer = await resolveCall(root, {
            path: typeof input.path === "string" ? input.path : "",
            ...(Array.isArray(input.args) ? { args: input.args } : {}),
            ...(Object.hasOwn(input, "value") ? { value: input.value } : {}),
            ...(input.hints ? { hints: input.hints } : {}),
            ...(typeof input.maxLength === "number" ? { maxLength: input.maxLength } : {}),
        }, seenKinds);

        const { content, isError } = formatCallResult(answer);
        return { content, isError };
    };
}

const callTool = createCallTool(model);
```

`callTool({ path: "greet", args: ["Ada"] })` answers one text block, `hello, Ada!`. A method that returns nothing answers `null`. `formatCallResult` writes the whole envelope and not only `result`: a cut value, a `warning` or an error `code` that the agent does not see looks like a complete answer. See [The answer as text](#the-answer-as-text).

To ask the user before the agent changes something, pass `{ approve }` as the fourth argument of `resolveCall`: see [Approval](#approval).

A generalized description for that tool is:

```text
Read or act on the live application object model by PATH. Start with no path to see the overview; every result comes with a hint listing what is under it, so you can discover the application from here without a separate guide.

Paths use named members and short JSON literals such as items[2] or pages["id"]. Put method arguments in args and assignments in value; they are mutually exclusive. To call a method, pass args even when it takes none: args: []. A method path without args describes the method. After an unknown name, the error lists the valid ones.
```

## Point at things on screen

```js
import { createElements, highlightElement, installHighlightOverlay } from "ai-vision/dom";

const declarations = [
    { name: "save", purpose: "Save the current document." },
];
const elements = createElements(declarations, highlightElement);
installHighlightOverlay();

const descriptor = {
    kind: "Editor",
    summary: "A document editor.",
    members: elements.members,
    elements: declarations,
    provide: elements.provide,
};
const app = { aiVision: descriptor };
console.log(elements.provide("elements").value);
await elements.provide("highlight").value("save", "Click here to save");
```

With a visible `<button data-name="save">Save</button>`, `elements` reports an item such as `{ name: "save", visible: true, selector: "[data-name=\"save\"]" }`; `highlight("save", "Click here to save")` draws the fixed callout ring and message. The overlay is dependency-free and ASCII-only, and it deliberately uses a fixed accent palette so a user can always tell that an agent placed the callout.

- **What is visible.** `visible` and `highlight` follow one rule: rendered, not `visibility: hidden`, not in a closed `<details>`, and with a size. A control that is scrolled out of view is visible, and `highlight` scrolls to it. Opacity and covering elements are not tested.
- **Which match.** The first visible match, or up to 20 visible ones with `all: true`. When every match is hidden, nothing is drawn: the result is `found: true, highlighted: 0` with a `reason`. A declaration with `reveal: { selector, display }` shows one hidden control (with `all`, up to 20) while it is highlighted.
- **Above everything.** The callout is in the browser's top layer, also over a modal `<dialog>`, a popover and a fullscreen element, and its buttons work there. To make this possible, it is a child of the open dialog, popover or fullscreen element that it belongs to.
- **Closing.** A button of the callout or Escape. The app does not see that Escape, so its own dialog stays open (only a capture listener on `window` that was there first sees it). The callout also goes when its target is removed or hidden. Nothing stays in the page: no listener, timer, style or element.
- **Focus and screen readers.** The callout never takes the focus. The text is announced through a live region. Tab leads from a focusable target to the buttons, and closing with the keyboard returns the focus.
- **Limits.** Targets in shadow roots and in frames are not found by a selector of the page. A page that sets `inert` or `aria-hidden` on `<body>` itself disables the callout too.

Callouts can provide buttons with `buttons: ["Save", "Cancel"]`. The labels replace Close. A
pressed button clears the highlight and calls `onButton(label, id)` in the same realm. Invalid or
empty labels are skipped; an empty list uses Close.

`installHighlightOverlay()` runs the overlay as a function of the module, so it works under a content security policy that blocks inline scripts, `eval` and inline styles. For a frame or page of another realm, evaluate the `highlightOverlaySource` string there, or load the file `ai-vision/ui-highlight.js`. Several copies can meet on one page: the newest version serves all callers and clears what an older one has drawn.

## Expose your app to another host

In the remote party (a board frame, web page, or worker):

```js
import { expose } from "ai-vision/remote";

const remote = expose(root); // publishes window.__aiVision in a browser
```

On the host side, `send` is your transport adapter:

```js
import { createRemoteProxy, resolveCall } from "ai-vision";

const shape = remote.describe();
const proxy = createRemoteProxy(shape, send);
const answer = await resolveCall(proxy, { path: "items[0].title" });
```

The resolver runs on the host, and only the shape and the answers cross the boundary, so hints have the paths of the host. The remote party shapes each result before it sends it, and the host asks for exactly what a path names, at the `maxLength` of the call. An assignment waits for the remote's answer, so a refusal is an error of that call. Code of the host assigns with `await proxy.aiVision.assign(name, value)`; the proxy object itself is frozen. The host enforces the timeouts of its transport. Details: [Remote contract](#remote-contract).

## Reference

### Entry points

| Import | Contents |
|---|---|
| `ai-vision` | Core descriptors, resolver, approval, hints, search, shaping, the answer as text, validation, remote proxy, and timeout precedence. |
| `ai-vision/dom` | `createElements`, `highlightElement`, `installHighlightOverlay`, and `highlightOverlaySource`. |
| `ai-vision/remote` | `expose`, `IAiVisionRemote`, and remote wire types. |
| `ai-vision/ui-highlight.js` | The raw dependency-free ASCII-only overlay script. It installs `window.__aiVisionHighlight`. |

### Descriptor contract

Every exposed node carries `aiVision: IAiVisionDescriptor`:

| Field | Meaning |
|---|---|
| `kind` | Stable type name. Its member list is sent once per session (see [Hints and the session set](#hints-and-the-session-set)). |
| `summary` | One sentence shown wherever the node is listed. |
| `members` | Static allow-list of properties and methods; reflection is not used. |
| `groups` | Optional titles `{ key, title }` for the shared member groups named by `IAiMember.group`. |
| `childrenLimit` | Optional cap on live children listed in hints and `$help` (default `20`, `DEFAULT_CHILDREN_LIMIT`; `Infinity` lists all). `$describe` does not use it. |
| `childrenMore` | Optional text for the `… +N more` line, replacing the default advice, e.g. naming a list or search method. |
| `overview` | Compact first-step map, shown in the hint of the root and in the node's `$help`. |
| `help` | Long-form text, or a synchronous function returning it, for `<path>.$help`. |
| `identity` | Optional synchronous function returning the node's canonical root-relative path. **Give it to nodes that your app wraps in a new object at each access:** search, approval and `expose` recognize a node by it. Use a key that stays with the node, as text (`rows["12"]`): a number (`rows[12]`) counts as a position, where another node may be tomorrow. |
| `children` | Optional synchronous or async live child listing; it must be cheap and side-effect free. |
| `origin` | Optional short name of who wrote this node, when it is not the host, e.g. `page`. The first line of its hint and `$help` and its search results end in `[written by the page]`. `createRemoteProxy` sets it. |
| `restricted` | Optional synchronous gate. While it returns text, the node is still listed, shown and explained by `$help`, but nothing beneath it resolves. |
| `index` | Optional lookup for `items[3]` or `items["id"]`. It returns the item or a promise of it; `undefined` means no item. |
| `provide` | Optional synchronous provider for advertised values not implemented on the target. |
| `assign` | Optional `assign(name, value)`, may be async: every assignment to a `writable` member goes here instead of to the object. Throw to refuse. See [Assigning](#assigning). |
| `undescribed` | Optional, `"data"` (default) or `"open"`: what a path may do with values below this node that have no descriptor. See [Values without a descriptor](#values-without-a-descriptor). |
| `suggest` | Optional synchronous function for an unknown member name: return text to answer `<error> Did you mean <text>?` instead of the fuzzy name match, or `undefined` to keep the fuzzy match. It does not cross `remote`. |
| `elements` | Optional declarations for curated on-screen controls used by search and DOM wiring. |
| `summarize` | Optional synchronous or async JSON-able instance summary for result shaping. |

Each `IAiMember` has:

| Field | Meaning |
|---|---|
| `name` | Identifier an agent may use in a path. |
| `kind` | Either `property` or `method`. |
| `summary` | One-sentence member description. |
| `signature` | Optional one-line method signature. |
| `caution` | Optional warning printed with the member, and shown when the app asks its user (see [Approval](#approval)). |
| `writable` | For properties, allows assignment through `value`. |
| `node` | Says the property value is another safe AiVision node that search may follow. |
| `hidden` | The member resolves normally but is left out of discovery: hints, `$help`, `$describe`, `helpSearch` and "Did you mean" suggestions. Use it for aliases of listed members and host-internal members. |
| `help` | Optional long-form text for this member (see [Member help](#member-help)). |
| `group` | Optional key of a shared member group (see [Hints and the session set](#hints-and-the-session-set)). |
| `indexable` | Behind `expose`: the value has items (`rows[3]`). Not needed when the value is a `node`. |
| `timeoutMs` | Behind `expose`: how long the host should wait for this member (see [Versioning and timeouts](#versioning-and-timeouts)). |

Texts that a hint prints on one line (`kind`, `summary`, `signature`, `caution`, titles, child entries) stay on one line: a line break in them becomes a space. `help` and `overview` keep their lines. An object with an `aiVision` value is a node only when that value has a string `kind` and a `members` array; otherwise it is plain data.

### What a path reaches

A path means the same in `resolveCall`, in a model behind `expose` and in `helpSearch`. (One difference: what a method of a remote returns is always data, see [Remote contract](#remote-contract).) Every hop is awaited, including async properties, items and calls. Discovery metadata is synchronous: `members`, `provide`, and `restricted` are called synchronously (while `children`, `index`, `assign` and `summarize` may be async).

On a node with a descriptor, a name must be declared in `members` or be listed by `children()`. The declaration also decides what can be done with it: `()` or `args` call a `method`, never a `property`, and `value` assigns only a `writable` property. A child that is listed with a call, such as `.find("x")`, is a method.

A name in brackets follows the same rule. On a described node without `index()`, `node["title"]` is the declared member `title`, and a declared name that cannot be written after a dot (`node["my-name"]`) is read this way. Items of an array or a `Map` that carries a descriptor need no `index()`. Brackets only read: to call a method or assign a property, write its name after a dot. A model behind `expose` also refuses to read a member with a `caution` in brackets, because its host may take the name for an item. When the root itself has items, a path starts with one: `[0].title`.

A method that is only named is described, and nothing can follow it but `$help` or `$describe`: `save.x` is an error that says to call it first.

Names that belong to the JavaScript object system and not to the app are refused everywhere in a path: `__proto__`, constructors, the `prototype` of a function, and what every object or function inherits. Data or members of your own with such a name are not affected.

Give arguments once. Literals in the path (`save(5)`) together with a different `args` are an error, and nothing is called. A request with `args` never ends silently without a call: where there is no method it is an error, and on a value that can be read the answer is the value with a `warning`. `$help` and `$describe` say in a `warning` that they ignored `args` or `value`.

### Checking arguments

The library does not read `signature`, so a method checks its own arguments. `validateCallArguments` does it with messages that an agent can act on:

```js
import { choiceRule, numberRule, stringRule, validateCallArguments } from "ai-vision";

const document = {
    export(...args) {
        const [format, title, pages] = validateCallArguments("document.export", args, [
            choiceRule("format", ["pdf", "html"], 'document.export("pdf")'),
            stringRule("title", 'document.export("pdf", "Report")', { required: false }),
            numberRule("pages", 'document.export("pdf", null, 3)', { required: false, minimum: 1 }),
        ], { maxArgs: 3 });
        return { format, title, pages };
    },
};
```

`document.export("doc")` throws `Invalid argument "format" for document.export: received "doc" (string); expected one of the current format values; valid values: "pdf", "html". Example: document.export("pdf")`.

- The rules are `stringRule`, `numberRule`, `choiceRule`, `arrayOfChoicesRule` and `valueRule` (anything), or an `ArgumentRule` of your own. The last text of a rule is the example in the message.
- An argument is required unless the rule says `required: false`. An optional one may be `null`, the only way to skip an argument in JSON; you get `undefined`, also in the type.
- The choices may be a function that returns the current values. An empty list accepts nothing.

### Values without a descriptor

What a member returns is often plain data: rows, settings, the result of a method. Below such a value a path **only reads, and only what a read of the whole value shows**: entries of plain objects, arrays, maps and sets, and the `length` of a list.

```text
rows[2500].title       the title
rows.length            the number of rows
settings.themee        No property "themee" in "settings". Did you mean "theme"?
rows.slice(0, 5)       "slice" was not called: "rows" is plain data, and a path calls only the methods that a node declares.
settings.theme = …     "theme" cannot be assigned: "settings" is plain data, not a node of the model.
db.password            No property "password" in "db". It is an undescribed Db, so a path cannot look inside it.
```

So an instance of a class, its methods and inherited names stay closed until the app describes them. To open something, declare it: give the object an `aiVision` descriptor (or `registerAiVision` for a class you do not own), or add a method or a `writable` member to the node that holds it. A described node inside plain data, such as an array of nodes, is a node like any other, also in a remote.

**`undescribed: "open"`** on a descriptor restores the behavior before 2.0 for the values below that node, and below every node further down that does not set the field itself: a path may also read any other property, call methods and assign, and `()` calls a declared `property` whose value is a function. It is there for the move to 2.0 and will be removed in 3.0. The descriptor carries it, so it holds in `resolveCall`, `expose` and `helpSearch` alike. It does not cross the wire, and data that came from a remote is never open.

### Assigning

An agent assigns with `value` to a member that is declared `writable`. The value is written to the object itself, or handed to the descriptor's `assign(name, value)` when there is one:

```js
const descriptor = {
    kind: "Editor",
    summary: "A document editor.",
    members: [{ name: "zoom", kind: "property", summary: "Zoom in percent.", writable: true }],
    provide: name => name === "zoom" ? { value: view.zoom } : undefined,
    assign: async (name, value) => {
        if (typeof value !== "number") throw new Error("zoom is a number.");
        await view.setZoom(value);
    },
};
```

- With `assign`, nothing is written to the object. It gets every `writable` member of the node, so handle each of them.
- The answer is `{ ok: true }` only after the promise resolves. What it throws is the error of the call, with its `code`.
- A `writable` member whose value comes only from `provide` needs `assign`; without it the assignment is an error.
- When the member holds a text and an object or array arrives, it is written as JSON text: clients parse a text that happens to be JSON.

### Approval

An agent acts through one tool, so the client that shows "allow this tool?" cannot tell a harmless call from a dangerous one. The
`approve` hook gives that decision to your app. It is asked **before** each action, and only `true` lets the action run.

```js
import { createInterface } from "node:readline/promises";
import { formatCallResult, resolveCall } from "ai-vision";

/** Shows one action and returns "yes", "no" or "always". In an app with windows this is a dialog. */
async function showDialog(text, canRemember) {
    const terminal = createInterface({ input: process.stdin, output: process.stdout });
    const choices = canRemember ? "yes, no, always (for this session, with any arguments)" : "yes, no";
    const answer = await terminal.question(`The agent wants to do this:\n  ${text}\nAllow it? ${choices}: `);
    terminal.close();
    return answer.trim().toLowerCase();
}

/** The approval of one agent session. Forget it with the session. */
function createApproval() {
    const allowed = new Set();
    let previous = Promise.resolve();

    async function decide(request) {
        if (request.key && allowed.has(request.key)) return true;
        const answer = await showDialog(request.text, request.key !== undefined);
        if (answer === "always" && request.key) allowed.add(request.key);
        return answer === "yes" || answer === "always";
    }

    // One dialog at a time, also when the agent makes several calls at once.
    return request => {
        const answer = previous.then(() => decide(request));
        previous = answer.catch(() => undefined);
        return answer;
    };
}

const notes = {
    items: ["Milk", "Bread"],
    clear() { notes.items = []; },
    add(text) { return notes.items.push(text); },
    aiVision: {
        kind: "Notes",
        summary: "A list of notes.",
        members: [
            { name: "items", kind: "property", summary: "The notes." },
            { name: "add", kind: "method", signature: "add(text)", summary: "Add a note." },
            { name: "clear", kind: "method", signature: "clear()", summary: "Remove all notes.", caution: "it cannot be undone" },
        ],
    },
};

const seenKinds = new Set();
const approve = createApproval();
for (const request of [
    { path: "items" },                       // a plain read: nobody is asked
    { path: "add", args: ["Tea"] },          // asked; answer "always" here ...
    { path: "add", args: ["Coffee"] },       // ... and this one is not asked
    { path: "clear", args: [] },             // asked, with the caution
]) {
    const answer = await resolveCall(notes, request, seenKinds, { approve });
    console.log(formatCallResult(answer).content[0].text);
}
```

The dialog for the last call says `Call clear() — CAUTION: it cannot be undone. Remove all notes.`

**What is asked about**

| The path does | Asked |
|---|---|
| Call a method, also in the middle of a path | Yes, for each call |
| Assign a property | Yes |
| Read a member with a `caution` | Yes. Not when it is a `node`: reading that is safe by declaration, and its `caution` is about what its members do |
| Read anything else | Only with `approveReads: true`. Then each member and item on the way is asked about, so `pages[0].title` asks three times |
| `$help`, `$describe`, hints, naming a method without calling it | No |

Nothing is asked about a request that cannot work: an unknown member or a property that is not `writable` is an error first. The hook is given to one
`resolveCall`, not to the library, so a user's own script can call without it. Without `approve` nothing changes.

**What the hook gets**

| Field | Meaning |
|---|---|
| `text` | The action on one line for a dialog. **The action, the name of the member, its author and its `caution` are always there in full**, whatever the agent or a remote writes. The way to the node, the arguments, the value and the summary are shortened, with a mark, to `APPROVAL_TEXT_LIMIT` (600) characters in all; only a very long `caution` makes it longer. `args` and `value` have everything. Characters that nobody would see, or that change the order of the text, are shown by number (`\u200b`) |
| `action` | `call`, `write` or `read` |
| `key` | What to remember for "always allow this". See below |
| `path`, `canonicalPath` | The member without its arguments: as the agent wrote it (`pages[0].close`), and from the nearest `identity()` (`pages["a1"].close`) |
| `kind`, `member` | The kind of the node, and the member as you declared it: its `caution`, and [any field you added](#fields-of-your-own), for a policy of your own |
| `origin` | Who wrote the node, when it is not your app: `page`, or `remote` when `createRemoteProxy` got no name. **Absent means it is your own.** The texts in `member` are then theirs; in `text` they are in quotes, after the name of their author |
| `args`, `value` | What is passed or assigned |

**The answer.** `true` allows. `false` denies. A text denies and is the reason that the agent gets. **Everything else denies too**: no answer, an object, an error that
the hook throws. The agent gets an `error` with `reason: "denied"`, which tells it not to try again. The library has no timeout: if you stop waiting, or answer the
agent before the user did, let the hook return `false`, or a late "yes" still runs the action.

**`key`** is the same for the same action on the same member of the same node, whatever the arguments. It changes when the `caution` or the `origin` changes. It is absent
where the place cannot be recognized again: below the result of a method, and behind a position such as `rows[0]` on a node without `identity()`. Do not offer "always"
there. **A text that reads as a whole number (`rows["0"]`) counts as a position**, because many lists take it for one. So the items of a list with numeric ids have no "always"
unless they have an `identity()` with the id as text; in a remote, where `identity()` is not known, use ids such as `row-12`. A page that is replaced by another one at the same place has the same key when both have the same `origin`, so put the author in it
(`origin: "page example.com"`), or forget the keys when the remote changes.

**After the answer** the library checks that what was approved is what runs, because the user may have thought for a while:

- The arguments and the value are copies from before the question. (Only of plain data: an instance of a class stays the same object.)
- The path must still lead to the same node, the member must be declared as before, and nothing on the way may be `restricted`. If the pages were reordered, `pages[0]` is
  another page. For this the properties and items on the way are read again; calls and members with a `caution` are not repeated.
- In a remote, an item that is named by a number is compared by what a read of it shows, which takes a request before the question and one after it. If the
  items show values that change all the time, let the list take a key too. An item that cannot be read cannot be compared: then nobody is asked, and the call is an error. Everything else in a remote is found by the remote when the request arrives.

If something is different, nothing is done, and the answer is an `error` with `reason: "changed"`. A node is recognized by being the same object or by its `identity()`. **If your app
makes a new object for each access, give the node an `identity()`**; without one a replaced node cannot be noticed.

When a call earlier on the path ran and a later one is denied, the message says how far the path has run, and `called` is set. An approval guards this
tool and is not a sandbox: a method that runs a script can do whatever the script can.

#### What a call would do

`classifyCall(root, request)` tells it before the call and runs nothing: for the progress text of a tool, or to choose a timeout.

```js
await classifyCall(notes, { path: "clear", args: [] });
// → { action: "call", asks: true, first: { action: "call", path: "clear", member: { … }, text: "Call clear() — …", … } }
```

| Field | Meaning |
|---|---|
| `action` | The most the request can do. `read`: it calls and assigns nothing. A path that cannot be followed is judged by how it is written, so a call never looks like a read |
| `asks`, `first` | Whether `approve` would be asked, and its first question. Without one, `first` is the read at the end |
| `unseen` | The rest of the path behind `first`. In `open("a").save()` it is `save()`: **what is there depends on what `open` returns**, so nothing is known about it |
| `error`, `reason` | The request would fail |

It reads the plain properties and items on the way, not the value at the end (in a remote that too, when it lies inside a property). Pass `{ approveReads: true }` when the hook has it. It is a forecast, and the app may change before the call:
**to allow or refuse a call, use `approve`**, which decides at the moment it matters. For example, an app that only lets an agent read passes
`approve: request => request.member?.readOnly === true || "This workspace is read-only."`, with `readOnly` as a field of its own on the methods that change nothing.

#### Fields of your own

A member may have more fields than `IAiMember`, and the hook and `classifyCall` give them back. They do not cross `remote`. In TypeScript, declare them once in your app:

```ts
import "ai-vision";

declare module "ai-vision" {
    interface IAiMember {
        /** The method changes nothing. */
        readonly readOnly?: boolean;
    }
}
```

### Member help

Keep a member's `summary` to one short sentence and put the detail in its `help`. `<path>.<member>.$help`
returns prose:

```text
snapshot() — Accessibility snapshot.

Returns a tree of roles and names.

Call it as "board.snapshot()" (or pass "args").
```

For a method that is the member line, its `help`, and how to call it (a method without `help` gets the
same text without the middle paragraph). For a property with `help` whose value is a described node,
the member's text comes first, then the node's own `$help`; for a plain value it replaces the "no
AiVision descriptor" error. Naming a method without `$help` and without `args` returns
`{ kind: "method", signature, summary, help?, note }`.

### Hints and the session set

A hint prints the member list of a node the first time the session sees it; afterwards only the first line and the live children. A
list is recognized by its content: nodes of one `kind` share it, and a node of the same kind with other members gets its own
(names, signatures, `writable` and whether there is a `caution` count; texts do not). An unknown name is answered with the list
too, or, when the session has it, with one line:

```text
Members of Notes: items, add(), clear()
Details: call with path "$help".
```

The host keeps the `SeenKinds` set per agent session and passes it to every `resolveCall`, which adds to it.
`hints: "always"` resends everything, and clearing the set (for example on a no-path call) starts over. **A host that rebuilds the set,
for example in another process, adds every entry of `hint.seen` and of `seen`.** With only `hint.kind` in it, all nodes of a kind count as seen.

`$help` follows the same memory. It prints the member list in full when the session does not have it, and then counts as having sent it (the answer
carries `seen`). Otherwise it prints the long-form text and the names:

```text
members (full lines were sent earlier in this session; for all of them again pass hints: "always", or read one with "board.<member>.$help"):
  url
  automation (shared by browser pages and boards): click(), fill()
```

A `$help` that `maxLength` cut does not count as sent. Offer `hints` in your tool, so that an agent that lost its context can ask for the lines again.

**Shared member groups.** When several kinds carry the same members (one automation API on several
host objects, say), give those members a `group` key and declare a title in `groups`. The members stay
in each descriptor's `members`, and everything else treats them as usual. A member list prints them together, at the first member's position, under the title:

```text
members:
  url — Current URL.
  automation (shared by browser pages and boards):
    click(locator) — Click an element.
    fill(locator, text) — Type into a field.
```

A later kind carrying the same group prints one line instead:

```text
  automation (shared by browser pages and boards): click, fill — full lines were sent earlier in this session; for all of them again pass hints: "always", or read one with "board.<member>.$help".
```

`hints: "always"` always prints groups in full.

**Children cap.** Hints and `$help` list at most `childrenLimit` live children (default 20) and end
with a count line. For a node with `index()` it also names the next child:

```text
  … +56 more — read one by its key, as in boards[20]; full list: call "boards.$describe" (its "children" field), with a larger maxLength if that is cut.
```

With `childrenMore: "find one with boards.search(text)."` the line reads `  … +56 more — find one with
boards.search(text).` `formatChildren(path, children, cap?)` applies a cap only when one is passed
(`childrenCapOf(descriptor)` builds it).

### Searching the tree

`helpSearch(root, query, limit?)` walks the tree from a root and returns matching members, `$help`
paragraphs, member `help` lines (as `help-text`, at the member's `$help` path), element purposes,
and live child entries, each with its path and origin. A member is one result: its line, with the best line of its help after a `|` when
that line has more of the query. When several kinds share it, `path` is the place that fits the query best and `alsoAt` lists the others. Queries and
indexed text are tokenized across punctuation and camelCase; complete identifiers are retained as
tokens as well. A query word matches an indexed word exactly or as a prefix, so `row` matches
`rows` and `addRows`, while `table` does not match `writable`. Common English stop words are
ignored when the query has other words; an all-stop-word query still searches those words.

A word of the query counts most in the name of a member or control, less in its line, and least in a help line. A rare word of
the tree counts more than a common one, an exact word more than a prefix, and results that match more of the query come first. The kind and summary of
the node decide between equals: "click in a web page" gives the `click` of the web page before the one of a dialog. A concrete path containing `[`, then traversal
order, resolve ties. The search knows no synonyms: put the words that agents use into the summaries. Expose it as a member of your root node so an agent can ask "where do
I add a row" instead of guessing:

```js
{ name: "helpSearch", kind: "method", signature: "helpSearch(query, limit?)",
  summary: "Find a member or control by purpose." }
```

backed by `(query, limit) => helpSearch(root, query, limit)`.

A search only reads what the model declares as safe, so it needs no approval: it never calls a method and never reads a member with a `caution` that is not a
`node`. A child that is listed with a call (`.find("x")`) can be a result, but what is behind it is not searched.

It looks at the 300 nodes nearest to the root, at most 5 levels below it, and at each node once. A node that fails is skipped. **When something was left out,
the last entry has the origin `note`** and says which paths, so that an empty answer means "there is no such thing". It comes in addition to `limit` results.

### Reading a descriptor as data

`$help` renders a node for an agent. `$describe` is its structured sibling: the same descriptor,
the same walk, returned as data for a program — a tree view, a generated client, a test harness.

```js
await resolveCall(root, { path: "pages[0].editor.$describe" });
// → { path, kind, summary, members[], membersTotal?, children[], childrenTotal?, origin?, groups?, overview?, help?, identity?, restricted? }
```

**A program that needs all of it passes `maxLength: Infinity`** (`Number.MAX_SAFE_INTEGER` where the request travels as JSON).
Agents can reach `$describe` too, so it keeps to `maxLength` like every other answer. A cut one says `truncated`; its `members` and
`children` hold the first entries, and `membersTotal` and `childrenTotal` say how many there are.

Each child carries the absolute `path` it resolves at alongside its raw `segment`, so a consumer
building a tree does not re-implement `joinChildPath`. Members carry their `help` and `group`, and
`children` is never capped by `childrenLimit`. A remote model sends at most 2,000 children of one node, also with
`maxLength: Infinity`; `childrenTotal` then says how many there are. Like `$help`, `$describe` must be the last
segment, is answered by remote hosts as well as local roots, and answers *ahead* of the
`restricted()` gate — a restricted node describes itself, carries its `restricted` text, and
still resolves nothing beneath it.

Agents should keep using `$help`: prose is the better artifact for them, and its wording is free
to change, whereas the `$describe` shape is a contract. Hosts are advised not to advertise
`$describe` in an agent-facing tool description.

### Remote contract

`IAiVisionShape` is `{ schemaVersion, root, nodes? }`. An `IAiNodeShape` contains `kind`, `summary`, optional `overview` and resolved `help`, `members`, optional `groups`, `childrenLimit` (`null` for "list all", since JSON has no `Infinity`) and `childrenMore`, optional element declarations, `indexable`, `hasChildren`, and an optional `item` shape. An `IAiMemberShape` contains the `IAiMember` fields, with the shape of the nested node as `node`, or of its items as `item`. Values, functions, and live children are fetched per request; the shape contains structure only.

The wire request is `IAiRemoteRequest`: `{ action, path, into?, nodes?, args?, value?, maxLength?, timeoutMs?, view?, name?, message? }`, where `action` is one of `ai:get`, `ai:set`, `ai:invoke`, `ai:children`, `ai:elements`, or `ai:highlight`. A success `IAiRemoteResponse` is `{ ok: true, result?, node?, into?, missing?, truncated?, totalLength?, shown?, total? }`; an error is `{ ok: false, error, code? }`, where `code` is the thrown error's own string `code`; `createRemoteProxy` rethrows it as an `Error` with that `code`, so the host resolver keeps it (see [Errors](#errors)).

| Resolver operation | Request | Remote operation |
|---|---|---|
| Read property | `ai:get { path }` | Walk segments and return the value. |
| Read inside a value | `ai:get { path, into }`, `ai:invoke { path, args, into }` | The same, then follow the keys of `into` in the value. |
| Assign property | `ai:set { path, value }` | Walk and assign a declared writable member; the host waits for the answer. |
| Invoke method | `ai:invoke { path, args }` | Walk, call, await, and return. |
| Index hop | Part of `path`, such as `items[3]` | Use `index()`, an array, or a `Map`. |
| Live children | `ai:children { path }` | Call `children()`. |
| Screen controls | `ai:elements` / `ai:highlight { name, message }` | Resolve visibility and draw the remote overlay. Only for a node that declares `elements`; on any other node, members with these names are ordinary ones. |

**`path` and `into`.** `path` always names one member of the model, by its full path, and `action` says what happens to it.
A host that decides by these two sees every member that is read, assigned or called. What the agent writes after a
member that is plain data travels in `into`, a list of keys: `rows[2500].title` is
`{ action: "ai:get", path: "rows", into: [2500, "title"] }`. Such keys only read, and only what a read of the whole value would
show: entries of plain objects, arrays, maps and sets, the `length` of a list, and the summary of a described node; never a
member of a class instance. The answer's `into` is the number of keys that were followed. When it is smaller than asked,
the next key does not exist, and `missing` says what is there instead of a `result`. A remote before 1.7 ignores `into` and answers with the whole
value; the host then follows the keys itself, and asks again with the full path for something that was cut off.

**Nodes that are not in the shape.** A shape is a picture from one moment. An item of another kind than the first one, an item of a list that
was empty, a node inside plain data, or a node that a large model left out are not in it. When a path gets there, the remote answers a read with the shape of that node
(`node`) instead of its value, and the host goes on from it with its own path. A remote that does this says `nodes: true` in its shape, and the host then
sends `nodes: true` with `ai:get`. A host that changes shapes (a prefix for each `kind`, a warning in each `caution`) does the same with `node`
in its `send`, or leaves `nodes` out of the shape to get none. What a **method** returns is always data in a remote, and so is the value of a property with a `caution`, also when it is `indexable`: each further
request would run it again. `find("x").title` reads what a read of the result shows, and `find("x").save()` is refused. Return a path or a key to go on with.

This has a price: a path through an item (`items[1].title`) takes two requests, one for what the item is and one for the value, and the first one reads the `node` members of the
item. An approved call on an item that is named by its number takes five.

A shape has at most 500 nodes in 16 levels, those nearest to the root, and `onWarning` of `expose` names the first one that is left out. The usual cause is a link
back to a parent that is wrapped anew at each access; `identity` on both ends it.

**Old and new.** Both sides may run different versions of the package within schema major `1`, also 1.x and 2.x. Each side applies its own rules:
a remote before 2.0 still answers a request that a host writes by hand for the inside of an undescribed value. A complete answer to a path into a
cut method result needs 1.7 on both sides; with an older remote it is an error that says so. Nodes that are not in the shape need 2.0 on both sides; else
every item is taken for one like the first, and `refresh()` is needed after an empty list was filled. A host of 1.x does not know `truncated`, so for a request without
`maxLength` a cut list ends with the entry `{ kind: "truncated", note: "200 more items" }`. A remote of 1.x reads a member with a `caution` in brackets; the host asks its
user about it when the shape has the member.

**What the host accepts.** A remote is another party, so `createRemoteProxy` checks what it sends. It throws for a shape that is
not usable (a wrong type, another schema major). Inside a usable shape it drops members and elements with an invalid or
duplicate name, and reports them to `onWarning`. The names `$help`, `$describe`, `__proto__`, `aiVision` and `__aiVisionPath` are
reserved. Texts for one line are put on one line, and everything has a limit (`REMOTE_LIMITS`). An answer that is not one becomes an error. The
content of an answer is always data: an `aiVision` key in it does not make a node. The same checks are exported, for a host that
keeps or compares shapes, or handles signals itself:

| Function | Returns |
|---|---|
| `parseRemoteShape(value, onWarning?)` | A clean copy of the shape, or `undefined`. An element keeps its optional `view`; other unknown fields are dropped. |
| `parseRemoteResponse(value)` | A valid `IAiRemoteResponse`; `{ ok: false, error }` for anything else. |
| `parseHostSignal(value)` | The `IAiHostSignal` in an object or a JSON text, its `text` on one line and at most 512 characters, or `undefined`. |

**Who wrote it.** `originNote` is added to the `$help` of every node of the model. `origin` names the author: each node's first line
in hints, `$help` and search results then ends in `[written by the page]`. With an `originNote` and no `origin`, it reads
`[written by the remote]`. The names of an unknown-member hint are marked in the same way.

`createRemoteProxy` accepts `revalidate`, called before every remote request. Return `true` or
`undefined` to continue, `false` to use the default stale-shape error, or a string to use that
error message. A rejected revalidation is passed through unchanged.

### Event log

`EventLog` is a bounded event ring. Push entries with a kind, one-line text, and optional path,
origin, and time. `recent()` returns newest first. `since()` and `unseen()` return older entries
first. The texts of an entry are put on one line. `format(cursor)` produces an `ICallResult.events` block and advances the cursor past every
unseen entry, including entries represented only by the count line. Remote origins are labelled.

The formatter output is:

```text
Events since your last call:
  [seq 41] The page at pages["abc"] changed its model; read pages["abc"].editor.app again.
  [seq 42] The user pressed "Next" on the guided step for "settings-theme".
  [seq 43] A todo board says: three items were checked off. (written by the board, not by host)
+5 earlier events; read events.recent().
```

If the cursor fell off the ring, the block starts with `Older events were dropped from the log;
read events.recent() for what is still held.` Both lines name `events.recent()`; when your model
keeps the log at another path, set it with `new EventLog({ recentPath: "log.recent()" })`.

A cursor above `lastSeq` was given by another log, for example the one your host had before a reload. Then every entry
is unseen and `dropped` is true. When a host keeps cursors longer than its log, store them per log: once the new log has
passed the old cursor, the two cannot be told apart.

### Remote version and signals

`IAiVisionRemote.version` starts at `1` and increments after every `refresh()`. The value is a
live getter. `refresh()` emits a shape signal after rebuilding the shape. A published model
(`publish` is not `false`, in a browser) also emits one right after `expose()` returns, so a host hears
of a model that appears late. When it takes the place of another published model, it counts on from
that version and disposes the other one. `remote.notify(text)`
emits a notify signal without changing the shape. Disposed remotes emit nothing.

The default signal global is `AI_VISION_HOST_SIGNAL`, whose value is `__aiVisionHostSignal`. A
host can import `AI_VISION_HOST_SIGNAL` and `IAiHostSignal` from `ai-vision`, install a function
at that name, and receive one JSON-encoded signal string. `ai-vision/remote` re-exports both for
remote-side compatibility. Use `onHostSignal` for a direct callback or `hostSignalName` for
another global name. Signal delivery failures go to `onWarning`.

### Errors

A failed call returns `{ path, error, reason?, code?, resolvedUpTo?, hint? }` instead of `result`. `error` is
the message.

**`reason`** says why the library refused, so a host need not read the message. It is absent when code of the app or a remote failed.

| `reason` | Meaning |
|---|---|
| `invalid-path`, `invalid-request` | The path cannot be parsed, `args` is not an array, or `args` or `value` do not fit the path. Nothing was looked at |
| `unknown-member`, `no-item` | A node has no such member; a node or plain data has nothing under this key |
| `not-callable`, `not-writable` | It is there, but a path cannot call it or assign to it |
| `not-described` | `$help` or `$describe` of a value without a descriptor |
| `restricted` | `restricted()` of a node on the path |
| `denied`, `changed` | See [Approval](#approval) |

**`code`** comes from your app. When a member throws (a getter, a method, a rejected promise, an index hop, or a
failed assignment) and the thrown value has its own non-empty string `code` — for example
`Object.assign(new Error("Denied by the user"), { code: "rejected" })`, or Node's `ENOENT` —
the envelope keeps it as `code`, also from a remote. An error without a string `code`, and the resolver's own
path errors, have no `code` key. The message is never rewritten. `errCode(error)` is the helper the resolver uses,
exported next to `errMessage(error)`.

`resolveCall` answers with an envelope also when a descriptor itself fails: a `restricted()`,
`children()`, `help()` or `summarize()` that throws. What the agent asked for comes first:

- The value could not be reached or read: `error`, as above.
- A call ran, but its result could not be read: `result` is `{ kind, note }` and `warning` says so. It is not an
  `error`, because an agent would repeat the action.
- Only the hint failed: the answer without `hint`, and a `warning`. On a failed call the hint is left out silently.

### Versioning and timeouts

`schemaVersion` is integer major `1`. Changes are additive within a major and unknown fields are ignored. A breaking contract change bumps the schema major; the host keeps an adapter for the previous major for a stated compatibility window. npm package semver is separate, and `AI_VISION_VERSION` reports the library version. Two applications may run different package builds while consuming a compatible shape.

The library reports declared `timeoutMs` values and starts no timers. The host enforces the timeout. `resolveTimeout(perCall, declared, runtime, fallback)` returns `{ ms, level }`: the first of the per-call option, the remote's declaration, the host's setting and the fallback that is a positive number, and which one it was (`call`, `declared`, `runtime` or `fallback`). 30 seconds is a good fallback. The timeout error should name the path and the level, so the agent knows what to change; leave the remote running. A value too long for a JavaScript timer, such as `Infinity`, becomes the longest one (about 24 days). `resolveTimeoutMs` returns only the number.

### Results and their size

A result is at most `maxLength` characters long, by default 20,000. A text counts as it is, anything else as JSON with an indent of 2. This
includes `$help`, `$describe` and the description of a method. Anything that is not a positive number gives the default; `Infinity` gives the
whole value. `shapeResult(value, maxLength?)` is the same for a value that you have.

**What is shown.** Plain objects, arrays, maps and sets with their entries (a map whose keys are not names becomes a list of
`{ key, value }`), a described node as its `summarize()`, dates as ISO text, errors as `{ kind: "error", message }`. A bigint, `NaN` and `Infinity` are
text, because JSON has none of them. An instance without a descriptor is `{ kind, note }`; its fields are not shown. A reference
back to something around it is `{ kind: "circular" }`. A getter or `summarize()` that throws gives an error entry in its place, and the rest is
shown.

**What happens when it does not fit.** The entries share the length. Short ones stay whole, and long ones are cut to what is left, so an
object with one long text still has all its fields. A list shows its first items, whole where possible. `truncated` is set
whenever anything is missing, at any depth:

| Result | Says what is missing |
|---|---|
| A text | `totalLength`: its full length |
| A list or object | `shown` of `total` entries are in the result. When the two are equal, only something inside the entries was cut |
| Inside a list or object | A mark in that place: a text ends in `… [30000 chars total]`, a list in `{ kind: "truncated", note: "673 more items" }`, an object in `"…": "12 more fields"` |

A cut list or object at the top has no mark, only the flags, so its entries are all real. `called` next to `truncated` says that a
method on the path ran, and runs again when the call is repeated. (It is also set on an answer with `reason` `denied` or `changed`.)

Two more limits apply. A list shows at most 500 items, or one for every 40 characters of `maxLength` when that is more. Data nested
deeper than 12 levels ends in `{ kind, note: "depth limit; …" }`.

A top-level image record — `{ type: "image", data: string, mimeType: string }`, such as a screenshot — keeps its `data` whole regardless of `maxLength`,
because clients send it as an image rather than as text. Its other fields are shaped as usual, and an image nested inside an array or object stays
bounded.

### The answer as text

`formatCallResult(answer, options?)` turns the envelope of `resolveCall` into the content of a tool result:
`{ content, roles, isError }`. `content` is a list of `{ type: "text", text }` and `{ type: "image", data, mimeType }` blocks, as MCP
defines them. `roles` has the role of each block, in the same order, for a host that adds, moves or drops blocks:

| Role | Block |
|---|---|
| `pending` | The action has started and waits for an answer |
| `attention` | What needs the agent's attention |
| `events` | The events text, between `--- events ---` and `--- end events ---` |
| `error` | `Error [code]: message (resolved up to "path")` |
| `body` | The value: a text as it is, anything else as JSON. For an image, its other fields |
| `image` | The image |
| `truncated` | What is missing from the body and the call that gets it, e.g. `[Cut: 157 of 3000 items are shown. For more, read one item, as in rows[157], or call again with a larger maxLength.]` |
| `warning` | `Warning: …` |
| `hint` | The hint, after a line `--- hint (Kind) ---` |

Fields that your host fills in itself (`pending`, `attention`, `events`) are included when they are in the envelope. `options.indent` is the
number of spaces per level of JSON, by default 2; `0` is compact.

## Examples

See [`examples/demo-page`](examples/demo-page) for the static browser proof. Run `npm run build` first; it imports `dist` directly and also works from `file://`.

## Development

[CLAUDE.md](CLAUDE.md) has the layout of the repository, the commands and how a release is made. A pushed version tag publishes to npm with provenance.

## License

MIT.
