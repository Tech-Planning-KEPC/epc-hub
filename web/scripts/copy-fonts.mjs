// Copies the Pretendard Variable dynamic-subset font (CSS + woff2) from the `pretendard` package into
// public/fonts/pretendard so it is served from our own Hosting (design 8.3.2, 10.3: no external font servers).
// Runs before `npm run dev`/`npm run build`. The copied files are committed too, because deploy.sh and
// e2e-build-web.sh call vite directly (no prebuild hook).
import { createRequire } from "node:module";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "public", "fonts", "pretendard");
const require = createRequire(import.meta.url);
const pkg = dirname(require.resolve("pretendard/package.json"));
const src = join(pkg, "dist", "web", "variable");

mkdirSync(out, { recursive: true });
const css = readFileSync(join(src, "pretendardvariable-dynamic-subset.css"), "utf8");
if (!css.includes("font-display: swap")) throw new Error("pretendard CSS no longer uses font-display: swap");
writeFileSync(join(out, "pretendardvariable-dynamic-subset.css"), css);
cpSync(join(src, "woff2-dynamic-subset"), join(out, "woff2-dynamic-subset"), { recursive: true });
const license = join(pkg, "dist", "LICENSE.txt");
if (existsSync(license)) cpSync(license, join(out, "LICENSE.txt"));
console.log(`copy-fonts: Pretendard -> ${out}`);
