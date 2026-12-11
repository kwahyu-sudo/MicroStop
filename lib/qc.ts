/**
 * MicroStop technical QC (deterministic, server-side only).
 *
 * One image in, one structured verdict out. This tool never throws for a
 * bad *image*: corrupt / non-image input comes back as an "unreadable"
 * flag so the agent can skip that file and keep the batch going
 * (safe failure, build spec §2 #5). It only throws for programmer
 * errors (e.g. comparing malformed hash strings).
 */
import sharp, { type Metadata } from "sharp";

/** Minimum resolution for microstock upload: 4 megapixels. */
export const MIN_MEGAPIXELS = 4;
/** Maximum accepted file size: 15 MiB. */
export const MAX_SIZE_BYTES = 15 * 1024 * 1024;
/** sharp format names we accept ("jpeg" covers .jpg/.jpeg). */
export const ALLOWED_FORMATS = ["jpeg", "png"] as const;
/**
 * Duplicate threshold for the 64-bit dHash, in bits of Hamming distance.
 * Identical files score 0; a resize / re-encode of the same image
 * typically scores 0–5. ≤10 (≈84% of gradient bits equal) is treated as
 * "same composition, duplicate" for a microstock batch; genuinely
 * different images usually score well above 10 (≈32 on average).
 */
export const DUPLICATE_HAMMING_THRESHOLD = 10;

export type QcFlagCode =
  | "unreadable"
  | "undersized"
  | "unsupported-format"
  | "too-large";

export interface QcFlag {
  code: QcFlagCode;
  /** Human-readable reason with the actual numbers, safe to show in UI. */
  message: string;
}

export interface QcResult {
  /** True only when there are no flags at all. */
  ok: boolean;
  flags: QcFlag[];
  /** Pixel dimensions after EXIF auto-orientation; null if unreadable. */
  width: number | null;
  height: number | null;
  /** width × height / 1e6, rounded to 3 decimals; null if unreadable. */
  megapixels: number | null;
  /** sharp format name, e.g. "jpeg" | "png" | "webp"; null if unreadable. */
  format: string | null;
  /** sharp colour space, e.g. "srgb" | "cmyk"; null if unreadable. */
  colorspace: string | null;
  sizeBytes: number;
  /**
   * Variance of the Laplacian on a ≤512px grayscale copy. Relative
   * estimate only (higher = sharper); no pass/fail threshold is applied.
   * Null when the pixels could not (or, for oversized files, would not)
   * be decoded.
   */
  sharpnessEstimate: number | null;
  /** 64-bit dHash as 16 lowercase hex chars; null if not decoded. */
  dhash: string | null;
}

export interface QcOptions {
  minMegapixels?: number;
  maxSizeBytes?: number;
}

function unreadable(sizeBytes: number, flags: QcFlag[]): QcResult {
  return {
    ok: false,
    flags: [
      ...flags,
      {
        code: "unreadable",
        message:
          "File tidak terbaca sebagai gambar (korup atau bukan gambar).",
      },
    ],
    width: null,
    height: null,
    megapixels: null,
    format: null,
    colorspace: null,
    sizeBytes,
    sharpnessEstimate: null,
    dhash: null,
  };
}

/** dHash: 9×8 grayscale, one bit per horizontal neighbour comparison. */
async function computeDhash(input: Buffer): Promise<string> {
  const { data } = await sharp(input)
    .rotate() // honour EXIF orientation so the hash matches what is seen
    .resize(9, 8, { fit: "fill" })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  let bits = 0n;
  for (let row = 0; row < 8; row++) {
    for (let col = 0; col < 8; col++) {
      const left = data[row * 9 + col];
      const right = data[row * 9 + col + 1];
      bits = (bits << 1n) | (left > right ? 1n : 0n);
    }
  }
  return bits.toString(16).padStart(16, "0");
}

/** Laplacian variance on a downscaled grayscale copy (relative sharpness). */
async function estimateSharpness(input: Buffer): Promise<number> {
  const { data, info } = await sharp(input)
    .rotate()
    .resize({ width: 512, withoutEnlargement: true })
    .grayscale()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height } = info;
  if (width < 3 || height < 3) return 0;

  let sum = 0;
  let sumSq = 0;
  let count = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      const lap =
        4 * data[i] - data[i - 1] - data[i + 1] - data[i - width] - data[i + width];
      sum += lap;
      sumSq += lap * lap;
      count++;
    }
  }
  const mean = sum / count;
  return Math.round((sumSq / count - mean * mean) * 100) / 100;
}

