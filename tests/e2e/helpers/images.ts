// Small receipt JPEG fixtures, generated per call (random block pattern + label) so every test run has new
// files: the duplicate checks (same file hash, near-same picture) only fire when a test means them to.
import sharp from "sharp";
import { randomBytes } from "node:crypto";

export interface Fixture {
  name: string;
  mimeType: string;
  buffer: Buffer;
}

export async function receiptJpeg(label: string): Promise<Fixture> {
  const W = 240, H = 320, G = 8;
  const bits = randomBytes(G * G);
  const cells: string[] = [];
  for (let y = 0; y < G; y++)
    for (let x = 0; x < G; x++) {
      const v = bits[y * G + x];
      cells.push(`<rect x="${(x * W) / G}" y="${(y * H) / G}" width="${W / G}" height="${H / G}" fill="rgb(${v},${255 - v},${(v * 7) % 256})"/>`);
    }
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${cells.join("")}
    <rect x="20" y="130" width="200" height="60" fill="#fff"/><text x="30" y="170" font-size="24" fill="#000">${label.replace(/[<&]/g, "")}</text></svg>`;
  const buffer = await sharp(Buffer.from(svg)).jpeg({ quality: 85 }).toBuffer();
  return { name: `${label.replace(/\W+/g, "-")}.jpg`, mimeType: "image/jpeg", buffer };
}
