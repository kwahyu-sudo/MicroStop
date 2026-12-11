/**
 * Client-side image optimization before upload (S5b).
 *
 * Why: the serverless request-body limit is ~4.5 MB, but one microstock
 * JPG is often 2–8 MB. So in the browser, any image over ~1.2 MB is
 * downscaled and re-encoded as JPEG (quality 0.85) before upload:
 *
 * - Long side targets ~2600 px for common ratios
 *   (4000×3000 -> 2600×1950 = 5.07 MP; 6000×4000 -> 2600×1733 = 4.51 MP).
 * - The result NEVER drops below 4.05 MP when the original is ≥4 MP
 *   (wide panoramas keep a longer side to hold the pixel floor), so an
 *   image that passed the 4 MP rule still passes QC on the sent file.
 * - Undersized images are never upscaled — at most re-encoded at the
 *   same dimensions — so they are still flagged honestly by QC.
 * - Images ≤1.2 MB are sent untouched. Undecodable files (corrupt /
 *   renamed non-images) are also sent untouched so server QC can flag
 *   them "unreadable" instead of the browser silently dropping them.
 * - If the whole batch still exceeds the upload budget, optimized
 *   images are re-encoded at lower JPEG quality (0.75/0.65/0.55);
 *   dimensions — and therefore the MP verdict — do not change.
 *
 * QC dimensions are always measured on the file actually sent, and the
 * package contains these optimized files. That trade-off is stated in
 * the UI.
 */

export const OPTIMIZE_THRESHOLD_BYTES = Math.round(1.2 * 1024 * 1024);
export const UPLOAD_BUDGET_BYTES = Math.round(4.2 * 1024 * 1024);
export const TARGET_LONG_SIDE = 2600;
export const MIN_MEGAPIXEL_PIXELS = 4_000_000;
/** Safety margin above the 4 MP QC floor after rounding. */
export const TARGET_MIN_PIXELS = 4_050_000;
export const JPEG_QUALITY = 0.85;
const FALLBACK_QUALITIES = [0.75, 0.65, 0.55];

export interface ResizePlan {
  width: number;
  height: number;
  scale: number;
  /** False when the file is small enough to send untouched. */
  reencode: boolean;
}

/** Pure resize math — unit-tested in lib/optimize-image.test.ts. */
export function planResize(
  width: number,
  height: number,
  sizeBytes: number,
): ResizePlan {
  if (sizeBytes <= OPTIMIZE_THRESHOLD_BYTES || width <= 0 || height <= 0) {
    return { width, height, scale: 1, reencode: false };
  }
  const pixels = width * height;
  let scale = Math.min(1, TARGET_LONG_SIDE / Math.max(width, height));
  if (pixels >= MIN_MEGAPIXEL_PIXELS && pixels * scale * scale < TARGET_MIN_PIXELS) {
    // Hold the pixel floor (e.g. panoramas): shrink less, never upscale.
    scale = Math.min(1, Math.sqrt(TARGET_MIN_PIXELS / pixels));
  }
  let w = Math.max(1, Math.round(width * scale));
  let h = Math.max(1, Math.round(height * scale));
  // Rounding guard: a ≥4 MP original must stay ≥4 MP (and at the
  // 4.05 MP floor when the original reaches it), without ever
  // exceeding the original dimensions.
  const floor =
    pixels >= TARGET_MIN_PIXELS
      ? TARGET_MIN_PIXELS
      : pixels >= MIN_MEGAPIXEL_PIXELS
        ? MIN_MEGAPIXEL_PIXELS
        : 0;
  while (w * h < floor) {
    if (w >= h && w < width) w++;
    else if (h < height) h++;
    else break;
  }
  return { width: w, height: h, scale, reencode: true };
}

export interface PreparedImage {
  /** The file actually uploaded (optimized JPEG or the untouched original). */
  file: File;
  originalBytes: number;
  optimized: boolean;
  width?: number;
  height?: number;
}

