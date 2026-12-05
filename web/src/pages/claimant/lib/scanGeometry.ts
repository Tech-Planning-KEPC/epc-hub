// Document-scan math for the in-page receipt scanner, phase 1 (design.md 8.1 영수증 스캔, Q40):
// find the receipt's four corners in a photo, and warp the quadrilateral into an upright rectangle.
// Pure functions over plain arrays (no DOM), so they are unit-tested and can run in a worker later.
//
// Corner detection (lightweight, no OpenCV): on a small greyscale copy, blur, Otsu threshold (the receipt is
// brighter than the dark background the guidance asks for), keep the largest bright connected component, take
// its convex hull and pick the 4 hull points enclosing the largest area. Fails (null) when no plausible
// receipt-shaped region is found; the caller then uses the whole photo.

export interface Pt {
  x: number;
  y: number;
}
/** Corners in order: top-left, top-right, bottom-right, bottom-left. */
export type Quad = [Pt, Pt, Pt, Pt];

function rectangleQuad(left: number, top: number, right: number, bottom: number): Quad {
  return [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }];
}

export const fullQuad = (w: number, h: number): Quad => rectangleQuad(0, 0, w, h);

/** Axis-aligned crop that retains all four detected paper corners. */
export function enclosingRectangle(corners: Quad): Quad {
  const xs = corners.map(({ x }) => x);
  const ys = corners.map(({ y }) => y);
  return rectangleQuad(Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys));
}

/** Resize a rectangular crop while anchoring the opposite corner. Stops at the image edge or minimum size. */
export function resizeRectangle(crop: Quad, handle: number, target: Pt, width: number, height: number): Quad {
  const opposite = crop[(handle + 2) % 4];
  const point = clampPt(target, width, height);
  const minWidth = Math.min(Math.ceil(width * 0.05), crop[2].x - crop[0].x);
  const minHeight = Math.min(Math.ceil(height * 0.05), crop[2].y - crop[0].y);
  const left = handle === 0 || handle === 3;
  const top = handle === 0 || handle === 1;
  const x = left ? Math.min(point.x, opposite.x - minWidth) : Math.max(point.x, opposite.x + minWidth);
  const y = top ? Math.min(point.y, opposite.y - minHeight) : Math.max(point.y, opposite.y + minHeight);
  return rectangleQuad(left ? x : opposite.x, top ? y : opposite.y, left ? opposite.x : x, top ? opposite.y : y);
}

export const dist = (a: Pt, b: Pt) => Math.hypot(a.x - b.x, a.y - b.y);

/** Signed area (shoelace); positive for clockwise order in screen coordinates (y down). */
export function polygonArea(p: Pt[]): number {
  let s = 0;
  for (let i = 0; i < p.length; i++) {
    const a = p[i];
    const b = p[(i + 1) % p.length];
    s += a.x * b.y - b.x * a.y;
  }
  return s / 2;
}

/** Order 4 points as TL, TR, BR, BL (by angle around the centroid, starting from the top-left-most). */
export function orderCorners(pts: Pt[]): Quad {
  const c = { x: pts.reduce((s, p) => s + p.x, 0) / pts.length, y: pts.reduce((s, p) => s + p.y, 0) / pts.length };
  const sorted = [...pts].sort((a, b) => Math.atan2(a.y - c.y, a.x - c.x) - Math.atan2(b.y - c.y, b.x - c.x));
  // atan2 order with y down = clockwise on screen; rotate so the point with the smallest x+y comes first.
  let start = 0;
  for (let i = 1; i < 4; i++) if (sorted[i].x + sorted[i].y < sorted[start].x + sorted[start].y) start = i;
  return [0, 1, 2, 3].map((i) => sorted[(start + i) % 4]) as Quad;
}

/** A quad is usable when it is convex and not degenerate. */
export function isConvexQuad(q: Quad): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-9) return false;
    const s = Math.sign(cross);
    if (sign && s !== sign) return false;
    sign = s;
  }
  return true;
}

