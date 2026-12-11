/**
 * Unit tests for the pure resize math in lib/optimize-image.ts.
 * Run: npx vitest run lib/optimize-image.test.ts
 */
import { describe, expect, it } from "vitest";
import {
  MIN_MEGAPIXEL_PIXELS,
  OPTIMIZE_THRESHOLD_BYTES,
  TARGET_MIN_PIXELS,
  UPLOAD_BUDGET_BYTES,
  planResize,
} from "./optimize-image";

const MB = 1024 * 1024;

describe("planResize", () => {
  it("leaves small files untouched", () => {
    const plan = planResize(6000, 4000, 0.9 * MB);
    expect(plan.reencode).toBe(false);
    expect(plan.width).toBe(6000);
    expect(plan.height).toBe(4000);
  });

  it("downscales common ratios to a ~2600px long side, staying ≥4 MP", () => {
    const a = planResize(4000, 3000, 5 * MB); // 4:3, 12 MP
    expect([a.width, a.height]).toEqual([2600, 1950]);
    expect(a.width * a.height).toBe(5_070_000);

    const b = planResize(6000, 4000, 8 * MB); // 3:2, 24 MP
    expect([b.width, b.height]).toEqual([2600, 1733]);
    expect(b.width * b.height).toBeGreaterThanOrEqual(TARGET_MIN_PIXELS);

    const c = planResize(3840, 2160, 4 * MB); // 16:9, 8.3 MP
    // 2600px long side would be 2600×1463 = 3.80 MP, so the pixel
    // floor wins over the long-side target here too.
    expect(c.width).toBeGreaterThan(2600);
    expect(c.width * c.height).toBeGreaterThanOrEqual(TARGET_MIN_PIXELS);
  });

  it("holds the pixel floor for panoramas instead of forcing 2600px", () => {
    const plan = planResize(8000, 2000, 9 * MB); // 4:1, 16 MP
    expect(plan.width).toBeGreaterThan(2600);
    expect(plan.width).toBeLessThanOrEqual(8000);
    expect(plan.width * plan.height).toBeGreaterThanOrEqual(TARGET_MIN_PIXELS);
  });

  it("never upscales undersized images — they must stay flagged", () => {
    const plan = planResize(1000, 1000, 3 * MB); // 1 MP, heavy PNG
    expect(plan.reencode).toBe(true); // re-encode only, same dimensions
    expect(plan.width).toBe(1000);
    expect(plan.height).toBe(1000);
    expect(plan.width * plan.height).toBeLessThan(MIN_MEGAPIXEL_PIXELS);
  });

  it("keeps just-over-4MP images at their original dimensions", () => {
    for (const [w, h] of [
      [2048, 2048], // 4.19 MP
      [2100, 2000], // 4.20 MP
      [2000, 2000], // exactly 4.00 MP
    ]) {
      const plan = planResize(w, h, 3 * MB);
      expect(plan.width).toBe(w);
      expect(plan.height).toBe(h);
      expect(plan.width * plan.height).toBeGreaterThanOrEqual(
        MIN_MEGAPIXEL_PIXELS,
      );
    }
  });

  it("preserves ≥4 MP and never upscales across a sweep of shapes", () => {
    const shapes: [number, number][] = [
      [8000, 6000],
      [5472, 3648],
      [3000, 2000],
      [2600, 2600],
      [5000, 1100],
      [1100, 5000],
      [4032, 3024],
      [2400, 1800],
      [10000, 1000],
    ];
    for (const [w, h] of shapes) {
      const plan = planResize(w, h, 6 * MB);
      expect(plan.width).toBeLessThanOrEqual(w);
      expect(plan.height).toBeLessThanOrEqual(h);
      if (w * h >= MIN_MEGAPIXEL_PIXELS) {
        expect(plan.width * plan.height).toBeGreaterThanOrEqual(
          MIN_MEGAPIXEL_PIXELS,
        );
      }
    }
  });

  it("keeps the batch budget under the ~4.5 MB serverless body limit", () => {
    expect(UPLOAD_BUDGET_BYTES).toBeLessThan(4.5 * MB);
    expect(OPTIMIZE_THRESHOLD_BYTES).toBe(Math.round(1.2 * MB));
  });
});
