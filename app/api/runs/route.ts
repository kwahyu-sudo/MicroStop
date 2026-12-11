/**
 * POST /api/runs — start an agent run.
 * Multipart form: `request` (plain-language text, required) + `images`
 * (1–20 JPG/PNG files). Responds with an SSE stream of run-state
 * snapshots (plan first, then per-image progress) until the run reaches
 * awaiting-confirmation or stops cleanly.
 */
import {
  allowRun,
  createRun,
  MAX_FILE_BYTES,
  MAX_IMAGES_PER_RUN,
} from "@/lib/agent";
import { jsonError, streamRun } from "@/lib/run-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

// Hard memory guard: files a bit over the 15 MB QC limit still get a
// proper "too-large" flag from QC; absurd uploads are refused outright.
const HARD_FILE_CAP = MAX_FILE_BYTES * 2;

export async function POST(req: Request): Promise<Response> {
  const ip =
    req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  if (!allowRun(ip)) {
    return jsonError(429, "Too many runs from this address. Wait a few minutes and try again.");
  }

  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError(400, "Expected a multipart form with a request and images.");
  }

  const requestText = String(form.get("request") ?? "").trim();
  if (!requestText) {
    return jsonError(
      400,
      "A plain-language request is required — tell the agent what to prepare (e.g. “Prepare these images for Adobe Stock upload”). Uploading images alone does not start the agent.",
    );
  }
  if (requestText.length > 2000) {
    return jsonError(400, "Request is too long (max 2000 characters).");
  }

  // Zero-byte files are kept on purpose (S7): silently dropping one made
  // the batch count lie. QC flags it "unreadable" and the batch continues,
  // exactly like any other corrupt file.
  const files = form
    .getAll("images")
    .filter((f): f is File => f instanceof File);
  if (files.length === 0) {
    return jsonError(400, "Add at least one JPG or PNG image.");
  }
  if (files.length > MAX_IMAGES_PER_RUN) {
    return jsonError(
      400,
      `Too many images: ${files.length}. One run handles at most ${MAX_IMAGES_PER_RUN}.`,
    );
  }
  const oversized = files.find((f) => f.size > HARD_FILE_CAP);
  if (oversized) {
    return jsonError(
      413,
      `“${oversized.name}” is ${(oversized.size / 1024 / 1024).toFixed(1)} MB — far over the 15 MB per-file limit.`,
    );
  }

  const buffers = await Promise.all(
    files.map(async (f) => ({
      name: f.name || "image",
      mimeType: f.type || "application/octet-stream",
      buffer: Buffer.from(await f.arrayBuffer()),
    })),
  );

  const state = createRun(requestText, buffers);
  return streamRun(state.id);
}
