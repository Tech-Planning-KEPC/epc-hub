// Scanner phase 1 math (design.md 8.1 영수증 스캔, 14장 "이미지 처리·스캔"): homography, corner order, warp,
// output size caps, corner detection on synthetic photos (dark background, rotated receipt), fallback (null).
import { describe, expect, it } from "vitest";
import {
  applyHomography,
  convexHull,
  detectQuad,
  enclosingRectangle,
  fitBox,
  fullQuad,
  resizeRectangle,
  homography,
  isConvexQuad,
  largestQuad,
  orderCorners,
  otsuThreshold,
  polygonArea,
  quadOutputSize,
  scaleQuad,
  solveLinear,
  toGray,
  warpQuad,
  type Pt,
  type Quad,
} from "./scanGeometry";
import { grayPreviewPixels, uploadSize } from "./images";

const close = (a: Pt, b: Pt, eps = 1e-6) => Math.abs(a.x - b.x) < eps && Math.abs(a.y - b.y) < eps;

/** Point-in-convex-quad test (clockwise on screen). */
function inside(q: Quad, x: number, y: number) {
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    if ((b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x) < 0) return false;
  }
  return true;
}

/** Synthetic photo: dark background, bright paper quad with dark "text" stripes. RGBA. */
function photo(w: number, h: number, q: Quad, opts: { bg?: number; paper?: number; noise?: number } = {}) {
  const bg = opts.bg ?? 40;
  const paper = opts.paper ?? 230;
  const px = new Uint8ClampedArray(w * h * 4);
  let seed = 7;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5) * (opts.noise ?? 10);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      let v = bg;
      if (inside(q, x + 0.5, y + 0.5)) v = Math.floor(y / 6) % 3 === 0 && x % 9 < 5 ? 90 : paper;
      v = Math.max(0, Math.min(255, v + rnd()));
      const i = (y * w + x) * 4;
      px[i] = px[i + 1] = px[i + 2] = v;
      px[i + 3] = 255;
    }
  return px;
}

describe("linear algebra / homography", () => {
  it("solves a linear system and reports singular ones", () => {
    expect(solveLinear([[2, 1], [1, 3]], [5, 10])!.map((v) => Math.round(v * 1e6) / 1e6)).toEqual([1, 3]);
    expect(solveLinear([[1, 2], [2, 4]], [1, 2])).toBeNull();
  });

  it("maps the four source corners exactly onto the destination corners", () => {
    const src: Pt[] = [
      { x: 10, y: 20 },
      { x: 300, y: 5 },
      { x: 320, y: 410 },
      { x: 0, y: 380 },
    ];
    const dst = fullQuad(200, 400);
    const H = homography(src, dst)!;
    src.forEach((p, i) => expect(close(applyHomography(H, p), dst[i], 1e-6)).toBe(true));
    // the inverse maps back
    const Hi = homography(dst, src)!;
    expect(close(applyHomography(Hi, applyHomography(H, { x: 150, y: 200 })), { x: 150, y: 200 }, 1e-6)).toBe(true);
  });

  it("identity for equal quads", () => {
    const q = fullQuad(10, 10);
    const H = homography(q, q)!;
    expect(H.map((v) => Math.round(v * 1e9) / 1e9)).toEqual([1, 0, 0, 0, 1, 0, 0, 0, 1]);
  });
});

