type Pixels = { data: Uint8Array | Uint8ClampedArray; width: number; height: number };

function paperLuminance(data: Pixels["data"], at: number): number {
  const alpha = data[at + 3] / 255;
  const luminance = (data[at] * 299 + data[at + 1] * 587 + data[at + 2] * 114) / 1000;
  return luminance * alpha + 255 * (1 - alpha);
}

/** Estimate local paper brightness, then write opaque black or white pixels in place. */
export function binarizeSignaturePhoto({ data, width, height }: Pixels): void {
  const tile = 32;
  const columns = Math.ceil(width / tile);
  const rows = Math.ceil(height / tile);
  const paper = new Uint8Array(columns * rows);
  const bins = new Uint16Array(256);

  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < columns; col++) {
      const xEnd = Math.min((col + 1) * tile, width);
      const yEnd = Math.min((row + 1) * tile, height);
      bins.fill(0);
      let samples = 0;
      for (let y = row * tile; y < yEnd; y += 2) {
        for (let x = col * tile; x < xEnd; x += 2) {
          bins[Math.round(paperLuminance(data, (y * width + x) * 4))]++;
          samples++;
        }
      }
      const rank = Math.ceil(samples * 0.8);
      let count = 0;
      let level = 0;
      for (; level < 255; level++) {
        count += bins[level];
        if (count >= rank) break;
      }
      paper[row * columns + col] = Math.max(110, level);
    }
  }

  const position = (index: number, count: number) => Math.max(0, Math.min(count - 1, index / tile - 0.5));
  const xBlend = Array.from({ length: width }, (_, x) => {
    const pos = position(x, columns);
    const left = Math.floor(pos);
    return { left, right: Math.min(left + 1, columns - 1), fraction: pos - left };
  });
  for (let y = 0; y < height; y++) {
    const pos = position(y, rows);
    const row = Math.floor(pos);
    const top = row * columns;
    const bottom = Math.min(row + 1, rows - 1) * columns;
    const fy = pos - row;
    for (let x = 0; x < width; x++) {
      const { left, right, fraction } = xBlend[x];
      const upper = paper[top + left] + (paper[top + right] - paper[top + left]) * fraction;
      const lower = paper[bottom + left] + (paper[bottom + right] - paper[bottom + left]) * fraction;
      const background = upper + (lower - upper) * fy;
      const at = (y * width + x) * 4;
      const binary = paperLuminance(data, at) < background * (168 / 255) ? 0 : 255;
      data[at] = data[at + 1] = data[at + 2] = binary;
      data[at + 3] = 255;
    }
  }
}
