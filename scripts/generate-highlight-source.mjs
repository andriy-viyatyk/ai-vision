import { readFile, writeFile } from "node:fs/promises";

// Two forms of `ui-highlight.js`: its text, for another realm, and a function of the module, for the page
// that imports it. The function holds the file as it is.
const file = await readFile(new URL("../src/dom/ui-highlight.js", import.meta.url), "utf8");
const source = file.replaceAll("\r\n", "\n");
if (/[^\x00-\x7f]/.test(source)) throw new Error("ui-highlight.js has to be ASCII: see its header.");

await writeFile(
  new URL("../src/dom/highlight-source.generated.ts", import.meta.url),
  `export const highlightOverlaySource: string = ${JSON.stringify(source)};\n`,
  "utf8",
);
await writeFile(
  new URL("../src/dom/highlight-overlay.generated.ts", import.meta.url),
  `// @ts-nocheck\nexport function runHighlightOverlay(): void {\n${source}}\n`,
  "utf8",
);