describe("corners", () => {
  it("orders any 4 points as TL, TR, BR, BL", () => {
    const q = orderCorners([
      { x: 90, y: 95 },
      { x: 5, y: 8 },
      { x: 8, y: 92 },
      { x: 97, y: 3 },
    ]);
    expect(q).toEqual([
      { x: 5, y: 8 },
      { x: 97, y: 3 },
      { x: 90, y: 95 },
      { x: 8, y: 92 },
    ]);
    expect(polygonArea(q)).toBeGreaterThan(0);
    expect(isConvexQuad(q)).toBe(true);
  });

  it("rejects self-crossing or degenerate quads", () => {
    expect(isConvexQuad([{ x: 0, y: 0 }, { x: 10, y: 10 }, { x: 10, y: 0 }, { x: 0, y: 10 }])).toBe(false);
    expect(isConvexQuad([{ x: 0, y: 0 }, { x: 5, y: 0 }, { x: 10, y: 0 }, { x: 0, y: 10 }])).toBe(false);
  });

  it("convex hull + largest quad recovers a rectangle from noisy boundary points", () => {
    const pts: Pt[] = [];
    for (let i = 0; i <= 50; i++) {
      pts.push({ x: 10 + i * 2, y: 20 }, { x: 10 + i * 2, y: 220 }, { x: 10, y: 20 + i * 4 }, { x: 110, y: 20 + i * 4 });
      pts.push({ x: 30 + (i % 7) * 10, y: 50 + (i % 11) * 10 }); // interior points
    }
    const hull = convexHull(pts);
    expect(hull.length).toBe(4);
    expect(largestQuad(hull)).toEqual([
      { x: 10, y: 20 },
      { x: 110, y: 20 },
      { x: 110, y: 220 },
      { x: 10, y: 220 },
    ]);
  });
});

describe("output size", () => {
  it("uses the longer of opposite edges and the upload caps (short 1600 / long 4800, no upscale)", () => {
    expect(quadOutputSize([{ x: 0, y: 0 }, { x: 300, y: 0 }, { x: 310, y: 500 }, { x: 0, y: 490 }])).toEqual({ width: 310, height: 500 });
    expect(quadOutputSize(fullQuad(2000, 3000))).toEqual({ width: 1600, height: 2400 });
    expect(quadOutputSize(fullQuad(1000, 8000))).toEqual({ width: 600, height: 4800 });
    expect(uploadSize(4032, 3024)).toEqual({ width: 2133, height: 1600 });
    expect(uploadSize(1200, 9000)).toEqual({ width: 640, height: 4800 });
    expect(uploadSize(800, 600)).toEqual({ width: 800, height: 600 });
  });
});

describe("warpQuad", () => {
  it("axis-aligned crop equals copying the region", () => {
    const w = 40;
    const h = 30;
    const src = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) src.set([x * 5, y * 7, 100, 255], (y * w + x) * 4);
    const out = warpQuad(src, w, h, [{ x: 10, y: 5 }, { x: 30, y: 5 }, { x: 30, y: 25 }, { x: 10, y: 25 }], 20, 20);
    for (const [x, y] of [[0, 0], [5, 7], [19, 19]]) {
      const o = (y * 20 + x) * 4;
      expect(Math.abs(out[o] - (x + 10) * 5)).toBeLessThanOrEqual(1);
      expect(Math.abs(out[o + 1] - (y + 5) * 7)).toBeLessThanOrEqual(1);
      expect(out[o + 3]).toBe(255);
    }
  });

  it("straightens a perspective-distorted page: the output is (almost) all paper", () => {
    const q: Quad = [{ x: 30, y: 20 }, { x: 170, y: 40 }, { x: 160, y: 260 }, { x: 20, y: 240 }];
    const src = photo(200, 280, q, { noise: 0 });
    const { width, height } = quadOutputSize(q);
    const out = warpQuad(src, 200, 280, q, width, height);
    const g = toGray(out, width, height);
    let dark = 0;
    // background (40) must not leak in; text stripes are 90, paper 230
    for (const v of g) if (v < 70) dark++;
    expect(dark / g.length).toBeLessThan(0.01);
  });
});

