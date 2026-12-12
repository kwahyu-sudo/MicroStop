/**
 * POST /api/runs/[id]/package — the confirmation gate (S5b, spec §2 #4).
 *
 * Stateless-first (serverless fix): the run created by POST /api/runs may
 * live in a different function instance than this request, so confirmation
 * must not depend on server memory. The browser resubmits multipart:
 *   confirm=true, run=<final run-state JSON>, images=<prepared files,
 *   same order as run.images>
 * The payload is validated/sanitized (lib/stateless-package.ts) and the
 * ZIP is rebuilt from it. Re-confirming a completed run the same way
 * re-downloads an equivalent ZIP.
 *
 * Legacy JSON path ({"confirm": true}) still works when the run happens
 * to be in this instance's memory, including the cached-ZIP re-download.
 *
 * Contract:
 * - No explicit confirm                          -> 400, no ZIP created
 * - Run not awaiting-confirmation/completed      -> 409, no ZIP created
 * - No image passed QC                           -> 409, nothing to package
 * - Unknown run + JSON-only body                 -> 404
 * - Confirmed                                    -> 200 ZIP download
 *   (Content-Disposition attachment,
 *    filename microstop-package-<platform>.zip,
 *    X-MicroStop-Files header: URI-encoded JSON list of packaged files)
 *
 * MicroStop never uploads to the user's Adobe (or any stock) account;
 * this endpoint only prepares the publish-ready package for download.
 */
import { completeRun, getStoredRun } from "@/lib/agent";
import { buildPackage, type QcSummaryEntry } from "@/lib/packager";
import { jsonError } from "@/lib/run-stream";
import {
  PackagePayloadError,
  parseStatelessPackage,
} from "@/lib/stateless-package";
import type { PackageInfo } from "@/lib/run-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 120;

function zipResponse(zip: Buffer, info: PackageInfo): Response {
  return new Response(new Uint8Array(zip), {
    status: 200,
    headers: {
      "content-type": "application/zip",
      "content-disposition": `attachment; filename="${info.filename}"`,
      "content-length": String(zip.length),
      "x-microstop-files": encodeURIComponent(JSON.stringify(info.files)),
      "cache-control": "no-store",
    },
  });
}

const CONFIRM_REQUIRED =
  'Explicit confirmation required: confirm the batch summary to create the upload package. No package was created.';

async function buildAndRespond(
  id: string,
  input: Parameters<typeof buildPackage>[0],
): Promise<Response> {
  try {
    const result = await buildPackage(input);
    const info: PackageInfo = {
      filename: `microstop-package-${input.platform}.zip`,
      files: result.files,
      createdAt: new Date().toISOString(),
    };
    // Best effort: keep this instance's copy consistent if it has the run.
    completeRun(id, info, result.zip);
    return zipResponse(result.zip, info);
  } catch (err) {
    // Safe failure: nothing finalized; the user can confirm again.
    // Internal error detail stays in the server log (S7).
    console.error(`package creation failed for run ${id}:`, err);
    return jsonError(
      500,
      "Package creation failed unexpectedly. Nothing was finalized; you can confirm again to retry.",
    );
  }
}

/** Stateless path: browser resubmits prepared files + final run state. */
async function packageFromResubmission(
  id: string,
  req: Request,
): Promise<Response> {
  let form: FormData;
  try {
    form = await req.formData();
  } catch {
    return jsonError(400, "Expected a multipart confirmation with the run state and image files.");
  }
  if (form.get("confirm") !== "true") return jsonError(400, CONFIRM_REQUIRED);

  const files = form
    .getAll("images")
    .filter((f): f is File => f instanceof File);
  const buffers = await Promise.all(
    files.map(async (f) => ({
      name: f.name || "image",
      buffer: Buffer.from(await f.arrayBuffer()),
    })),
  );

  let parsed;
  try {
    parsed = parseStatelessPackage(form.get("run"), buffers);
  } catch (err) {
    if (err instanceof PackagePayloadError) return jsonError(err.status, err.message);
    throw err;
  }
  return buildAndRespond(id, parsed);
}

/** Legacy path: {"confirm": true} against a run in this instance's memory. */
async function packageFromStoredRun(
  id: string,
  req: Request,
): Promise<Response> {
  const stored = getStoredRun(id);
  if (!stored) {
    return jsonError(
      404,
      "Run not found on this server instance. Confirm from the results screen (it resubmits the batch), or start a new run.",
    );
  }
  const { state } = stored;

  let body: unknown = null;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  const confirmed =
    typeof body === "object" &&
    body !== null &&
    (body as { confirm?: unknown }).confirm === true;
  if (!confirmed) return jsonError(400, CONFIRM_REQUIRED);

  // Idempotent re-download: same cached ZIP, still needs the explicit yes.
  if (state.status === "completed" && stored.packageZip && state.package) {
    return zipResponse(stored.packageZip, state.package);
  }
  if (state.status !== "awaiting-confirmation") {
    const why =
      state.status === "cancelled"
        ? "This run was cancelled at the confirmation gate, so no package exists. Start a new run to prepare a package."
        : state.status === "running"
          ? "This run is still working. Wait for the batch summary, then confirm."
          : "This run stopped before finishing, so there is nothing to confirm yet. Retry the run first.";
    return jsonError(409, why);
  }
  if (stored.packaging) {
    return jsonError(409, "The package for this run is already being created.");
  }

  const includable = state.images.filter(
    (img) =>
      (img.status === "passed" || img.status === "needs-review") && img.vision,
  );
  if (includable.length === 0) {
    return jsonError(
      409,
      "No image in this batch passed QC, so there is nothing to package. Fix the flagged images and start a new run.",
    );
  }

  const qcSummary: QcSummaryEntry[] = state.images.map((img) => {
    const included = includable.includes(img);
    const flags = [...img.flags];
    if (img.status === "needs-review") {
      flags.push({
        code: "needs-review",
        message:
          img.steps.validation.detail ??
          "Included, but marked needs review — check the metadata before uploading.",
      });
    }
    return {
      originalFilename: img.name,
      status: included ? "passed" : "flagged",
      width: img.qc?.width ?? null,
      height: img.qc?.height ?? null,
      megapixels: img.qc?.megapixels ?? null,
      flags,
      title: img.vision?.title ?? null,
      keywordCount: img.vision?.keywords.length ?? null,
    };
  });

  stored.packaging = true;
  try {
    return await buildAndRespond(id, {
      platform: state.platform,
      qcSummary,
      images: includable.map((img) => ({
        originalFilename: img.name,
        buffer: stored.images[img.index].buffer,
        title: img.vision!.title,
        keywords: img.vision!.keywords,
        category: img.vision!.category,
      })),
    });
  } finally {
    stored.packaging = false;
  }
}

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const contentType = req.headers.get("content-type") ?? "";
  return contentType.includes("multipart/form-data")
    ? packageFromResubmission(id, req)
    : packageFromStoredRun(id, req);
}