/** Solve A x = b (n x n) by Gaussian elimination with partial pivoting. Returns null when singular. */
export function solveLinear(A: number[][], b: number[]): number[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[piv][col])) piv = r;
    if (Math.abs(M[piv][col]) < 1e-12) return null;
    [M[col], M[piv]] = [M[piv], M[col]];
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const f = M[r][col] / M[col][col];
      if (f === 0) continue;
      for (let k = col; k <= n; k++) M[r][k] -= f * M[col][k];
    }
  }
  return M.map((row, i) => row[n] / row[i]);
}

/** 3x3 homography (row-major, h33 = 1) mapping each src[i] to dst[i]. */
export function homography(src: Pt[], dst: Pt[]): number[] | null {
  const A: number[][] = [];
  const b: number[] = [];
  for (let i = 0; i < 4; i++) {
    const { x, y } = src[i];
    const { x: u, y: v } = dst[i];
    A.push([x, y, 1, 0, 0, 0, -u * x, -u * y]);
    b.push(u);
    A.push([0, 0, 0, x, y, 1, -v * x, -v * y]);
    b.push(v);
  }
  const h = solveLinear(A, b);
  return h ? [...h, 1] : null;
}

export function applyHomography(H: number[], p: Pt): Pt {
  const w = H[6] * p.x + H[7] * p.y + H[8];
  return { x: (H[0] * p.x + H[1] * p.y + H[2]) / w, y: (H[3] * p.x + H[4] * p.y + H[5]) / w };
}

/** Output rectangle size for a quad: the longer of opposite edges, capped like the upload (short/long side). */
export function quadOutputSize(q: Quad, caps = { short: 1600, long: 4800 }): { width: number; height: number } {
  const w = Math.max(dist(q[0], q[1]), dist(q[3], q[2]));
  const h = Math.max(dist(q[0], q[3]), dist(q[1], q[2]));
  const scale = Math.min(1, caps.short / Math.max(1, Math.min(w, h)), caps.long / Math.max(1, Math.max(w, h)));
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}

/**
 * Perspective warp: for every output pixel, map back into the source quad and sample bilinearly.
 * src: RGBA pixels (width sw, height sh). Returns RGBA pixels of size dw x dh.
 */
export function warpQuad(src: Uint8ClampedArray, sw: number, sh: number, q: Quad, dw: number, dh: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(dw * dh * 4);
  // Map output pixel centres (0.5 .. dw-0.5) onto the quad corners.
  const H = homography(
    [
      { x: 0, y: 0 },
      { x: dw, y: 0 },
      { x: dw, y: dh },
      { x: 0, y: dh },
    ],
    q,
  );
  if (!H) return out;
  const maxX = sw - 1;
  const maxY = sh - 1;
  for (let y = 0; y < dh; y++) {
    const py = y + 0.5;
    for (let x = 0; x < dw; x++) {
      const px = x + 0.5;
      const w = H[6] * px + H[7] * py + H[8];
      let sx = (H[0] * px + H[1] * py + H[2]) / w - 0.5;
      let sy = (H[3] * px + H[4] * py + H[5]) / w - 0.5;
      if (sx < 0) sx = 0;
      else if (sx > maxX) sx = maxX;
      if (sy < 0) sy = 0;
      else if (sy > maxY) sy = maxY;
      const x0 = Math.floor(sx);
      const y0 = Math.floor(sy);
      const x1 = x0 < maxX ? x0 + 1 : x0;
      const y1 = y0 < maxY ? y0 + 1 : y0;
      const fx = sx - x0;
      const fy = sy - y0;
      const i00 = (y0 * sw + x0) * 4;
      const i10 = (y0 * sw + x1) * 4;
      const i01 = (y1 * sw + x0) * 4;
      const i11 = (y1 * sw + x1) * 4;
      const o = (y * dw + x) * 4;
      for (let c = 0; c < 3; c++) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * fx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * fx;
        out[o + c] = top + (bot - top) * fy;
      }
      out[o + 3] = 255;
    }
  }
  return out;
}

