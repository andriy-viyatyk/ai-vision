# AV-009: The highlight overlay

**Status:** Implemented, not released. Release target 2.0.0.

## Goal

When an agent points at a control, the user sees the callout, can close it, and keeps working where they were, on every kind of page. When nothing can be shown, the agent is told.

## Background

- The overlay was installed through an inline `<script>`, which a content security policy blocks.
- It was a `z-index` layer at the end of `<body>`: behind modal dialogs, popovers and fullscreen elements, and inert there.
- `elements` and the overlay each had a rule for "visible", and both were wrong for some controls. A hidden first match was "highlighted".
- `reveal` changed every match and could save its own change as the original style.
- Hosts load the overlay in several ways: `highlightElement`, evaluating `highlightOverlaySource`, the raw file. Copies of different versions can meet on a page.

## Implementation plan

- [x] [generate-highlight-source.mjs](../../../scripts/generate-highlight-source.mjs) writes two forms of [ui-highlight.js](../../../src/dom/ui-highlight.js): its text, and the unchanged file
  inside an exported function. [highlight.ts](../../../src/dom/highlight.ts) calls the function. The generator refuses characters outside ASCII.
- [x] Each highlight has one root element with everything it draws: a popover (`manual`) in the top layer. Its parent is the open modal dialog, popover or fullscreen element it
  belongs to; everything outside of a modal one is inert, and an automatic popover closes at a click outside of it. When something opens above it, it is opened again.
- [x] `isVisible` in the overlay is the one rule, and [elements.ts](../../../src/dom/elements.ts) uses it. Targets are visible matches; then `reveal`; then `highlighted: 0` with a `reason`.
- [x] One record for each revealed element, shared by its highlights.
- [x] All inline styles are `!important` and start from `all`, because a page can have any rules. Set through the CSSOM, so a policy without inline styles allows them. Only `::backdrop`
  needs a style sheet, adopted while a callout is open.
- [x] Escape is taken with its repeats and its release. A live region, a named group, the focus.
- [x] Package: `default` in `exports`; source maps are off, because their sources are not published.

## Concerns / Open questions

- *Why not a shadow root for the callout?* Hosts and agents press its buttons by selector (`[data-name="ai-vision-highlight-close"]`).
- *Why not `role="dialog"`?* The callout takes no focus, and apps look for open dialogs by role.
- *An element without the `reveal` of its declaration* is not shown by force. The agent has to open the place first.
- *A callout for a control outside of an open modal dialog* is drawn above the dialog, because it could not be closed otherwise.
- *An older source evaluated after a newer copy* takes `window.__aiVisionHighlight` over, because older sources do not compare. A callout that is open then can still be closed by the user.
- *A target that a scrolled container clips* still has its ring, over whatever is there. Not changed.

## Acceptance criteria

In Edge, headless, with screenshots and the accessibility tree:

- The callout is on top and its button can be clicked: normal page, modal dialog, two dialogs, popover, fullscreen, each opened before and after the callout.
- One rule for `visible` and `highlight`: fixed, SVG, scrolled, off screen, `display`, `visibility`, `<details>`, no size.
- A policy without inline scripts and styles; a page with a reset in `!important`; dark, forced colors, zoom, a window of 260 by 220.
- Escape closes the callout and the dialog under it stays. The focus stays, and Tab goes from the target to the buttons.
- After closing, the HTML of the page, its listeners and its timers are the same as before.
- Every way of loading, with an older copy or a second copy on the page, and bundled with esbuild and rolldown.

## Files changed

| File | Change |
|---|---|
| `src/dom/ui-highlight.js` | The overlay, version 3 |
| `src/dom/highlight.ts`, `src/dom/elements.ts`, `src/dom/types.ts` | Install as a function, one visibility rule, `reason` and `isVisible` |
| `src/dom/highlight-source.generated.ts`, `src/dom/highlight-overlay.generated.ts` (new), `scripts/generate-highlight-source.mjs` | Generated forms |
| `package.json`, `tsconfig.json` | `default` exports, no source maps |
| `examples/demo-page/` | It needs a static server |
