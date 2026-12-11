/**
 * GET /api/runs/[id] — current run-state snapshot (polling / S5 handoff).
 * Runs live in server memory only and expire after ~30 minutes.
 */
import { getRun } from "@/lib/agent";
import { jsonError } from "@/lib/run-stream";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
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
  return Response.json(state);
}
