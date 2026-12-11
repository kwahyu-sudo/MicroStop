/**
 * POST /api/runs/[id]/retry — resume a cleanly stopped run.
 * Finished images keep their results; vision resumes at the image where
 * the run stopped. Responds with the same SSE snapshot stream as POST
 * /api/runs. No re-upload needed (buffers are still in server memory).
 */
import { getRun } from "@/lib/agent";
import { jsonError, streamRun } from "@/lib/run-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export async function POST(
  _req: Request,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  const { id } = await params;
  const state = getRun(id);
  if (!state) {
    return jsonError(
      404,
      "Run not found — it may have expired (runs are kept in server memory for about 30 minutes). Start a new run.",
    );
  }
  if (state.status === "running") {
    return jsonError(409, "This run is already in progress.");
  }
  if (state.status === "awaiting-confirmation") {
    return jsonError(409, "This run already finished and is awaiting your confirmation.");
  }
  if (state.status === "completed") {
    return jsonError(409, "This run already produced its package. Start a new run for another batch.");
  }
  if (state.status === "cancelled") {
    return jsonError(409, "This run was cancelled at the confirmation gate. Start a new run for another batch.");
  }
  return streamRun(id);
}
