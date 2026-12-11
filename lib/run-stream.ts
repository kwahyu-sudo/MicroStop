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
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const emit = (state: RunState) => {
        controller.enqueue(
          encoder.encode(`event: run\ndata: ${JSON.stringify(state)}\n\n`),
        );
      };
      try {
        await executeRun(runId, emit);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        controller.enqueue(
          encoder.encode(
            `event: error\ndata: ${JSON.stringify({ message })}\n\n`,
          ),
        );
      } finally {
        controller.close();
      }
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
