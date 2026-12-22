// @ts-nocheck
export function runHighlightOverlay(): void {
/**
 * AiVision agent highlight overlay.
 *
 * A dependency-free callout layer: draws a ring over an element and, optionally, a card with
 * agent-written text and buttons. Installs itself as `window.__aiVisionHighlight`.
 *
 * This one file is the source of every form of the overlay:
 *   - `ai-vision/ui-highlight.js`: this file, for a <script src> or an import.
 *   - `highlightOverlaySource`: its text, for a frame or page of another realm (evaluate it there).
 *   - `installHighlightOverlay()`: the same code as a function of the module, for the page that
 *     imports it. It needs no inline script and no eval, so a content security policy allows it.
 *
 * Deliberately self-contained: no imports, no framework, no host API. It cannot import
 * host design tokens, and it must not: the accent look below is FIXED in every theme and
 * every context so a user can always tell that an agent placed the callout rather than the app.
 * Reading a host application's design tokens would camouflage it and is intentionally not done.
 *
 * Kept strictly ASCII: the file is pasted between contexts and served by handlers that do not
 * always declare a charset, so a non-ASCII byte here shows up as mojibake wherever it lands.
 */
(function () {
    "use strict";

    var VERSION = 3;
    // Several copies can meet on one page. The newest one serves all callers, and clears what an
    // older one has drawn.
    var previous = window.__aiVisionHighlight;
    if (previous && previous.version >= VERSION) {
        return;
    }

    // Fixed identity palette: see the file header before changing these.
    // ACCENT carries the identity (ring + card border + the Close button). The card FILL is a
    // light tint of the same hue, not ACCENT itself: a saturated orange behind body text is hard
    // to read, and the callout is recognised by its orange frame, which the tint does not weaken.
    var ACCENT = "#F97316";
    var ACCENT_DARK = "#9A3412";
    var CARD_BG = "#FFE7D0";
    var CARD_TEXT = "#3A1D06";
    var CARD_SHADOW = "0 6px 20px rgba(0,0,0,0.35)";
    // Only for browsers without popovers: everywhere else the overlay is in the top layer.
    var Z_INDEX = 2147483000;
    var MAX_RINGS = 20;
    var POLL_MS = 500;
    // The checks at which a screen reader gets the text, and at which the text is removed again.
    var ANNOUNCE_AT = 2;
    var ANNOUNCED_AT = 10;
    var EDGE = 8;
    var GAP = 10;

    var MARK = "data-ai-vision-highlight";
    // What makes the rest of the page inert and can hold the overlay: modal dialogs and fullscreen elements.
    var MODAL = ":modal:not(html, video, iframe, img, canvas, object, embed)";
    // A polyfill has the method but no top layer.
    var CAN_POP = typeof HTMLElement.prototype.showPopover === "function" && CSS.supports("selector(:popover-open)");

    // One item for each highlight: { id, targets, root, rings, card, status, message, checks,
    // revealed, covered, focusBefore }. Everything an item draws is in its `root`.
    var items = [];
    var seq = 0;
    var pollTimer = null;
    var rafPending = false;

    // ---- Elements of the page ----------------------------------------------------------------

    /** The one visibility rule, for the overlay and for `elements`. An element that is mounted but
     *  not rendered counts as gone: a host can keep a closed panel in the DOM, and a ring must not
     *  float over nothing. Opacity is not tested, because a transparent native input over a drawn
     *  control is common. */
    function isVisible(el) {
        if (!el.isConnected) return false;
        if (typeof el.checkVisibility === "function") {
            if (!el.checkVisibility({ visibilityProperty: true, checkVisibilityCSS: true })) return false;
        } else if (getComputedStyle(el).visibility !== "visible") {
            return false;
        }
        var r = el.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) return true;
        // A line has only one size. A collapsed box too, but that one clips its content.
        return (r.width > 0 || r.height > 0) && getComputedStyle(el).overflow === "visible";
    }

    /** The matches of a selector without the overlay's own elements. Throws for a bad selector. */
    function query(selector) {
        return Array.prototype.filter.call(document.querySelectorAll(selector), function (el) {
            return !el.closest("[" + MARK + "]");
        });
    }

    function firstVisible(elements, limit) {
        var found = [];
        for (var i = 0; i < elements.length && found.length < limit; i++) {
            if (isVisible(elements[i])) found.push(elements[i]);
        }
        return found;
    }

    // ---- Reveal: show a control that is hidden with `display` -----------------------------------

    // One record for each revealed element, shared by the highlights that point at it, so that the
    // style of the page is saved once and comes back with the last of them.
    var reveals = [];

    function revealOf(el) {
        for (var i = 0; i < reveals.length; i++) {
            if (reveals[i].element === el) return reveals[i];
        }
        return null;
    }

    function restoreDisplay(record) {
        var style = record.element.style;
        // The page has set it since: its value stays.
        if (style.getPropertyValue("display") !== record.shown) return;
        if (record.value) {
            style.setProperty("display", record.value, record.priority);
        } else {
            style.removeProperty("display");
            // Read before removing: Chromium keeps an empty attribute otherwise.
            if (!record.hadStyle && !record.element.getAttribute("style")) record.element.removeAttribute("style");
        }
    }

    /** Whether the element renders with this `display`. If not, its style is restored at once, so an
     *  absent or virtualized control is never a false positive. */
    function reveal(el, display) {
        var record = {
            element: el,
            hadStyle: el.hasAttribute("style"),
            value: el.style.getPropertyValue("display"),
            priority: el.style.getPropertyPriority("display"),
            shown: "",
            users: 0,
        };
        el.style.setProperty("display", display);
        record.shown = el.style.getPropertyValue("display");
        if (isVisible(el)) {
            reveals.push(record);
            return true;
        }
        restoreDisplay(record);
        return false;
    }

    function release(record) {
        record.users--;
        if (record.users > 0) return;
        reveals.splice(reveals.indexOf(record), 1);
        restoreDisplay(record);
    }

    // ---- Drawing -------------------------------------------------------------------------------

    /** Inline and `!important`, so that no rule of the page, not even a reset, changes the overlay.
     *  Set through the CSSOM, which a policy without inline styles allows. */
    function setStyle(el, styles) {
        for (var name in styles) {
            if (Object.prototype.hasOwnProperty.call(styles, name)) {
                el.style.setProperty(name, styles[name], "important");
            }
        }
    }

    function make(tag, styles) {
        var el = document.createElement(tag);
        // Back to the browser's own styles, which include the focus ring of a button.
        setStyle(el, { all: "revert" });
        setStyle(el, styles);
        return el;
    }

    function makeRoot() {
        var root = document.createElement("div");
        root.setAttribute(MARK, "host");
        if (CAN_POP) root.setAttribute("popover", "manual");
        setStyle(root, {
            all: "initial",
            display: "block",
            position: "fixed",
            inset: "0",
            "z-index": String(Z_INDEX),
            "pointer-events": "none",
            "color-scheme": "only light",
        });
        return root;
    }

    function makeRing() {
        return make("div", {
            position: "absolute",
            "box-sizing": "border-box",
            border: "2px solid " + ACCENT,
            "border-radius": "4px",
            "box-shadow": "0 0 0 2px rgba(249,115,22,0.35), 0 0 12px rgba(249,115,22,0.6)",
            "forced-color-adjust": "none",
        });
    }

    function buttonSlug(label, index, used) {
        var base = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
        if (!base) base = String(index);
        var count = used[base] || 0;
        var slug;
        do {
            count++;
            slug = count === 1 ? base : base + "-" + count;
        } while (used[slug]);
        used[base] = count;
        used[slug] = 1;
        return slug;
    }

    function makeButton(item, label, dataName, onButton) {
        var button = make("button", {
            margin: "0",
            padding: "3px 12px",
            font: "inherit",
            "font-weight": "600",
            color: "#FFFFFF",
            background: ACCENT,
            border: "1px solid " + ACCENT_DARK,
            "border-radius": "4px",
            cursor: "pointer",
        });
        button.type = "button";
        button.textContent = label;
        button.setAttribute("data-name", dataName);
        button.setAttribute("aria-label", label);
        // A click leaves the focus where the user is working.
        button.addEventListener("mousedown", function (e) {
            e.preventDefault();
        });
        button.addEventListener("click", function () {
            clear(item.id);
            try {
                if (typeof onButton === "function") onButton(label, item.id);
            } catch (e) {
                // A button callback must not leave the overlay in a bad state.
            }
        });
        return button;
    }

    function makeCard(item, title, text, buttons, onButton) {
        var card = make("div", {
            position: "absolute",
            "box-sizing": "border-box",
            display: "flex",
            "flex-direction": "column",
            gap: "8px",
            width: "max-content",
            "max-width": "min(320px, calc(100% - " + 2 * EDGE + "px))",
            "max-height": "calc(100% - " + 2 * EDGE + "px)",
            padding: "10px 12px",
            background: CARD_BG,
            color: CARD_TEXT,
            border: "2px solid " + ACCENT,
            "border-radius": "6px",
            "box-shadow": CARD_SHADOW,
            font: "13px/1.45 system-ui, -apple-system, Segoe UI, sans-serif",
            "overflow-wrap": "anywhere",
            "pointer-events": "auto",
        });

        if (title || text) {
            // Only the text scrolls, so the buttons stay in reach in a small window.
            var content = make("div", { "min-height": "0", "overflow-y": "auto" });
            if (title) {
                var head = make("div", { "font-weight": "600", "margin-bottom": text ? "4px" : "0" });
                head.textContent = String(title);
                content.appendChild(head);
            }
            if (text) {
                var body = make("div", { "white-space": "pre-wrap" });
                body.textContent = String(text);
                content.appendChild(body);
            }
            card.appendChild(content);
        }

        var labels = [];
        if (Array.isArray(buttons)) {
            for (var i = 0; i < buttons.length; i++) {
                if (typeof buttons[i] === "string" && buttons[i]) labels.push(buttons[i]);
            }
        }
        if (!labels.length) labels.push("Close");

        var row = make("div", { display: "flex", flex: "none", gap: "6px", "flex-wrap": "wrap" });
        var usedSlugs = Object.create(null);
        for (var j = 0; j < labels.length; j++) {
            var dataName = buttons === undefined ? "close" : "button-" + buttonSlug(labels[j], j, usedSlugs);
            row.appendChild(makeButton(item, labels[j], "ai-vision-highlight-" + dataName, onButton));
        }
        card.appendChild(row);
        return card;
    }

    /** The card is a named group, not a dialog: it takes no focus, and an app that looks for open
     *  dialogs must not find it. A screen reader learns of it from the live region. */
    function describe(item, title, text) {
        if (!item.card) {
            item.root.setAttribute("aria-hidden", "true");
            return;
        }
        item.root.setAttribute("role", "group");
        item.root.setAttribute("aria-label", title ? String(title) : "Highlight");
        item.message = [title, text].filter(Boolean).join("\n");
        item.status = make("div", {
            position: "absolute",
            width: "1px",
            height: "1px",
            overflow: "hidden",
            "clip-path": "inset(50%)",
        });
        item.status.setAttribute("role", "status");
        item.root.appendChild(item.status);
    }

    /** A live region is read when it changes, not when it appears, so the text comes a moment after
     *  the card. It goes again, because the card says the same. */
    function announce(item) {
        if (!item.status) return;
        item.checks++;
        if (item.checks === ANNOUNCE_AT) item.status.textContent = item.message;
        else if (item.checks === ANNOUNCED_AT) item.status.textContent = "";
    }

    // ---- Place: above everything, and not inert -----------------------------------------------------

    /** The modal dialog or fullscreen element on top. The others are inert, and a hit test does not find
     *  inert elements. */
    function topModal() {
        var modals = [];
        try {
            modals = document.querySelectorAll(MODAL);
        } catch (e) {
            // An older engine without `:modal`.
        }
        for (var i = 0; modals.length > 1 && i < modals.length; i++) {
            var r = modals[i].getBoundingClientRect();
            var hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
            var modal = hit && hit.closest(MODAL);
            if (modal) return modal;
        }
        return modals.length ? modals[modals.length - 1] : null;
    }

    /** Where the root has to be in the DOM. A modal dialog makes everything outside of it inert, and
     *  an automatic popover closes at a click outside of it. */
    function containerFor(target) {
        var modal = topModal();
        var popover = CAN_POP ? target.closest(":popover-open") : null;
        if (popover && (!modal || modal.contains(popover))) return popover;
        return modal || document.body || document.documentElement;
    }

    /** Put the root into its container and on top of the top layer, where dialogs, popovers and
     *  fullscreen elements are. The order there is the order of opening. */
    function attach(item, target) {
        var root = item.root;
        var container = containerFor(target);
        var moved = root.parentNode !== container;
        if (!moved && !item.covered) return;

        var focused = root.contains(document.activeElement) ? document.activeElement : null;
        item.covered = false;
        if (moved) container.appendChild(root);
        if (CAN_POP) {
            try {
                if (root.matches(":popover-open")) root.hidePopover();
                // With a source, Tab goes from the target to the buttons of its card.
                root.showPopover(target instanceof HTMLElement ? { source: target } : {});
            } catch (e) {
                // Not in the top layer then; the z-index still applies.
            }
        }
        if (focused) focused.focus({ preventScroll: true });
    }

    /** Position one item's ring(s) and card against their live target rects. Returns false when no
     *  target is visible any more, so the caller can drop it. */
    function place(item) {
        var anchor = firstVisible(item.targets, 1)[0];
        if (!anchor) return false;
        attach(item, anchor);

        // The root covers the viewport. Its own rect takes a CSS zoom or transform around it out.
        var view = item.root.getBoundingClientRect();
        var width = item.root.offsetWidth;
        var height = item.root.offsetHeight;
        var scale = width ? view.width / width : 1;

        for (var i = 0; i < item.targets.length; i++) {
            var visible = isVisible(item.targets[i]);
            setStyle(item.rings[i], { display: visible ? "block" : "none" });
            if (!visible) continue;
            var r = item.targets[i].getBoundingClientRect();
            setStyle(item.rings[i], {
                left: (r.left - view.left) / scale - 3 + "px",
                top: (r.top - view.top) / scale - 3 + "px",
                width: r.width / scale + 6 + "px",
                height: r.height / scale + 6 + "px",
            });
        }

        if (item.card) {
            var rect = anchor.getBoundingClientRect();
            var above = (rect.top - view.top) / scale - GAP - item.card.offsetHeight;
            var lowest = height - item.card.offsetHeight - EDGE;

            // Below by default; flip above when the viewport is too short underneath.
            var top = (rect.bottom - view.top) / scale + GAP;
            if (top > lowest && above > EDGE) top = above;
            var left = Math.min((rect.left - view.left) / scale, width - item.card.offsetWidth - EDGE);

            setStyle(item.card, {
                left: Math.max(EDGE, left) + "px",
                top: Math.max(EDGE, Math.min(top, lowest)) + "px",
            });
        }
        return true;
    }

    // ---- While something is highlighted ----------------------------------------------------------

    function reflow() {
        items.slice().forEach(function (item) {
            if (!place(item)) remove(item);
        });
        syncListeners();
    }

    function scheduleReflow() {
        if (rafPending) return;
        rafPending = true;
        requestAnimationFrame(function () {
            rafPending = false;
            reflow();
        });
    }

    function poll() {
        items.forEach(announce);
        reflow();
    }

    /** A dialog, popover or fullscreen element that opens is above the overlay: open it again. */
    function onTopLayer(e) {
        var el = e.target;
        if (e.type === "toggle" && el.matches) {
            if (el.hasAttribute(MARK)) return;
            if (e.newState !== "open" || !el.matches("dialog, [popover]")) return scheduleReflow();
        }
        items.forEach(function (item) {
            item.covered = true;
        });
        scheduleReflow();
    }

    function consume(e) {
        e.preventDefault();
        e.stopImmediatePropagation();
    }

    /** Escape closes the callouts and nothing else: the app would close its own dialog with it. */
    function onKeyDown(e) {
        if (e.key !== "Escape" || e.isComposing || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey) return;
        clear();
        consume(e);
        window.addEventListener("keydown", onEscapeRest, true);
        window.addEventListener("keyup", onEscapeRest, true);
    }

    /** The repeats and the release of the same key press. */
    function onEscapeRest(e) {
        var rest = e.key === "Escape" && (e.type === "keyup" || e.repeat);
        if (rest) consume(e);
        if (rest && e.type === "keydown") return;
        window.removeEventListener("keydown", onEscapeRest, true);
        window.removeEventListener("keyup", onEscapeRest, true);
    }

    // Inline styles do not reach `::backdrop`, and a page can color the backdrop of everything.
    var backdropSheet = null;

    function guardBackdrop(on) {
        if (!CAN_POP) return;
        try {
            if (!backdropSheet) {
                backdropSheet = new CSSStyleSheet();
                backdropSheet.replaceSync("[" + MARK + "]::backdrop { display: none !important; }");
            }
            var sheets = Array.prototype.filter.call(document.adoptedStyleSheets, function (sheet) {
                return sheet !== backdropSheet;
            });
            document.adoptedStyleSheets = on ? sheets.concat(backdropSheet) : sheets;
        } catch (e) {
            // No adopted style sheets: a page that colors every backdrop colors this one too.
        }
    }

    /** Listeners, the poll and the style sheet exist only while something is highlighted. */
    function syncListeners() {
        var on = items.length > 0;
        if (on === (pollTimer !== null)) return;
        var change = on ? "addEventListener" : "removeEventListener";
        window[change]("scroll", scheduleReflow, true);
        window[change]("resize", scheduleReflow, true);
        window[change]("keydown", onKeyDown, true);
        window[change]("toggle", onTopLayer, true);
        window[change]("fullscreenchange", onTopLayer, true);
        guardBackdrop(on);
        if (on) {
            // Covers layout shifts a scroll/resize event never reports (React re-renders,
            // splitter drags, tab switches) without the cost of a MutationObserver.
            pollTimer = setInterval(poll, POLL_MS);
        } else {
            clearInterval(pollTimer);
            pollTimer = null;
        }
    }

    /** Returns 1 when the item was still there: a focus or blur handler of the page can have cleared it. */
    function remove(item) {
        var index = items.indexOf(item);
        if (index < 0) return 0;
        items.splice(index, 1);
        var hadFocus = item.root.contains(document.activeElement);
        item.root.remove();
        item.revealed.forEach(release);
        // The user was on a button of the card: back to where they came from.
        if (hadFocus && item.focusBefore) item.focusBefore.focus({ preventScroll: true });
        return 1;
    }

    function clearPrevious(id) {
        try {
            return (previous && previous.clear(id)) || 0;
        } catch (e) {
            return 0;
        }
    }

    function clear(id) {
        var removed = clearPrevious(id);
        items.slice().forEach(function (item) {
            if (id === undefined || id === null || item.id === id) removed += remove(item);
        });
        syncListeners();
        return removed;
    }

    function show(options) {
        var opts = options || {};
        var selector = opts.selector;
        // With the version, because an older copy counts its own.
        var id = opts.id || "h" + VERSION + "-" + ++seq;

        if (typeof selector !== "string" || !selector) {
            return { id: id, found: false, count: 0, selector: selector || null,
                error: "selector must be a non-empty CSS selector string" };
        }

        // Replace rather than stack when the caller reuses an id.
        clear(id);

        var limit = opts.all ? MAX_RINGS : 1;
        var matches;
        var targets;
        try {
            matches = query(selector);
            targets = firstVisible(matches, limit);
            if (!targets.length && opts.reveal) {
                var hidden = query(opts.reveal.selector);
                for (var i = 0; i < hidden.length && targets.length < limit; i++) {
                    if (isVisible(hidden[i]) || reveal(hidden[i], opts.reveal.display)) targets.push(hidden[i]);
                }
            }
        } catch (e) {
            return { id: id, found: false, count: 0, selector: selector,
                error: "invalid CSS selector: " + e.message };
        }

        if (!targets.length) {
            if (!matches.length) return { id: id, found: false, count: 0, selector: selector };
            return { id: id, found: true, count: matches.length, highlighted: 0, selector: selector,
                reason: "Nothing was drawn: the element exists, but it is hidden or has no size now. "
                    + "Open the part of the screen that shows it, then highlight it again." };
        }

        var item = { id: id, targets: targets, root: makeRoot(), rings: [], card: null, status: null,
            message: "", checks: 0, revealed: [], covered: false, focusBefore: null };

        for (var j = 0; j < targets.length; j++) {
            var record = revealOf(targets[j]);
            if (record) {
                record.users++;
                item.revealed.push(record);
            }
            item.rings.push(item.root.appendChild(makeRing()));
        }
        if (opts.text || opts.title || opts.buttons !== undefined) {
            item.card = item.root.appendChild(makeCard(item, opts.title, opts.text, opts.buttons, opts.onButton));
        }
        describe(item, opts.title, opts.text);
        item.root.addEventListener("focusin", function (e) {
            if (e.relatedTarget && !item.root.contains(e.relatedTarget)) item.focusBefore = e.relatedTarget;
        });

        items.push(item);

        if (opts.scroll !== false) {
            try {
                targets[0].scrollIntoView({ block: "nearest", inline: "nearest" });
            } catch (e) {
                /* older engines: ignore */
            }
        }

        place(item);
        syncListeners();

        return {
            id: id,
            found: true,
            count: matches.length || targets.length,
            highlighted: targets.length,
            selector: selector,
        };
    }

    function showMany(list) {
        var out = [];
        var arr = list || [];
        for (var i = 0; i < arr.length; i++) out.push(show(arr[i]));
        return out;
    }

    window.__aiVisionHighlight = {
        version: VERSION,
        show: show,
        showMany: showMany,
        clear: clear,
        isVisible: isVisible,
    };
})();
}
