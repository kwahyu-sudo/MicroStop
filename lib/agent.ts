/**
 * MicroStop agent runner (S4, server-side only).
 *
 * Flow: parse the plain-language request (rule-based intent) -> build a
 * visible plan -> per batch, in phases:
 *   1. technical QC (sharp) for every image; a flag stops that image only
 *   2. duplicate check (dHash) among QC survivors; first copy kept
 *   3. vision LLM + deterministic validation per survivor, sequentially;
 *      a total vision failure stops the run cleanly (state kept, retryable)
 *   4. batch summary, ready for the confirmation gate (S5 packager)
 *
 * Run state + image buffers live in server memory only (per session, TTL
 * swept); nothing is persisted to disk. Buffers are retained so S5 can
 * package and the user can retry a stopped run without re-uploading.
 */
import { randomUUID } from "node:crypto";
import { analyzeImage as qcAnalyze, isDuplicateHash, hammingDistance } from "./qc";
import { analyzeImage as visionAnalyze } from "./vision";
import type {
  ImageState,
  PackageInfo,
  PlanStep,
  Platform,
  RunState,
  RunSummary,
} from "./run-types";

export const MAX_IMAGES_PER_RUN = 20;
export const MAX_FILE_BYTES = 15 * 1024 * 1024;

const RUN_TTL_MS = 30 * 60 * 1000;
const MAX_STORED_RUNS = 20;

// ------------------------------------------------------------------ intent

export interface Intent {
  platform: Platform;
  platformNote?: string;
}

const OTHER_PLATFORMS = [
  "shutterstock",
  "dreamstime",
  "istock",
  "freepik",
  "123rf",
  "depositphotos",
  "alamy",
  "pond5",
];

/** Simple keyword intent parse. Adobe and generic are the supported targets. */
export function parseIntent(request: string): Intent {
  const text = request.toLowerCase();
  if (/\badobe\b/.test(text)) return { platform: "adobe" };
  const other = OTHER_PLATFORMS.find((p) => text.includes(p));
  if (other) {
    const name = other[0].toUpperCase() + other.slice(1);
    return {
      platform: "generic",
      platformNote: `${name}-specific packaging isn't supported yet, so this run uses the generic metadata package (title + keywords + CSV-ready fields).`,
    };
  }
  return {
    platform: "generic",
    platformNote:
      "No platform named in the request, so this run uses the generic metadata package. Mention Adobe Stock to get the Adobe-format package.",
  };
}

export function buildPlan(intent: Intent, imageCount: number): PlanStep[] {
  const target =
    intent.platform === "adobe" ? "Adobe Stock" : "a generic stock platform";
  return [
    {
      n: 1,
      title: `Read the request (${imageCount} image${imageCount === 1 ? "" : "s"} for ${target})`,
      tool: "Agent intent parser",
      why: "Works out the target platform and your notes before touching any file.",
    },
    {
      n: 2,
      title: "Technical QC per image",
      tool: "sharp (deterministic image analysis)",
      why: "Checks ≥4 MP, JPG/PNG and ≤15 MB — hard upload requirements; failures are flagged with the actual numbers and skipped.",
    },
    {
      n: 3,
      title: "Duplicate check across the batch",
      tool: "Perceptual hash (dHash via sharp)",
      why: "Near-identical images get flagged so you don't submit the same composition twice; the first copy is kept.",
    },
    {
      n: 4,
      title: "Visual QC + title & keywords per image",
      tool: "Vision LLM (Gemini, Groq fallback)",
      why: "Judges visual defects and commercial usability, then writes a title, 25–40 keywords and a category for each surviving image.",
    },
    {
      n: 5,
      title: "Validate the metadata",
      tool: "Deterministic checks",
      why: "Verifies keyword count, title length and confidence; anything shaky is marked “needs review”, never hidden.",
    },
    {
      n: 6,
      title: "Batch summary — stop for your confirmation",
      tool: "Agent",
      why: "Nothing is packaged or renamed until you approve the summary; that final step is yours to trigger.",
    },
  ];
}

// ------------------------------------------------------------------- store

export interface StoredImage {
  name: string;
  mimeType: string;
  buffer: Buffer;
  /** dHash from QC, kept server-side for the duplicate phase. */
  dhash: string | null;
}

export interface StoredRun {
  state: RunState;
  images: StoredImage[];
  createdAtMs: number;
  /** Cached ZIP after confirmation, for idempotent re-download (S5b). */
  packageZip?: Buffer;
  /** True while buildPackage is running; guards double-confirm races. */
  packaging?: boolean;
}