export interface OptimizeResult {
  prepared: PreparedImage[];
  totalBytes: number;
  optimizedCount: number;
}

async function decode(file: File): Promise<ImageBitmap | null> {
  try {
    return await createImageBitmap(file, { imageOrientation: "from-image" });
  } catch {
    try {
      return await createImageBitmap(file);
    } catch {
      return null; // corrupt / not an image: pass through for server QC
    }
  }
}

function encodeJpeg(
  canvas: HTMLCanvasElement,
  quality: number,
): Promise<Blob | null> {
  return new Promise((resolve) =>
    canvas.toBlob(resolve, "image/jpeg", quality),
  );
}

function jpegName(name: string): string {
  return name.replace(/\.[^.]+$/, "") + ".jpg";
}

interface Working {
  prepared: PreparedImage;
  canvas: HTMLCanvasElement | null;
}

/**
 * Optimize a picked batch in the browser. Never throws for a single bad
 * file — undecodable files pass through untouched for server-side QC.
 */
export async function optimizeImages(files: File[]): Promise<OptimizeResult> {
  const working: Working[] = [];

  for (const file of files) {
    const passthrough: Working = {
      prepared: { file, originalBytes: file.size, optimized: false },
      canvas: null,
    };
    if (file.size <= OPTIMIZE_THRESHOLD_BYTES) {
      working.push(passthrough);
      continue;
    }
    const bitmap = await decode(file);
    if (!bitmap) {
      working.push(passthrough);
      continue;
    }
    const plan = planResize(bitmap.width, bitmap.height, file.size);
    const canvas = document.createElement("canvas");
    canvas.width = plan.width;
    canvas.height = plan.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) {
      bitmap.close();
      working.push(passthrough);
      continue;
    }
    ctx.fillStyle = "#ffffff"; // flatten transparency like the packager
    ctx.fillRect(0, 0, plan.width, plan.height);
    ctx.drawImage(bitmap, 0, 0, plan.width, plan.height);
    bitmap.close();

    const blob = await encodeJpeg(canvas, JPEG_QUALITY);
    if (!blob || blob.size >= file.size) {
      // Re-encoding did not help; the original is the smaller honest file.
      working.push(passthrough);
      continue;
    }
    working.push({
      prepared: {
        file: new File([blob], jpegName(file.name), { type: "image/jpeg" }),
        originalBytes: file.size,
        optimized: true,
        width: plan.width,
        height: plan.height,
      },
      canvas,
    });
  }

  // Batch budget: lower JPEG quality (same dimensions) until it fits.
  const total = () =>
    working.reduce((sum, w) => sum + w.prepared.file.size, 0);
  for (const quality of FALLBACK_QUALITIES) {
    if (total() <= UPLOAD_BUDGET_BYTES) break;
    for (const w of working) {
      if (!w.canvas) continue;
      const blob = await encodeJpeg(w.canvas, quality);
      if (blob && blob.size < w.prepared.file.size) {
        w.prepared = {
          ...w.prepared,
          file: new File([blob], w.prepared.file.name, {
            type: "image/jpeg",
          }),
        };
      }
    }
  }

  // De-duplicate names (e.g. cat.png optimized next to an existing cat.jpg).
  const seen = new Map<string, number>();
  for (const w of working) {
    const name = w.prepared.file.name;
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    if (count > 1) {
      const renamed = name.replace(/(\.[^.]+)$/, `-${count}$1`);
      w.prepared = {
        ...w.prepared,
        file: new File([w.prepared.file], renamed, {
          type: w.prepared.file.type,
        }),
      };
    }
  }

  const prepared = working.map((w) => w.prepared);
  return {
    prepared,
    totalBytes: prepared.reduce((sum, p) => sum + p.file.size, 0),
    optimizedCount: prepared.filter((p) => p.optimized).length,
  };
}
