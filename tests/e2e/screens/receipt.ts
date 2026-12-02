// A realistic-looking receipt photo (paper on a dark table) for the guide screenshots.
import sharp from "sharp";
import type { Fixture } from "../helpers/images";

export async function realisticReceipt(o: { store: string; date: string; lines: [string, string][]; total: string }): Promise<Fixture> {
  const W = 900;
  const H = 1400;
  const rows = o.lines
    .map(([a, b], i) => `<text x="170" y="${560 + i * 56}" font-size="34">${a}</text><text x="730" y="${560 + i * 56}" font-size="34" text-anchor="end">${b}</text>`)
    .join("");
  const ty = 560 + o.lines.length * 56 + 60;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="100%" height="100%" fill="#3b3a36"/>
  <rect x="120" y="140" width="660" height="${ty + 260 - 140}" fill="#fbfaf5" transform="rotate(-2 450 700)"/>
  <g font-family="DejaVu Sans Mono, monospace" fill="#222" transform="rotate(-2 450 700)">
    <text x="450" y="270" font-size="54" text-anchor="middle" font-weight="bold">${o.store}</text>
    <text x="450" y="330" font-size="30" text-anchor="middle">LOS ANGELES, CA</text>
    <text x="450" y="420" font-size="32" text-anchor="middle">${o.date}  14:32</text>
    <line x1="170" y1="480" x2="730" y2="480" stroke="#555" stroke-dasharray="8 6" stroke-width="3"/>
    ${rows}
    <line x1="170" y1="${ty - 50}" x2="730" y2="${ty - 50}" stroke="#555" stroke-dasharray="8 6" stroke-width="3"/>
    <text x="170" y="${ty}" font-size="42" font-weight="bold">TOTAL</text><text x="730" y="${ty}" font-size="42" font-weight="bold" text-anchor="end">$${o.total}</text>
    <text x="450" y="${ty + 120}" font-size="28" text-anchor="middle">THANK YOU</text>
  </g></svg>`;
  const buffer = await sharp(Buffer.from(svg)).jpeg({ quality: 88 }).toBuffer();
  return { name: "receipt.jpg", mimeType: "image/jpeg", buffer };
}