// Survive dev HMR module reloads; one store per server process.
const globalStore = globalThis as typeof globalThis & {
  __microstopRuns?: Map<string, StoredRun>;
};
const runs: Map<string, StoredRun> =
  globalStore.__microstopRuns ?? (globalStore.__microstopRuns = new Map());

function sweepRuns(now: number) {
  for (const [id, run] of runs) {
    if (now - run.createdAtMs > RUN_TTL_MS) runs.delete(id);
  }
  while (runs.size >= MAX_STORED_RUNS) {
    const oldest = runs.keys().next().value;
    if (!oldest) break;
    runs.delete(oldest);
  }
}

export function getRun(id: string): RunState | null {
  sweepRuns(Date.now());
  return runs.get(id)?.state ?? null;
}

/**
 * Server-only accessor to the full stored run (state + image buffers).
 * The S5b package/cancel routes use it to enforce the confirmation gate
 * and hand buffers to the packager. Never serialize this to the client —
 * use getRun() for anything user-facing.
 */
export function getStoredRun(id: string): StoredRun | null {
  sweepRuns(Date.now());
  return runs.get(id) ?? null;
}

function clearBuffers(stored: StoredRun): void {
  for (const image of stored.images) image.buffer = Buffer.alloc(0);
}

/**
 * Mark a run completed after the user confirmed and the ZIP was built.
 * The ZIP is cached for idempotent re-download (each download still needs
 * an explicit confirm); raw image buffers are freed.
 */
export function completeRun(
  id: string,
  info: PackageInfo,
  zip: Buffer,
): RunState | null {
  const stored = runs.get(id);
  if (!stored) return null;
  stored.packageZip = zip;
  stored.state.package = info;
  stored.state.status = "completed";
  stored.state.retryable = false;
  stored.state.summary = summarize(stored.state);
  clearBuffers(stored);
  return stored.state;
}

/**
 * Cancel a run at the confirmation gate: no package is created and the
 * image buffers are dropped. Returns null for an unknown run.
 */
export function cancelRun(id: string): RunState | null {
  const stored = runs.get(id);
  if (!stored) return null;
  stored.state.status = "cancelled";
  stored.state.retryable = false;
  stored.state.summary = summarize(stored.state);
  clearBuffers(stored);
  return stored.state;
}

// --------------------------------------------------------------- rate limit

const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX_RUNS = 10;
const rateHits = new Map<string, number[]>();

/** Simple per-IP run limit. Returns false when the caller should get a 429. */
export function allowRun(ip: string): boolean {
  const now = Date.now();
  const hits = (rateHits.get(ip) ?? []).filter((t) => now - t < RATE_WINDOW_MS);
  if (hits.length >= RATE_MAX_RUNS) {
    rateHits.set(ip, hits);
    return false;
  }
  hits.push(now);
  rateHits.set(ip, hits);
  return true;
}

// ------------------------------------------------------------------ runner

type Emit = (state: RunState) => void;

function snapshot(state: RunState): RunState {
  return JSON.parse(JSON.stringify(state)) as RunState;
}

function englishFlag(
  code: string,
  qc: { width: number | null; height: number | null; megapixels: number | null; format: string | null; sizeBytes: number },
): string {
  switch (code) {
    case "unreadable":
      return "Unreadable — the file is corrupt or not an image.";
    case "undersized":
      return `Undersized — ${qc.width}×${qc.height} (${qc.megapixels?.toFixed(2)} MP), below the 4 MP minimum.`;
    case "unsupported-format":
      return `Unsupported format (${(qc.format ?? "?").toUpperCase()}) — only JPG/PNG are accepted.`;
    case "too-large":
      return `Too large — ${(qc.sizeBytes / 1024 / 1024).toFixed(1)} MB, over the 15 MB limit.`;
    default:
      return code;
  }
}

function summarize(state: RunState): RunSummary {
  const count = (s: ImageState["status"]) =>
    state.images.filter((i) => i.status === s).length;
  const pending = count("waiting") + count("running");
  return {
    total: state.images.length,
    passed: count("passed"),
    flagged: count("flagged"),
    failed: count("failed"),
    needsReview: count("needs-review"),
    pending,
    readyForConfirmation:
      state.status === "awaiting-confirmation" && pending === 0,
    titles: state.images
      .filter((i) => i.vision && i.status !== "flagged")
      .map((i) => ({ name: i.name, title: i.vision!.title })),
  };
}

