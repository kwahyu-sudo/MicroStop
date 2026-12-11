/**
 * POST /api/runs/[id]/package — the confirmation gate (S5b, spec §2 #4).
 *
 * Contract:
 * - Unknown run                                  -> 404
 * - Body without explicit {"confirm": true}      -> 400, no ZIP is created
 * - Run not "awaiting-confirmation"              -> 409, no ZIP is created
 *   (running / stopped / cancelled)
 * - No image passed QC                           -> 409, nothing to package
 * - Awaiting confirmation + {"confirm": true}    -> 200 ZIP download
 *   (Content-Disposition attachment,
 *    filename microstop-package-<platform>.zip,
 *    X-MicroStop-Files header: URI-encoded JSON list of packaged files);
 *   the run becomes "completed".
 * - Second call on a completed run WITH {"confirm": true} is idempotent:
 *   it re-downloads the exact same cached ZIP. Without confirm it is
 *   rejected like any other call — every download needs an explicit yes.
 *
 * MicroStop never uploads to the user's Adobe (or any stock) account;
 * this endpoint only prepares the publish-ready package for download.
 */
import { completeRun, getStoredRun } from "@/lib/agent";
import { buildPackage, type QcSummaryEntry } from "@/lib/packager";
import { jsonError } from "@/lib/run-stream";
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

export async function POST(
  req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const stored = getStoredRun(id);
  if (!stored) {
    return jsonError(
      404,
      "Run not found — it may have expired (runs are kept in server memory for about 30 minutes). Start a new run.",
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
  if (!confirmed) {
    return jsonError(
      400,
      'Explicit confirmation required: send {"confirm": true} to create the upload package. No package was created.',
    );
  }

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
    const result = await buildPackage({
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
    const info: PackageInfo = {
      filename: `microstop-package-${state.platform}.zip`,
      files: result.files,
      createdAt: new Date().toISOString(),
    };
    completeRun(id, info, result.zip);
    return zipResponse(result.zip, info);
  } catch (err) {
    // Safe failure: run stays awaiting-confirmation, user can confirm
    // again. Internal error detail stays in the server log (S7).
    console.error(`package creation failed for run ${id}:`, err);
    return jsonError(
      500,
      "Package creation failed unexpectedly. Nothing was finalized; the run is still awaiting your confirmation, so you can try again.",
    );
  } finally {
    stored.packaging = false;
  }
}
