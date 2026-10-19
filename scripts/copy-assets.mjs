/**
 * Copy non-TypeScript assets into dist/ after tsc.
 *
 * tsc emits JavaScript only, so the dashboard HTML would be missing from a
 * production build and `node dist/index.js` would fail to serve it.
 */
import { cpSync, mkdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dest = join(root, "dist", "server", "views");
mkdirSync(dest, { recursive: true });
cpSync(join(root, "src", "server", "views"), dest, { recursive: true });
console.log(`Copied dashboard assets to ${dest}`);
