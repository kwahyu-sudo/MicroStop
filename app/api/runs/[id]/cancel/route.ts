/**
 * POST /api/runs/[id]/cancel — say no at the confirmation gate (S5b).
 *
 * Only an "awaiting-confirmation" run can be cancelled; cancelling drops
 * the image buffers and creates no package. Cancelling an already
 * cancelled run is idempotent (200 with the same state). A completed run
 * cannot be cancelled — its package already exists.
 */
import { cancelRun, getStoredRun } from "@/lib/agent";
import { jsonError } from "@/lib/run-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(
  _req: Request,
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
  if (state.status === "cancelled") {
    return Response.json(state);
  }
  if (state.status === "completed") {
    return jsonError(
      409,
      "This run already produced its package after your confirmation, so it cannot be cancelled.",
    );
  }
  if (state.status !== "awaiting-confirmation") {
    return jsonError(
      409,
      "Only a run waiting at the confirmation gate can be cancelled.",
    );
  }
  return Response.json(cancelRun(id));
}
