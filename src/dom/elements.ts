import { installHighlightOverlay } from "./highlight.js";
import type { CreateElementsOptions, IAiElementRevealRequest, IAiHighlightOptions, IAiHighlightResult } from "./types.js";
import type { IAiElement, IAiElementDeclaration, IAiMember } from "../core/types.js";

interface IProvidedValue {
    readonly value: unknown;
}

type HighlightElement = (
    selector: string,
    message?: string,
    options?: IAiHighlightOptions,
    reveal?: IAiElementRevealRequest,
) => Promise<IAiHighlightResult>;


function splitSelectorList(selector: string): string[] {
    const selectors: string[] = [];
    let start = 0;
    let parentheses = 0;
    let brackets = 0;
    let quote: string | undefined;
    let escaped = false;

    for (let index = 0; index < selector.length; index++) {
        const character = selector[index];
        if (escaped) {
            escaped = false;
            continue;
        }
        if (character === "\\") {
            escaped = true;
            continue;
        }
        if (quote) {
            if (character === quote) quote = undefined;
            continue;
        }
        if (character === '"' || character === "'") {
            quote = character;
            continue;
        }
        if (character === "(") parentheses++;
        else if (character === ")") parentheses = Math.max(0, parentheses - 1);
        else if (character === "[") brackets++;
        else if (character === "]") brackets = Math.max(0, brackets - 1);
        else if (character === "," && parentheses === 0 && brackets === 0) {
            selectors.push(selector.slice(start, index).trim());
            start = index + 1;
        }
    }

    selectors.push(selector.slice(start).trim());
    return selectors.filter(Boolean);
}

function scopeSelector(
    selector: string,
    declarationName: string,
    options: CreateElementsOptions,
): string {
    if (!options.scopeSelector) return selector;
    const root = options.scopeRootNames?.includes(declarationName) ?? false;
    const separator = root ? "" : " ";
    return splitSelectorList(selector)
        .map((branch) => `${options.scopeSelector}${separator}${branch}`)
        .join(", ");
}

function resolvedSelector(
    declaration: IAiElementDeclaration,
    options: CreateElementsOptions,
): string {
    const selector = declaration.selector ?? `[data-name="${declaration.name}"]`;
    return scopeSelector(selector, declaration.name, options);
}

function resolvedReveal(
    declaration: IAiElementDeclaration,
    options: CreateElementsOptions,
): IAiElementRevealRequest | undefined {
    if (!declaration.reveal) return undefined;
    return {
        selector: scopeSelector(declaration.reveal.selector, declaration.name, options),
        display: declaration.reveal.display,
    };
}

function validateDeclarations(declarations: readonly IAiElementDeclaration[]): void {
    const names = new Set<string>();
    for (const declaration of declarations) {
        if (!declaration.name || declaration.name.includes("\"") || declaration.name.includes("\\")) {
            throw new Error(`Invalid AiVision element name ${JSON.stringify(declaration.name)}.`);
        }
        if (names.has(declaration.name)) {
            throw new Error(`Duplicate AiVision element name ${JSON.stringify(declaration.name)}.`);
        }
        names.add(declaration.name);
    }
}

function isVisible(selector: string): boolean {
    if (typeof document === "undefined") return false;
    try {
        const overlay = installHighlightOverlay();
        return Array.from(document.querySelectorAll(selector)).some(element => overlay.isVisible(element));
    } catch {
        return false;
    }
}

export function createElements(
    declarations: readonly IAiElementDeclaration[],
    highlightElement: HighlightElement,
    options: CreateElementsOptions = {},
): {
    readonly members: readonly IAiMember[];
    provide(name: string): IProvidedValue | undefined;
} {
    validateDeclarations(declarations);

    const declarationsByName = new Map(declarations.map(declaration => [declaration.name, declaration]));
    const members: readonly IAiMember[] = [
        { name: "elements", kind: "property", summary: "Curated controls of this surface, with live visibility.", help: "Each entry has name, purpose, where, a resolved CSS selector and visible. Use a name with highlight() to point the user at the control." },
        { name: "highlight", kind: "method", signature: "highlight(name, message?)", summary: "Point the user at one curated control by name.", help: "Draws an overlay with an optional message and returns as soon as it is drawn; the user dismisses it." },
    ];

    const provide = (name: string): IProvidedValue | undefined => {
        if (name === "elements") {
            const elements: IAiElement[] = declarations.map(declaration => {
                const selector = resolvedSelector(declaration, options);
                return {
                    name: declaration.name,
                    purpose: declaration.purpose,
                    ...(declaration.where !== undefined ? { where: declaration.where } : {}),
                    selector,
                    visible: isVisible(selector),
                };
            });
            return { value: elements };
        }

        if (name === "highlight") {
            return {
                value: (elementName: string, message?: string): Promise<IAiHighlightResult> => {
                    const declaration = declarationsByName.get(elementName);
                    if (!declaration) {
                        const customError = options.unknownNameError?.(elementName, declarations);
                        if (customError) throw new Error(customError);
                        const validNames = declarations.map(item => item.name).join(", ") || "(none)";
                        const itemLabel = options.itemLabel ?? "AiVision element";
                        const validNamesLabel = options.validNamesLabel ?? "Valid element names";
                        throw new Error(`Unknown ${itemLabel} ${JSON.stringify(elementName)}. ${validNamesLabel}: ${validNames}.`);
                    }
                    const selector = resolvedSelector(declaration, options);
                    const reveal = resolvedReveal(declaration, options);
                    return Promise.resolve(options.beforeHighlight?.(selector))
                        .then(() => highlightElement(selector, message, options.highlightOptions, reveal));
                },
            };
        }

        return undefined;
    };

    return { members, provide };
}