describe("detectQuad", () => {
  it("finds a tilted receipt on a dark background (within a few pixels)", () => {
    const w = 300;
    const h = 400;
    const q: Quad = [{ x: 70, y: 40 }, { x: 230, y: 60 }, { x: 215, y: 370 }, { x: 55, y: 350 }];
    const g = toGray(photo(w, h, q), w, h);
    const found = detectQuad(g, w, h)!;
    expect(found).not.toBeNull();
    found.forEach((p, i) => {
      expect(Math.abs(p.x - q[i].x)).toBeLessThanOrEqual(4);
      expect(Math.abs(p.y - q[i].y)).toBeLessThanOrEqual(4);
    });
    // scaled back to the full photo
    expect(scaleQuad(found, 4)[0].x).toBeCloseTo(found[0].x * 4);
  });

  it("fails (null) without contrast or when the paper fills the frame -> caller uses the whole photo", () => {
    const w = 200;
    const h = 200;
    expect(detectQuad(toGray(photo(w, h, [{ x: 50, y: 50 }, { x: 150, y: 50 }, { x: 150, y: 150 }, { x: 50, y: 150 }], { bg: 210, paper: 225 }), w, h), w, h)).toBeNull();
    expect(detectQuad(toGray(photo(w, h, fullQuad(w, h)), w, h), w, h)).toBeNull();
    expect(detectQuad(new Uint8Array(100), 10, 10)).toBeNull();
  });

  it("otsu splits a bimodal histogram between the modes", () => {
    const g = new Uint8Array(1000);
    g.fill(40, 0, 600);
    g.fill(220, 600);
    const t = otsuThreshold(g);
    expect(t).toBeGreaterThanOrEqual(40);
    expect(t).toBeLessThan(220);
  });
});

describe("grayPreviewPixels", () => {
  it("greyscale + 1%/99% stretch (display approximation of 6.11 steps 2-3)", () => {
    const n = 200;
    const px = new Uint8ClampedArray(n * 4);
    for (let i = 0; i < n; i++) px.set([120 + (i % 60), 130 + (i % 60), 140 + (i % 60), 255], i * 4);
    grayPreviewPixels(px);
    let min = 255;
    let max = 0;
    for (let i = 0; i < n; i++) {
      expect(px[i * 4]).toBe(px[i * 4 + 1]);
      expect(px[i * 4 + 1]).toBe(px[i * 4 + 2]);
      min = Math.min(min, px[i * 4]);
      max = Math.max(max, px[i * 4]);
    }
    expect(min).toBeLessThanOrEqual(5);
    expect(max).toBeGreaterThanOrEqual(250);
  });
});

describe("corner editor box (fitBox)", () => {
  it("keeps the photo ratio: a 3:4 photo on a narrow phone is width-bound, never stretched", () => {
    const b = fitBox(374, 590, 750, 1000);
    expect(b.width).toBeCloseTo(374);
    expect(b.height).toBeCloseTo(498.67, 1);
    expect(b.width / b.height).toBeCloseTo(0.75);
    const wide = fitBox(1200, 600, 1000, 750);
    expect(wide.height).toBeCloseTo(600);
    expect(wide.width).toBeCloseTo(800);
    expect(fitBox(0, 600, 1000, 750)).toEqual({ width: 0, height: 0 });
  });
});

describe("rectangular photo crops", () => {
  const crop = enclosingRectangle([{ x: 10, y: 20 }, { x: 90, y: 12 }, { x: 80, y: 76 }, { x: 15, y: 80 }]);

  it("encloses a skewed detected receipt without clipping any corner", () => {
    expect(crop).toEqual([{ x: 10, y: 12 }, { x: 90, y: 12 }, { x: 90, y: 80 }, { x: 10, y: 80 }]);
  });

  it.each([0, 1, 2, 3])("anchors the opposite corner when dragging corner %s", (handle) => {
    const [tl, tr, br, bl] = resizeRectangle(crop, handle, { x: 45, y: 42 }, 100, 90);
    expect([tl, tr, br, bl][handle]).toEqual({ x: 45, y: 42 });
    expect([tl, tr, br, bl][(handle + 2) % 4]).toEqual(crop[(handle + 2) % 4]);
    expect([tl.y, br.x, bl.y, tl.x]).toEqual([tr.y, tr.x, br.y, bl.x]);
  });

  it("stops at the frame edges and keeps a nonzero crop when a corner crosses its opposite", () => {
    expect(resizeRectangle(crop, 0, { x: -4, y: -8 }, 100, 90)[0]).toEqual({ x: 0, y: 0 });
    expect(resizeRectangle(crop, 2, { x: -4, y: -8 }, 100, 90)[2]).toEqual({ x: 15, y: 17 });
  });
});
