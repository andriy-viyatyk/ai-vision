import { runHighlightOverlay } from "./highlight-overlay.generated.js";
import type { IAiElementRevealRequest, IAiHighlightApi, IAiHighlightOptions, IAiHighlightResult } from "./types.js";

declare global {
    interface Window {
        __aiVisionHighlight?: IAiHighlightApi;
    }
}

/** Install the overlay in this page and return its API. A copy of the same or a newer version that is already there is
 *  used; an older one is replaced. Draws nothing. */
export function installHighlightOverlay(): IAiHighlightApi {
    if (typeof window === "undefined" || typeof document === "undefined") {
        throw new Error("The highlight overlay requires a browser document.");
    }
    runHighlightOverlay();
    const installed = window.__aiVisionHighlight;
    if (!installed) throw new Error("The highlight overlay did not install.");
    return installed;
}

export function highlightElement(
    selector: string,
    message?: string,
    options: IAiHighlightOptions = {},
    reveal?: IAiElementRevealRequest,
): Promise<IAiHighlightResult> {
    const overlay = installHighlightOverlay();
    return Promise.resolve(overlay.show({
        ...options,
        selector,
        ...(message !== undefined ? { text: message } : {}),
        ...(reveal !== undefined ? { reveal } : {}),
    }));
}