/** Luma of RGBA pixels (BT.601). */
export function toGray(rgba: Uint8ClampedArray, w: number, h: number): Uint8Array {
  const g = new Uint8Array(w * h);
  for (let i = 0, j = 0; j < g.length; i += 4, j++) g[j] = (rgba[i] * 299 + rgba[i + 1] * 587 + rgba[i + 2] * 114) / 1000;
  return g;
}

function boxBlur(g: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(g.length);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let s = 0;
      let n = 0;
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y + dy;
        if (yy < 0 || yy >= h) continue;
        for (let dx = -1; dx <= 1; dx++) {
          const xx = x + dx;
          if (xx < 0 || xx >= w) continue;
          s += g[yy * w + xx];
          n++;
        }
      }
      out[y * w + x] = s / n;
    }
  }
  return out;
}

export function otsuThreshold(g: Uint8Array): number {
  const hist = new Array<number>(256).fill(0);
  for (const v of g) hist[v]++;
  const total = g.length;
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];
  let sumB = 0;
  let wB = 0;
  let best = 0;
  let thr = 127;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (!wB) continue;
    const wF = total - wB;
    if (!wF) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sum - sumB) / wF;
    const between = wB * wF * (mB - mF) * (mB - mF);
    if (between > best) {
      best = between;
      thr = t;
    }
  }
  return thr;
}

/** Largest 4-connected component of `mask` (1 = foreground). Returns its pixel indices' boundary points + size. */
function largestComponent(mask: Uint8Array, w: number, h: number): { size: number; boundary: Pt[] } {
  const label = new Int32Array(w * h);
  let bestSize = 0;
  let bestLabel = 0;
  let next = 1;
  const stack: number[] = [];
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i] || label[i]) continue;
    let size = 0;
    label[i] = next;
    stack.push(i);
    while (stack.length) {
      const p = stack.pop()!;
      size++;
      const x = p % w;
      const y = (p - x) / w;
      if (x > 0 && mask[p - 1] && !label[p - 1]) (label[p - 1] = next), stack.push(p - 1);
      if (x < w - 1 && mask[p + 1] && !label[p + 1]) (label[p + 1] = next), stack.push(p + 1);
      if (y > 0 && mask[p - w] && !label[p - w]) (label[p - w] = next), stack.push(p - w);
      if (y < h - 1 && mask[p + w] && !label[p + w]) (label[p + w] = next), stack.push(p + w);
    }
    if (size > bestSize) {
      bestSize = size;
      bestLabel = next;
    }
    next++;
  }
  const boundary: Pt[] = [];
  if (!bestLabel) return { size: 0, boundary };
  // Per row, the leftmost and rightmost pixel of the component are enough for the convex hull.
  for (let y = 0; y < h; y++) {
    let lo = -1;
    let hi = -1;
    for (let x = 0; x < w; x++) {
      if (label[y * w + x] === bestLabel) {
        if (lo < 0) lo = x;
        hi = x;
      }
    }
    if (lo >= 0) {
      boundary.push({ x: lo, y });
      if (hi !== lo) boundary.push({ x: hi + 1, y });
    }
  }
  return { size: bestSize, boundary };
}

/** Convex hull (monotone chain), clockwise on screen. */
export function convexHull(points: Pt[]): Pt[] {
  const p = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  if (p.length < 3) return p;
  const cross = (o: Pt, a: Pt, b: Pt) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Pt[] = [];
  for (const q of p) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], q) <= 0) lower.pop();
    lower.push(q);
  }
  const upper: Pt[] = [];
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], q) <= 0) upper.pop();
    upper.push(q);
  }
  return lower.slice(0, -1).concat(upper.slice(0, -1));
}

