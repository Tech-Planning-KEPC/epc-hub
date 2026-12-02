// Builds the square church mark and favicons from the horizontal logo (design 8.0).
// The symbol is the opaque area left of the first fully transparent column gap; it is trimmed, centered
// on a transparent square with a small margin, and resized. Run by hand when the logo changes:
//   node web/scripts/make-brand.mjs   (uses `sharp` from the repo root node_modules)
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const sharp = require("sharp");
const brand = join(dirname(fileURLToPath(import.meta.url)), "..", "public", "brand");
const logo = join(brand, "church-logo.png");

const { data, info } = await sharp(logo).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const { width: w, height: h } = info;
const opaque = (x, y) => data[(y * w + x) * 4 + 3] > 20;
const colHas = (x) => { for (let y = 0; y < h; y++) if (opaque(x, y)) return true; return false; };

// Symbol = first run of non-empty columns, ended by a gap of at least 8 empty columns.
let left = 0;
while (left < w && !colHas(left)) left++;
let right = left, empty = 0;
for (let x = left; x < w; x++) {
  if (colHas(x)) { right = x; empty = 0; } else if (++empty >= 8) break;
}
let top = h, bottom = -1;
for (let y = 0; y < h; y++) for (let x = left; x <= right; x++) if (opaque(x, y)) { top = Math.min(top, y); bottom = Math.max(bottom, y); }
const cw = right - left + 1, ch = bottom - top + 1;
const side = Math.ceil(Math.max(cw, ch) * 1.08); // ~4% margin each side
const symbol = await sharp(logo).extract({ left, top, width: cw, height: ch }).png().toBuffer();
const square = await sharp({ create: { width: side, height: side, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
  .composite([{ input: symbol, left: Math.floor((side - cw) / 2), top: Math.floor((side - ch) / 2) }])
  .png().toBuffer();
console.log(`symbol x ${left}-${right}, y ${top}-${bottom} -> ${side}px square`);

const out = async (name, size, bg) => {
  let img = sharp(square).resize(size, size, { fit: "contain", background: { r: 0, g: 0, b: 0, alpha: 0 } });
  if (bg) {
    // apple-touch-icon: iOS shows transparency as black, so put the mark on white with padding.
    const inner = Math.round(size * 0.8);
    const mark = await sharp(square).resize(inner, inner).png().toBuffer();
    img = sharp({ create: { width: size, height: size, channels: 4, background: bg } })
      .composite([{ input: mark, left: Math.floor((size - inner) / 2), top: Math.floor((size - inner) / 2) }]);
  }
  await img.png({ compressionLevel: 9 }).toFile(join(brand, name));
  console.log(`wrote ${name}`);
};
await out("church-mark.png", 128);
await out("favicon-32.png", 32);
await out("apple-touch-icon.png", 180, { r: 255, g: 255, b: 255, alpha: 1 });