export function createRun(
  request: string,
  files: { name: string; mimeType: string; buffer: Buffer }[],
): RunState {
  sweepRuns(Date.now());
  const intent = parseIntent(request);
  const state: RunState = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    request,
    platform: intent.platform,
    platformNote: intent.platformNote,
    plan: buildPlan(intent, files.length),
    status: "running",
    retryable: false,
    images: files.map((f, index) => ({
      index,
      name: f.name,
      sizeBytes: f.buffer.length,
      status: "waiting",
      flags: [],
      steps: {
        qc: { status: "waiting" },
        duplicate: { status: "waiting" },
        vision: { status: "waiting" },
        validation: { status: "waiting" },
      },
    })),
  };
  runs.set(state.id, {
    state,
    createdAtMs: Date.now(),
    images: files.map((f) => ({ ...f, dhash: null })),
  });
  return state;
}

/**
 * Execute (or resume) a run, emitting a full state snapshot after every
 * step change. Resuming skips finished images and re-runs only the vision
 * phase for images that never completed it.
 */
export async function executeRun(id: string, emit: Emit): Promise<void> {
  const stored = runs.get(id);
  if (!stored) throw new Error(`unknown run ${id}`);
  const { state } = stored;
  if (state.status === "completed" || state.status === "cancelled") {
    throw new Error(`run ${id} is already ${state.status} and cannot run again`);
  }
  try {
    await executePhases(stored, emit);
  } catch (err) {
    // Safe failure for the unexpected (S7): never leave a run wedged in
    // "running" with retry refused. In-flight steps go back to waiting so
    // a retry redoes exactly the unfinished work; finished images keep
    // their results and no metadata is invented. Details stay server-side.
    console.error(`executeRun ${id} failed unexpectedly:`, err);
    for (const img of state.images) {
      for (const step of Object.values(img.steps)) {
        if (step.status === "running") step.status = "waiting";
      }
      if (img.status === "running") img.status = "waiting";
    }
    state.status = "stopped";
    state.retryable = true;
    state.error =
      "The agent hit an unexpected internal error and stopped cleanly. " +
      "Images already processed keep their results; nothing was packaged. " +
      "Retry to resume from where it stopped.";
    state.summary = summarize(state);
    try {
      emit(snapshot(state));
    } catch {
      // Listener already gone; the stored state above is what matters.
    }
  }
}

