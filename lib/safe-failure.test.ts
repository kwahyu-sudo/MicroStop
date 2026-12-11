/**
 * S7 safe-failure regression tests (judge variations):
 * - a listener that dies mid-run must not wedge the run in "running"
 * - zero-byte files are flagged unreadable, never silently dropped
 * - package-creation failure returns a clean generic message
 * - vision done + validation interrupted re-validates without a new
 *   vision call (proven by deleting the API keys from env)
 *
 * Run: npx vitest run lib/safe-failure.test.ts
 */
import sharp from "sharp";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { POST as runsPost } from "@/app/api/runs/route";
import { POST as packagePost } from "@/app/api/runs/[id]/package/route";
import { createRun, executeRun, getRun, getStoredRun } from "./agent";
import { streamRun } from "./run-stream";
import type { RunState } from "./run-types";

let jpeg: Buffer; // 2600x1950 = 5.07 MP, passes QC
let smallJpeg: Buffer; // 1000x1000 = 1 MP, undersized

beforeAll(async () => {
  jpeg = await sharp({
    create: { width: 2600, height: 1950, channels: 3, background: "#b45309" },
  })
    .jpeg()
    .toBuffer();
  smallJpeg = await sharp({
    create: { width: 1000, height: 1000, channels: 3, background: "#57534e" },
  })
    .jpeg()
    .toBuffer();
});

beforeEach(() => {
  // Vision must fail fast and deterministically in these tests.
  delete process.env.GEMINI_API_KEY;
  delete process.env.GROQ_API_KEY;
});

const KEYWORDS = Array.from({ length: 25 }, (_, i) => `keyword ${i + 1}`);

function lastState(sseText: string): RunState {
  const states = [...sseText.matchAll(/^data: (.*)$/gm)]
    .map((m) => JSON.parse(m[1]) as RunState)
    .filter((s) => s && typeof s === "object" && "images" in s);
  return states.at(-1)!;
}

describe("disconnect / dead listener (S7 bug: run wedged in running)", () => {
  it("executeRun stops cleanly and retryable when emit throws mid-run", async () => {
    const state = createRun("Prepare for Adobe Stock", [
      { name: "a.jpg", mimeType: "image/jpeg", buffer: jpeg },
    ]);
    let calls = 0;
    await executeRun(state.id, () => {
      calls++;
      if (calls >= 2) throw new Error("listener gone");
    });
    const after = getRun(state.id)!;
    expect(after.status).toBe("stopped");
    expect(after.retryable).toBe(true);
    expect(after.error).toContain("stopped cleanly");
    expect(after.images[0].status).not.toBe("running");
    // Retry with a healthy listener reaches the normal clean stop
    // (no vision key), proving the run is not dead-ended.
    await executeRun(state.id, () => {});
    const retried = getRun(state.id)!;
    expect(retried.status).toBe("stopped");
    expect(retried.error).toContain("No vision API key");
  });

  it("cancelling the SSE stream still lets the run reach a terminal state", async () => {
    const state = createRun("Prepare for Adobe Stock", [
      { name: "a.jpg", mimeType: "image/jpeg", buffer: jpeg },
      { name: "b.jpg", mimeType: "image/jpeg", buffer: smallJpeg },
    ]);
    const res = streamRun(state.id);
    const reader = res.body!.getReader();
    await reader.read(); // first snapshot, then "refresh the tab"
    await reader.cancel();
    const deadline = Date.now() + 10_000;
    let status = getRun(state.id)!.status;
    while (status === "running" && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
      status = getRun(state.id)!.status;
    }
    expect(status).toBe("stopped"); // vision: no key -> clean stop
    expect(getRun(state.id)!.retryable).toBe(true);
  });
});

describe("zero-byte file in a batch", () => {
  it("is flagged unreadable and counted, not silently dropped", async () => {
    const form = new FormData();
    form.set("request", "Prepare these for Adobe Stock");
    form.append("images", new File([], "empty.jpg", { type: "image/jpeg" }));
    form.append(
      "images",
      new File([new Uint8Array(smallJpeg)], "tiny.jpg", { type: "image/jpeg" }),
    );
    const res = await runsPost(
      new Request("http://test/api/runs", { method: "POST", body: form }),
    );
    expect(res.status).toBe(200);
    const final = lastState(await res.text());
    expect(final.status).toBe("awaiting-confirmation");
    expect(final.images).toHaveLength(2);
    expect(final.images[0].name).toBe("empty.jpg");
    expect(final.images[0].status).toBe("flagged");
    expect(final.images[0].flags[0].code).toBe("unreadable");
    expect(final.images[0].flags[0].message).toContain("Unreadable");
    expect(final.images[1].flags[0].code).toBe("undersized");
  });
});

describe("package creation failure", () => {
  it("500 with a clean generic message; run stays at the gate", async () => {
    const state = createRun("Prepare for Adobe Stock", [
      { name: "broken.jpg", mimeType: "image/jpeg", buffer: Buffer.from("not a jpeg") },
    ]);
    const stored = getStoredRun(state.id)!;
    const img = stored.state.images[0];
    img.status = "passed";
    img.vision = {
      subject: "broken",
      defects: [],
      commercialOk: true,
      confidence: 0.9,
      title: "Broken Image",
      keywords: KEYWORDS,
      category: "Food",
      provider: "test-injected",
      warnings: [],
    };
    stored.state.status = "awaiting-confirmation";

    const res = await packagePost(
      new Request(`http://test/api/runs/${state.id}/package`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      }),
      { params: Promise.resolve({ id: state.id }) },
    );
    expect(res.status).toBe(500);
    const data = (await res.json()) as { error: string };
    expect(data.error).toContain("Package creation failed unexpectedly");
    expect(data.error).not.toMatch(/embedXmp|malformed|SOI|sharp/i);
    expect(getRun(state.id)!.status).toBe("awaiting-confirmation");
    expect(getRun(state.id)!.package).toBeUndefined();
  });
});

describe("vision done, validation interrupted", () => {
  it("retry re-validates stored metadata without a vision call", async () => {
    const state = createRun("Prepare for Adobe Stock", [
      { name: "a.jpg", mimeType: "image/jpeg", buffer: jpeg },
    ]);
    const stored = getStoredRun(state.id)!;
    const img = stored.state.images[0];
    img.steps.qc = { status: "passed" };
    img.steps.duplicate = { status: "passed" };
    img.steps.vision = { status: "passed" };
    img.steps.validation = { status: "waiting" }; // interrupted here
    img.vision = {
      subject: "clay cat",
      defects: [],
      commercialOk: true,
      confidence: 0.92,
      title: "Clay Cat Sitting on a Roof",
      keywords: KEYWORDS,
      category: "Animals",
      provider: "test-injected",
      warnings: [],
    };
    stored.state.status = "stopped";
    stored.state.retryable = true;

    // No API keys in env: any vision call would stop the run.
    await executeRun(state.id, () => {});
    const after = getRun(state.id)!;
    expect(after.status).toBe("awaiting-confirmation");
    expect(after.images[0].status).toBe("passed");
    expect(after.images[0].steps.validation.status).toBe("passed");
  });
});