/** The 4 hull vertices enclosing the largest area (hull thinned to at most `maxPts` points first). */
export function largestQuad(hull: Pt[], maxPts = 36): Quad | null {
  if (hull.length < 4) return null;
  let pts = hull;
  if (pts.length > maxPts) {
    const step = pts.length / maxPts;
    pts = Array.from({ length: maxPts }, (_, i) => hull[Math.floor(i * step)]);
  }
  const n = pts.length;
  let best = 0;
  let bq: Pt[] | null = null;
  for (let a = 0; a < n; a++)
    for (let b = a + 1; b < n; b++)
      for (let c = b + 1; c < n; c++)
        for (let d = c + 1; d < n; d++) {
          const area = Math.abs(polygonArea([pts[a], pts[b], pts[c], pts[d]]));
          if (area > best) {
            best = area;
            bq = [pts[a], pts[b], pts[c], pts[d]];
          }
        }
  return bq ? orderCorners(bq) : null;
}

export interface DetectOptions {
  /** Minimum share of the image the receipt must cover. */
  minAreaRatio?: number;
  /** A "receipt" covering nearly the whole picture means no background was found. */
  maxAreaRatio?: number;
}

/**
 * Detect the receipt quad on a (small) greyscale image. Returns corners in that image's pixel coordinates,
 * or null when detection fails (caller falls back to the full photo).
 */
export function detectQuad(gray: Uint8Array, w: number, h: number, opts: DetectOptions = {}): Quad | null {
  const minRatio = opts.minAreaRatio ?? 0.08;
  const maxRatio = opts.maxAreaRatio ?? 0.97;
  if (w < 16 || h < 16) return null;
  const g = boxBlur(boxBlur(gray, w, h), w, h);
  const t = otsuThreshold(g);
  // Need real contrast between paper and background.
  let lo = 0;
  let hi = 0;
  let nLo = 0;
  let nHi = 0;
  for (const v of g) {
    if (v > t) (hi += v), nHi++;
    else (lo += v), nLo++;
  }
  if (!nLo || !nHi || hi / nHi - lo / nLo < 40) return null;
  const mask = new Uint8Array(g.length);
  for (let i = 0; i < g.length; i++) mask[i] = g[i] > t ? 1 : 0;
  const comp = largestComponent(mask, w, h);
  const total = w * h;
  if (comp.size < total * minRatio || comp.size > total * maxRatio) return null;
  const quad = largestQuad(convexHull(comp.boundary));
  if (!quad || !isConvexQuad(quad)) return null;
  const qa = Math.abs(polygonArea(quad));
  // The quad must explain most of the component (receipt-shaped, not a blob).
  if (qa < comp.size * 0.8 || qa < total * minRatio) return null;
  // A quad that is (nearly) the whole frame means no paper edge was seen.
  const m = 0.04 * Math.max(w, h);
  const atEdge = (p: Pt) => p.x <= m || p.y <= m || p.x >= w - m || p.y >= h - m;
  if (qa > total * maxRatio || (qa > total * 0.85 && quad.every(atEdge))) return null;
  return quad;
}

/** Scale a quad found on a small copy back to the full image. */
export const scaleQuad = (q: Quad, sx: number, sy: number = sx): Quad => q.map((p) => ({ x: p.x * sx, y: p.y * sy })) as Quad;

/** Keep a corner inside the image. */
export const clampPt = (p: Pt, w: number, h: number): Pt => ({ x: Math.min(w, Math.max(0, p.x)), y: Math.min(h, Math.max(0, p.y)) });

/**
 * The largest box with the photo's ratio (w:h) that fits in an area of W x H (the corner editor's photo, overlay
 * and pointer mapping all use this one box, so the handles stay on the photo on narrow screens).
 */
export function fitBox(W: number, H: number, w: number, h: number): { width: number; height: number } {
  if (!(W > 0) || !(H > 0) || !(w > 0) || !(h > 0)) return { width: 0, height: 0 };
  const width = Math.min(W, (H * w) / h);
  return { width, height: (width * h) / w };
}
