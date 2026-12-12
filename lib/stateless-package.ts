/**
 * Stateless package payload validation (server-side only).
 *
 * Why: on Vercel serverless, the run created by POST /api/runs may live in
 * a different function instance than the one handling the confirmation, so
 * the in-memory run store cannot be the source of truth at the gate. The
 * browser therefore resubmits, on explicit confirm, the prepared image
 * files plus the final run state it received over the stream. This module
 * validates and sanitizes that client payload before the packager sees it.
 *
 * Trust model: a client tampering with its own titles/keywords only
 * changes its own package (acceptable for this tool), but shape, size and
 * count caps plus filename/CSV sanitization are enforced so a malformed
 * or hostile payload cannot produce path traversal, zip-slip, CSV
 * formula injection, or unbounded work.
 */
import type { PackageImageInput, QcSummaryEntry } from "./packager";
import type { Platform } from "./run-types";

export const MAX_PACKAGE_IMAGES = 20;
export const MAX_PACKAGE_FILE_BYTES = 15 * 1024 * 1024;
const MAX_TITLE_CHARS = 300;
const MAX_KEYWORDS = 50;
const MAX_KEYWORD_CHARS = 80;
const MAX_CATEGORY_CHARS = 100;
const MAX_NAME_CHARS = 200;
const MAX_FLAG_CHARS = 500;
const MAX_FLAGS_PER_IMAGE = 10;
const MAX_RUN_JSON_CHARS = 512 * 1024;

export class PackagePayloadError extends Error {
  constructor(
    message: string,
    readonly status: number = 400,
  ) {
    super(message);
  }
}

export interface StatelessPackage {
  platform: Platform;
  images: PackageImageInput[];
  qcSummary: QcSummaryEntry[];
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Strip control chars (incl. CR/LF) and collapse whitespace. */
export function cleanText(value: unknown, maxChars: number): string {
  if (typeof value !== "string") return "";
  return value
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxChars);
}

/** Basename only, no separators/control chars — safe for reports/headers. */
export function sanitizeFilename(value: unknown): string {
  const base = cleanText(value, MAX_NAME_CHARS)
    .split(/[\\/]/)
    .filter(Boolean)
    .pop() ?? "";
  const cleaned = base.replace(/^\.+/, "").trim();
  return cleaned || "image.jpg";
}

function boundedNumber(value: unknown, max: number): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(value, max)
    : null;
}

interface CleanVision {
  title: string;
  keywords: string[];
  category: string;
  commercialOk: boolean;
}

function cleanVision(raw: unknown): CleanVision | null {
  if (!isRecord(raw)) return null;
  const title = cleanText(raw.title, MAX_TITLE_CHARS);
  if (!title) return null;
  const keywords: string[] = [];
  if (Array.isArray(raw.keywords)) {
    for (const k of raw.keywords.slice(0, MAX_KEYWORDS)) {
      const keyword = cleanText(k, MAX_KEYWORD_CHARS);
      if (keyword && !keywords.includes(keyword)) keywords.push(keyword);
    }
  }
  return {
    title,
    keywords,
    category: cleanText(raw.category, MAX_CATEGORY_CHARS) || "General",
    commercialOk: raw.commercialOk === true,
  };
}

const IMAGE_STATUSES = new Set([
  "waiting",
  "running",
  "passed",
  "flagged",
  "failed",
  "needs-review",
]);

/**
 * Validate the resubmitted run state + files and build packager input.
 * `files` must be the prepared files in the same order as run.images.
 * Throws PackagePayloadError with an HTTP status on any problem.
 */
export function parseStatelessPackage(
  runJson: unknown,
  files: { name: string; buffer: Buffer }[],
): StatelessPackage {
  if (typeof runJson !== "string" || !runJson) {
    throw new PackagePayloadError(
      "Missing run state: resubmit the final run state with the confirmation.",
    );
  }
  if (runJson.length > MAX_RUN_JSON_CHARS) {
    throw new PackagePayloadError("Run state payload is too large.", 413);
  }
  let run: unknown;
  try {
    run = JSON.parse(runJson);
  } catch {
    throw new PackagePayloadError("Run state is not valid JSON.");
  }
  if (!isRecord(run)) throw new PackagePayloadError("Run state has an invalid shape.");

  const platform: Platform = run.platform === "adobe" ? "adobe" : "generic";
  if (run.status !== "awaiting-confirmation" && run.status !== "completed") {
    throw new PackagePayloadError(
      "This run is not awaiting confirmation, so there is nothing to package yet.",
      409,
    );
  }
  if (!Array.isArray(run.images) || run.images.length === 0) {
    throw new PackagePayloadError("Run state contains no images.");
  }
  if (run.images.length > MAX_PACKAGE_IMAGES) {
    throw new PackagePayloadError(
      `Too many images: ${run.images.length}. One package handles at most ${MAX_PACKAGE_IMAGES}.`,
    );
  }
  if (files.length !== run.images.length) {
    throw new PackagePayloadError(
      `Expected ${run.images.length} image file(s) with the confirmation, got ${files.length}.`,
    );
  }
  for (const file of files) {
    if (file.buffer.length > MAX_PACKAGE_FILE_BYTES) {
      throw new PackagePayloadError(
        `“${sanitizeFilename(file.name)}” is over the 15 MB per-file limit.`,
        413,
      );
    }
  }

  const images: PackageImageInput[] = [];
  const qcSummary: QcSummaryEntry[] = [];

  run.images.forEach((raw, index) => {
    if (!isRecord(raw)) {
      throw new PackagePayloadError(`Image ${index + 1} in the run state is invalid.`);
    }
    const status = typeof raw.status === "string" && IMAGE_STATUSES.has(raw.status)
      ? raw.status
      : "flagged";
    const name = sanitizeFilename(raw.name ?? files[index].name);
    const vision = cleanVision(raw.vision);
    const included =
      (status === "passed" || status === "needs-review") &&
      vision !== null &&
      vision.commercialOk;

    const flags: { code: string; message: string }[] = [];
    if (Array.isArray(raw.flags)) {
      for (const f of raw.flags.slice(0, MAX_FLAGS_PER_IMAGE)) {
        if (!isRecord(f)) continue;
        const code = cleanText(f.code, 50) || "flag";
        const message = cleanText(f.message, MAX_FLAG_CHARS);
        if (message) flags.push({ code, message });
      }
    }
    if (status === "needs-review" && included) {
      flags.push({
        code: "needs-review",
        message: "Included, but marked needs review — check the metadata before uploading.",
      });
    }

    const qc = isRecord(raw.qc) ? raw.qc : {};
    qcSummary.push({
      originalFilename: name,
      status: included ? "passed" : "flagged",
      width: boundedNumber(qc.width, 100_000),
      height: boundedNumber(qc.height, 100_000),
      megapixels: boundedNumber(qc.megapixels, 10_000),
      flags,
      title: vision?.title ?? null,
      keywordCount: vision?.keywords.length ?? null,
    });

    if (included && vision) {
      if (files[index].buffer.length === 0) {
        throw new PackagePayloadError(`“${name}” was resubmitted empty.`);
      }
      images.push({
        originalFilename: name,
        buffer: files[index].buffer,
        title: vision.title,
        keywords: vision.keywords,
        category: vision.category,
      });
    }
  });

  if (images.length === 0) {
    throw new PackagePayloadError(
      "No image in this batch passed QC, so there is nothing to package. Fix the flagged images and start a new run.",
      409,
    );
  }
  return { platform, images, qcSummary };
}
