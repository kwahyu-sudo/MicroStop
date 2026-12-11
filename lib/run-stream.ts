/**
 * SSE response that drives a run: the request stays open while the agent
 * works (keeps the serverless function alive), and every step change is
 * pushed as one `data:` event containing the full run-state snapshot.
 * The same snapshot is available via GET /api/runs/[id] for polling/S5.
 */
import { executeRun } from "./agent";
import type { RunState } from "./run-types";

export function streamRun(runId: string): Response {
  const encoder = new TextEncoder();
  // S7: if the client disconnects mid-run (refresh / closed tab), enqueue
  // on the cancelled stream throws — that used to abort executeRun and
  // wedge the run in "running" forever, with retry refused. Now a gone
  // listener just stops receiving; the run itself finishes (or stops
  // cleanly) and its state stays readable/retryable via the API.
  let listenerGone = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const push = (text: string) => {
        if (listenerGone) return;
        try {
          controller.enqueue(encoder.encode(text));
        } catch {
          listenerGone = true;
        }
      };
      const emit = (state: RunState) => {
        push(`event: run\ndata: ${JSON.stringify(state)}\n\n`);
      };
      try {
        await executeRun(runId, emit);
      } catch (err) {
        // executeRun already turns run failures into a clean stopped
        // state; reaching here means the run itself is not runnable
        // (unknown/completed/cancelled). Never leak internal messages.
        console.error(`streamRun ${runId} failed:`, err);
        push(
          `event: error\ndata: ${JSON.stringify({
            message:
              "This run cannot be started (it may have expired, been cancelled, or already produced its package). Start a new run.",
          })}\n\n`,
        );
      } finally {
        if (!listenerGone) {
          try {
            controller.close();
          } catch {
            // Already closed by the disconnect; nothing to do.
          }
        }
      }
    },
    cancel() {
      listenerGone = true;
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

export function jsonError(status: number, message: string): Response {
  return Response.json({ error: message }, { status });
}
