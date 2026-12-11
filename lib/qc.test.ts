/**
 * Unit tests for lib/qc.ts. All fixtures are generated here with sharp —
 * no binary files in the repo.
 */
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import {
  DUPLICATE_HAMMING_THRESHOLD,
  MAX_SIZE_BYTES,
  analyzeImage,
  hammingDistance,
  isDuplicateHash,
} from "./qc";

/** Deterministic blocky pattern (seeded LCG) so dHash has structure. */
async function patternImage(
  width: number,
  height: number,
  seed: number,
  format: "jpeg" | "png" | "webp",
  invert = false,
): Promise<Buffer> {
  const cols = 16;
  const rows = 12;
  let state = seed >>> 0;
  const next = () => {
    state = (state * 1664525 + 1013904223) >>> 0;
    return state / 0x100000000;
  };
  const cells = Array.from({ length: cols * rows }, () =>
    Math.floor(next() * 256),
  );
  const raw = Buffer.alloc(width * height * 3);
  for (let y = 0; y < height; y++) {
    const row = Math.min(rows - 1, Math.floor((y / height) * rows));
    for (let x = 0; x < width; x++) {
      const col = Math.min(cols - 1, Math.floor((x / width) * cols));
      let v = cells[row * cols + col];
      if (invert) v = 255 - v;
      const i = (y * width + x) * 3;
      raw[i] = v;
      raw[i + 1] = v;
      raw[i + 2] = v;
    }
  }
  const img = sharp(raw, { raw: { width, height, channels: 3 } });
  if (format === "jpeg") return img.jpeg({ quality: 90 }).toBuffer();
  if (format === "png") return img.png().toBuffer();
  return img.webp().toBuffer();
}

async function checkerboard(size: number, cell: number): Promise<Buffer> {
  const raw = Buffer.alloc(size * size * 3);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const v = (Math.floor(x / cell) + Math.floor(y / cell)) % 2 ? 255 : 0;
      const i = (y * size + x) * 3;
      raw[i] = v;
      raw[i + 1] = v;
      raw[i + 2] = v;
    }
  }
  return sharp(raw, { raw: { width: size, height: size, channels: 3 } })
    .png()
    .toBuffer();
}

let largeJpeg: Buffer; // 2400×1800 = 4.32 MP
let exact4MpJpeg: Buffer; // 2000×2000 = 4.00 MP
let smallJpeg: Buffer; // 1000×1000 = 1.00 MP
let largePng: Buffer; // 2200×2000 = 4.40 MP
let largeWebp: Buffer; // 2200×2000, unsupported format
let similarJpeg: Buffer; // largeJpeg resized + re-encoded
let invertedJpeg: Buffer; // same size, inverted pattern
let checkerPng: Buffer;
let blurredPng: Buffer;

beforeAll(async () => {
  largeJpeg = await patternImage(2400, 1800, 42, "jpeg");
  exact4MpJpeg = await patternImage(2000, 2000, 7, "jpeg");
  smallJpeg = await patternImage(1000, 1000, 42, "jpeg");
  largePng = await patternImage(2200, 2000, 42, "png");
  largeWebp = await patternImage(2200, 2000, 42, "webp");
  similarJpeg = await sharp(largeJpeg)
    .resize(1200, 900)
    .jpeg({ quality: 70 })
    .toBuffer();
  invertedJpeg = await patternImage(2400, 1800, 42, "jpeg", true);
  checkerPng = await checkerboard(800, 20);
  blurredPng = await sharp(checkerPng).blur(8).png().toBuffer();
}, 60_000);