/**
 * Analyse one image buffer. Never throws for bad image data.
 *
 * Rules (defaults): ≥4 MP, JPG/PNG only, ≤15 MiB. An oversized file is
 * flagged from its header metadata only — its pixels are not decoded
 * (dhash/sharpness stay null), so a huge file can't burn decode time.
 */
export async function analyzeImage(
  input: Buffer,
  options: QcOptions = {},
): Promise<QcResult> {
  const minMegapixels = options.minMegapixels ?? MIN_MEGAPIXELS;
  const maxSizeBytes = options.maxSizeBytes ?? MAX_SIZE_BYTES;
  const sizeBytes = input.length;
  const flags: QcFlag[] = [];

  const tooLarge = sizeBytes > maxSizeBytes;
  if (tooLarge) {
    flags.push({
      code: "too-large",
      message: `Ukuran file ${(sizeBytes / 1024 / 1024).toFixed(1)} MB melebihi batas ${(maxSizeBytes / 1024 / 1024).toFixed(0)} MB.`,
    });
  }

  let meta: Metadata;
  try {
    meta = await sharp(input).metadata();
  } catch {
    return unreadable(sizeBytes, flags);
  }
  if (!meta.width || !meta.height || !meta.format) {
    return unreadable(sizeBytes, flags);
  }

  // EXIF orientations 5–8 transpose the image.
  const transposed = (meta.orientation ?? 1) >= 5;
  const width = transposed ? meta.height : meta.width;
  const height = transposed ? meta.width : meta.height;
  const megapixels = Math.round((width * height) / 1e3) / 1e3;

  if (!(ALLOWED_FORMATS as readonly string[]).includes(meta.format)) {
    flags.push({
      code: "unsupported-format",
      message: `Format ${meta.format.toUpperCase()} tidak didukung; hanya JPG/PNG.`,
    });
  }
  if (width * height < minMegapixels * 1e6) {
    flags.push({
      code: "undersized",
      message: `Resolusi ${width}×${height} (${megapixels.toFixed(3)} MP) di bawah syarat minimum ${minMegapixels} MP.`,
    });
  }

  let dhash: string | null = null;
  let sharpnessEstimate: number | null = null;
  if (!tooLarge) {
    try {
      [dhash, sharpnessEstimate] = await Promise.all([
        computeDhash(input),
        estimateSharpness(input),
      ]);
    } catch {
      // Header parsed but pixels don't decode (e.g. truncated file).
      const result = unreadable(sizeBytes, flags);
      return {
        ...result,
        width,
        height,
        megapixels,
        format: meta.format,
        colorspace: meta.space ?? null,
      };
    }
  }

  return {
    ok: flags.length === 0,
    flags,
    width,
    height,
    megapixels,
    format: meta.format,
    colorspace: meta.space ?? null,
    sizeBytes,
    sharpnessEstimate,
    dhash,
  };
}

const DHASH_RE = /^[0-9a-f]{16}$/;

/**
 * Hamming distance (0–64) between two dHashes from {@link analyzeImage}.
 * Throws TypeError on malformed input — that is a caller bug, not bad
 * image data, so it is not swallowed.
 */
export function hammingDistance(a: string, b: string): number {
  if (!DHASH_RE.test(a) || !DHASH_RE.test(b)) {
    throw new TypeError(
      `dHash harus 16 karakter hex lowercase, dapat: "${a}" vs "${b}"`,
    );
  }
  let xor = BigInt(`0x${a}`) ^ BigInt(`0x${b}`);
  let distance = 0;
  while (xor > 0n) {
    distance += Number(xor & 1n);
    xor >>= 1n;
  }
  return distance;
}

/**
 * True when two dHashes are close enough to call the images duplicates
 * (distance ≤ {@link DUPLICATE_HAMMING_THRESHOLD} by default).
 */
export function isDuplicateHash(
  a: string,
  b: string,
  threshold: number = DUPLICATE_HAMMING_THRESHOLD,
): boolean {
  return hammingDistance(a, b) <= threshold;
}
