import { readFile, writeFile } from "node:fs/promises";

// `AI_VISION_VERSION` comes from the manifest. The build runs this, and so does `npm version`, after
// it changed the manifest and before it commits (the `version` script in package.json).
const manifestUrl = new URL("../package.json", import.meta.url);
const generatedUrl = new URL("../src/core/version.generated.ts", import.meta.url);
const { version } = JSON.parse(await readFile(manifestUrl, "utf8"));
await writeFile(
  generatedUrl,
  `export const AI_VISION_VERSION = ${JSON.stringify(version)} as const;\n`,
  "utf8",
);