describe("analyzeImage", () => {
  it("passes a large JPEG (≥4 MP) with full structured result", async () => {
    const r = await analyzeImage(largeJpeg);
    expect(r.ok).toBe(true);
    expect(r.flags).toEqual([]);
    expect(r.width).toBe(2400);
    expect(r.height).toBe(1800);
    expect(r.megapixels).toBe(4.32);
    expect(r.format).toBe("jpeg");
    expect(r.colorspace).toBe("srgb");
    expect(r.sizeBytes).toBe(largeJpeg.length);
    expect(r.dhash).toMatch(/^[0-9a-f]{16}$/);
    expect(r.sharpnessEstimate).not.toBeNull();
  });

  it("passes exactly 4.00 MP (boundary)", async () => {
    const r = await analyzeImage(exact4MpJpeg);
    expect(r.megapixels).toBe(4);
    expect(r.flags.map((f) => f.code)).not.toContain("undersized");
    expect(r.ok).toBe(true);
  });

  it("flags a 1 MP image as undersized with the actual numbers", async () => {
    const r = await analyzeImage(smallJpeg);
    expect(r.ok).toBe(false);
    const flag = r.flags.find((f) => f.code === "undersized");
    expect(flag).toBeDefined();
    expect(flag!.message).toContain("1000×1000");
    expect(flag!.message).toContain("1.000 MP");
    // Still decoded: hash/sharpness available for the report.
    expect(r.dhash).toMatch(/^[0-9a-f]{16}$/);
  });

  it("passes a large PNG", async () => {
    const r = await analyzeImage(largePng);
    expect(r.ok).toBe(true);
    expect(r.format).toBe("png");
    expect(r.megapixels).toBe(4.4);
  });

  it("flags WebP as unsupported-format", async () => {
    const r = await analyzeImage(largeWebp);
    expect(r.ok).toBe(false);
    expect(r.format).toBe("webp");
    expect(r.flags.map((f) => f.code)).toContain("unsupported-format");
  });

  it("flags text-renamed-to-.jpg as unreadable without throwing", async () => {
    const corrupt = Buffer.from("ini file teks biasa, bukan gambar. ".repeat(50));
    const r = await analyzeImage(corrupt);
    expect(r.ok).toBe(false);
    expect(r.flags.map((f) => f.code)).toEqual(["unreadable"]);
    expect(r.width).toBeNull();
    expect(r.height).toBeNull();
    expect(r.megapixels).toBeNull();
    expect(r.format).toBeNull();
    expect(r.dhash).toBeNull();
    expect(r.sizeBytes).toBe(corrupt.length);
  });

  it("flags an empty buffer as unreadable without throwing", async () => {
    const r = await analyzeImage(Buffer.alloc(0));
    expect(r.ok).toBe(false);
    expect(r.flags.map((f) => f.code)).toEqual(["unreadable"]);
  });

  it("flags a truncated JPEG as unreadable without throwing", async () => {
    const truncated = largeJpeg.subarray(0, 300);
    const r = await analyzeImage(Buffer.from(truncated));
    expect(r.ok).toBe(false);
    expect(r.flags.map((f) => f.code)).toContain("unreadable");
    expect(r.dhash).toBeNull();
  });

  it("flags >15 MB as too-large and skips pixel decoding", async () => {
    // Valid JPEG header + padding past the limit.
    const oversized = Buffer.concat([
      smallJpeg,
      Buffer.alloc(MAX_SIZE_BYTES + 1),
    ]);
    const r = await analyzeImage(oversized);
    expect(r.ok).toBe(false);
    expect(r.flags.map((f) => f.code)).toContain("too-large");
    expect(r.sizeBytes).toBeGreaterThan(MAX_SIZE_BYTES);
    expect(r.dhash).toBeNull();
    expect(r.sharpnessEstimate).toBeNull();
  });

  it("sharpness estimate: checkerboard > blurred checkerboard", async () => {
    const sharpR = await analyzeImage(checkerPng);
    const blurredR = await analyzeImage(blurredPng);
    expect(sharpR.sharpnessEstimate).not.toBeNull();
    expect(blurredR.sharpnessEstimate).not.toBeNull();
    expect(sharpR.sharpnessEstimate!).toBeGreaterThan(
      blurredR.sharpnessEstimate!,
    );
  });
});

describe("dHash duplicate detection", () => {
  it("identical image: distance 0, duplicate", async () => {
    const a = await analyzeImage(largeJpeg);
    const b = await analyzeImage(Buffer.from(largeJpeg));
    expect(hammingDistance(a.dhash!, b.dhash!)).toBe(0);
    expect(isDuplicateHash(a.dhash!, b.dhash!)).toBe(true);
  });

  it("resized + re-encoded copy: within duplicate threshold", async () => {
    const a = await analyzeImage(largeJpeg);
    const b = await analyzeImage(similarJpeg);
    const distance = hammingDistance(a.dhash!, b.dhash!);
    expect(distance).toBeLessThanOrEqual(DUPLICATE_HAMMING_THRESHOLD);
    expect(isDuplicateHash(a.dhash!, b.dhash!)).toBe(true);
  });

  it("inverted pattern: beyond threshold, not a duplicate", async () => {
    const a = await analyzeImage(largeJpeg);
    const b = await analyzeImage(invertedJpeg);
    const distance = hammingDistance(a.dhash!, b.dhash!);
    expect(distance).toBeGreaterThan(DUPLICATE_HAMMING_THRESHOLD);
    expect(isDuplicateHash(a.dhash!, b.dhash!)).toBe(false);
  });

  it("hammingDistance counts differing bits and rejects malformed hashes", () => {
    expect(hammingDistance("0000000000000000", "f000000000000000")).toBe(4);
    expect(hammingDistance("ffffffffffffffff", "0000000000000000")).toBe(64);
    expect(() => hammingDistance("xyz", "0000000000000000")).toThrow(TypeError);
    expect(() => isDuplicateHash("", "0000000000000000")).toThrow(TypeError);
  });
});