async function executePhases(stored: StoredRun, emit: Emit): Promise<void> {
  const { state } = stored;
  const send = () => emit(snapshot(state));

  state.status = "running";
  state.error = undefined;
  state.retryable = false;
  send();

  // Phase 1 — technical QC for every image not yet checked.
  for (const img of state.images) {
    if (img.steps.qc.status !== "waiting") continue;
    img.status = "running";
    img.steps.qc.status = "running";
    send();
    const qc = await qcAnalyze(stored.images[img.index].buffer);
    stored.images[img.index].dhash = qc.dhash;
    img.qc = {
      width: qc.width,
      height: qc.height,
      megapixels: qc.megapixels,
      format: qc.format,
      colorspace: qc.colorspace,
      sharpnessEstimate: qc.sharpnessEstimate,
    };
    if (!qc.ok) {
      img.flags = qc.flags.map((f) => ({
        code: f.code,
        message: englishFlag(f.code, qc),
      }));
      img.steps.qc = {
        status: "flagged",
        detail: img.flags.map((f) => f.message).join(" "),
      };
      img.steps.duplicate.status = "skipped";
      img.steps.vision.status = "skipped";
      img.steps.validation.status = "skipped";
      img.status = "flagged";
    } else {
      img.steps.qc = {
        status: "passed",
        detail: `${qc.width}×${qc.height} · ${qc.megapixels?.toFixed(2)} MP · ${(qc.format ?? "").toUpperCase()} · ${(qc.sizeBytes / 1024).toFixed(0)} KB`,
      };
      img.status = "waiting";
    }
    send();
  }

  // Phase 2 — duplicates among QC survivors (first copy kept).
  const kept: { name: string; dhash: string }[] = [];
  for (const img of state.images) {
    if (img.steps.qc.status !== "passed") continue;
    if (img.steps.duplicate.status === "passed") {
      const d = stored.images[img.index].dhash;
      if (d) kept.push({ name: img.name, dhash: d });
      continue;
    }
    if (img.steps.duplicate.status !== "waiting") continue;
    img.status = "running";
    img.steps.duplicate.status = "running";
    send();
    const dhash = stored.images[img.index].dhash;
    const dup = dhash
      ? kept.find((k) => isDuplicateHash(k.dhash, dhash))
      : undefined;
    if (dup && dhash) {
      const distance = hammingDistance(dup.dhash, dhash);
      img.duplicateOf = dup.name;
      img.flags.push({
        code: "duplicate",
        message: `Duplicate of “${dup.name}” (perceptual-hash distance ${distance}/64) — the first copy is kept, this one is excluded.`,
      });
      img.steps.duplicate = {
        status: "flagged",
        detail: `Near-identical to “${dup.name}” (hash distance ${distance}/64).`,
      };
      img.steps.vision.status = "skipped";
      img.steps.validation.status = "skipped";
      img.status = "flagged";
    } else {
      img.steps.duplicate = {
        status: "passed",
        detail: "No near-duplicate earlier in the batch.",
      };
      img.status = "waiting";
      if (dhash) kept.push({ name: img.name, dhash });
    }
    send();
  }

  // Phase 3 — vision + validation per survivor, sequentially.
  for (const img of state.images) {
    if (img.steps.duplicate.status !== "passed") continue;
    // Fully finished (vision + validation) images are skipped on retry.
    // Vision done but validation interrupted: re-validate the stored
    // metadata below without paying for another vision call.
    const visionDone = img.steps.vision.status === "passed" && !!img.vision;
    if (
      visionDone &&
      (img.steps.validation.status === "passed" ||
        img.steps.validation.status === "flagged")
    ) {
      continue;
    }
    img.status = "running";
    img.error = undefined;
    if (!visionDone) img.steps.vision = { status: "running" };
    img.steps.validation = { status: "waiting" };
    send();

    let r: {
      defects: string[];
      commercial_ok: boolean;
      confidence: number;
      title: string;
      keywords: string[];
    };
    if (visionDone) {
      const v = img.vision!;
      r = {
        defects: v.defects,
        commercial_ok: v.commercialOk,
        confidence: v.confidence,
        title: v.title,
        keywords: v.keywords,
      };
    } else {
      const format = img.qc?.format;
      const mimeType =
        format === "png" ? "image/png" : format === "jpeg" ? "image/jpeg" : stored.images[img.index].mimeType;
      const outcome = await visionAnalyze(stored.images[img.index].buffer, mimeType);

      if (!outcome.ok) {
        // Safe failure: stop cleanly, keep state, never invent metadata.
        img.steps.vision = { status: "failed", detail: outcome.reason };
        img.steps.validation.status = "skipped";
        img.status = "failed";
        img.error = outcome.reason;
        state.status = "stopped";
        state.retryable = true;
        state.error =
          `Stopped at “${img.name}”: ${outcome.reason} ` +
          "Images already processed keep their results; nothing was packaged. Fix the cause and retry to resume from here.";
        state.summary = summarize(state);
        send();
        return;
      }

      r = outcome.result;
      img.vision = {
        subject: outcome.result.subject,
        defects: r.defects,
        commercialOk: r.commercial_ok,
        confidence: r.confidence,
        title: r.title,
        keywords: r.keywords,
        category: outcome.result.category,
        provider: `${outcome.provider} (${outcome.model})`,
        warnings: outcome.warnings,
      };
      img.steps.vision = {
        status: "passed",
        detail: `${r.keywords.length} keywords · confidence ${Math.round(r.confidence * 100)}% · ${outcome.provider}`,
      };
      send();
    }

    // Phase 4 (per image) — deterministic validation of the metadata.
    img.steps.validation.status = "running";
    send();
    const problems: string[] = [];
    if (r.keywords.length < 25) problems.push(`only ${r.keywords.length} keywords (target 25–40)`);
    if (r.title.length > 200) problems.push("title over 200 characters");
    if (new Set(r.keywords).size !== r.keywords.length) problems.push("duplicate keywords");
    if (r.confidence < 0.6) problems.push(`low confidence (${Math.round(r.confidence * 100)}%)`);
    if (r.defects.length > 0) problems.push(`${r.defects.length} visual defect(s) reported`);

    if (!r.commercial_ok) {
      if (!img.flags.some((f) => f.code === "not-commercial")) {
        img.flags.push({
          code: "not-commercial",
          message:
            "Vision QC judged this not commercially usable" +
            (r.defects.length ? `: ${r.defects.join("; ")}` : "."),
        });
      }
      img.steps.validation = {
        status: "flagged",
        detail: "Excluded from the package (not commercially usable).",
      };
      img.status = "flagged";
    } else if (problems.length > 0) {
      img.steps.validation = {
        status: "flagged",
        detail: `Needs review: ${problems.join("; ")}.`,
      };
      img.status = "needs-review";
    } else {
      img.steps.validation = {
        status: "passed",
        detail: `${r.keywords.length} keywords, title ${r.title.length} chars, confidence ${Math.round(r.confidence * 100)}%.`,
      };
      img.status = "passed";
    }
    send();
  }

  state.status = "awaiting-confirmation";
  state.summary = summarize(state);
  send();
}
