/**
 * Integration tests for the confirmation gate (S5b):
 * POST /api/runs/[id]/package and POST /api/runs/[id]/cancel.
 *
 * The full happy path normally needs a vision API key, so these tests
 * inject an "awaiting-confirmation" run state directly into the run
 * store (via the server-only getStoredRun accessor) and then call the
 * real route handlers. No stubs in production code.
 *
 * Run: npx vitest run lib/package-gate.test.ts
 */
import JSZip from "jszip";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { POST as cancelPost } from "@/app/api/runs/[id]/cancel/route";
import { POST as packagePost } from "@/app/api/runs/[id]/package/route";
import { createRun, getRun, getStoredRun } from "./agent";

let jpeg: Buffer;
let smallJpeg: Buffer;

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

const KEYWORDS = Array.from({ length: 25 }, (_, i) => `keyword ${i + 1}`);

/** A run parked at the gate: 1 passed image + 1 undersized exclusion. */
function injectAwaitingRun(): string {
  const state = createRun("Prepare these images for Adobe Stock upload", [
    { name: "clay-cat.jpg", mimeType: "image/jpeg", buffer: jpeg },
    { name: "tiny.jpg", mimeType: "image/jpeg", buffer: smallJpeg },
  ]);
  const stored = getStoredRun(state.id)!;
  const [passed, flagged] = stored.state.images;
  passed.status = "passed";
  passed.qc = {
    width: 2600,
    height: 1950,
    megapixels: 5.07,
    format: "jpeg",
    colorspace: "srgb",
    sharpnessEstimate: 10,
  };
  passed.vision = {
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
  flagged.status = "flagged";
  flagged.qc = {
    width: 1000,
    height: 1000,
    megapixels: 1,
    format: "jpeg",
    colorspace: "srgb",
    sharpnessEstimate: 10,
  };
  flagged.flags = [
    {
      code: "undersized",
      message: "Undersized — 1000×1000 (1.00 MP), below the 4 MP minimum.",
    },
  ];
  stored.state.status = "awaiting-confirmation";
  stored.state.summary = {
    total: 2,
    passed: 1,
    flagged: 1,
    failed: 0,
    needsReview: 0,
    pending: 0,
    readyForConfirmation: true,
    titles: [{ name: "clay-cat.jpg", title: "Clay Cat Sitting on a Roof" }],
  };
  return state.id;
}

function postPackage(id: string, body?: unknown): Promise<Response> {
  return packagePost(
    new Request(`http://test/api/runs/${id}/package`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    { params: Promise.resolve({ id }) },
  );
}

function postCancel(id: string): Promise<Response> {
  return cancelPost(
    new Request(`http://test/api/runs/${id}/cancel`, { method: "POST" }),
    { params: Promise.resolve({ id }) },
  );
}

describe("confirmation gate: rejections create no ZIP", () => {
  it("404 for an unknown run", async () => {
    const res = await postPackage("no-such-run", { confirm: true });
    expect(res.status).toBe(404);
    expect(res.headers.get("content-type")).toContain("application/json");
  });

  it("409 while the run is not awaiting confirmation", async () => {
    const state = createRun("Prepare for Adobe Stock", [
      { name: "a.jpg", mimeType: "image/jpeg", buffer: jpeg },
    ]);
    expect(state.status).toBe("running");
    const res = await postPackage(state.id, { confirm: true });
    expect(res.status).toBe(409);
    expect(res.headers.get("content-type")).not.toContain("application/zip");
  });

  it("400 without explicit confirm:true, run stays at the gate", async () => {
    const id = injectAwaitingRun();
    for (const body of [undefined, {}, { confirm: "yes" }, { confirm: 1 }]) {
      const res = await postPackage(id, body);
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).not.toContain("application/zip");
      const data = (await res.json()) as { error: string };
      expect(data.error).toContain("Explicit confirmation required");
    }
    expect(getRun(id)?.status).toBe("awaiting-confirmation");
    expect(getRun(id)?.package).toBeUndefined();
  });

  it("409 when no image passed QC", async () => {
    const id = injectAwaitingRun();
    const stored = getStoredRun(id)!;
    stored.state.images[0].status = "flagged";
    stored.state.images[0].vision = undefined;
    const res = await postPackage(id, { confirm: true });
    expect(res.status).toBe(409);
    expect(getRun(id)?.status).toBe("awaiting-confirmation");
  });
});

describe("confirmation gate: explicit yes builds the package", () => {
  it("200 ZIP with JPG+XMP, metadata.csv, qc-report.md; run completed", async () => {
    const id = injectAwaitingRun();
    const res = await postPackage(id, { confirm: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/zip");
    expect(res.headers.get("content-disposition")).toContain(
      'filename="microstop-package-adobe.zip"',
    );
    const files = JSON.parse(
      decodeURIComponent(res.headers.get("x-microstop-files")!),
    ) as { filename: string }[];
    expect(files).toHaveLength(1);
    expect(files[0].filename).toBe("clay-cat-sitting-on-a-roof-01.jpg");

    const zipBuffer = Buffer.from(await res.arrayBuffer());
    expect(zipBuffer.subarray(0, 2).toString()).toBe("PK");
    const zip = await JSZip.loadAsync(zipBuffer);
    expect(Object.keys(zip.files).sort()).toEqual([
      "clay-cat-sitting-on-a-roof-01.jpg",
      "metadata.csv",
      "qc-report.md",
    ]);
    const csv = await zip.file("metadata.csv")!.async("string");
    expect(csv).toContain("filename,title,keywords,category");
    expect(csv).toContain("Clay Cat Sitting on a Roof");
    const jpg = await zip
      .file("clay-cat-sitting-on-a-roof-01.jpg")!
      .async("nodebuffer");
    expect(jpg.toString("utf8")).toContain("<dc:title>");
    expect(jpg.toString("utf8")).toContain("Clay Cat Sitting on a Roof");
    const report = await zip.file("qc-report.md")!.async("string");
    expect(report).toContain("tiny.jpg");
    expect(report).toContain("undersized");

    const after = getRun(id)!;
    expect(after.status).toBe("completed");
    expect(after.package?.filename).toBe("microstop-package-adobe.zip");
    expect(after.package?.files).toHaveLength(1);
  });

  it("second call: rejected without confirm, idempotent with confirm", async () => {
    const id = injectAwaitingRun();
    const first = await postPackage(id, { confirm: true });
    const firstBytes = Buffer.from(await first.arrayBuffer());

    const noConfirm = await postPackage(id, {});
    expect(noConfirm.status).toBe(400);

    const again = await postPackage(id, { confirm: true });
    expect(again.status).toBe(200);
    const againBytes = Buffer.from(await again.arrayBuffer());
    expect(againBytes.equals(firstBytes)).toBe(true);
  });
});

describe("cancel at the gate", () => {
  it("cancels, creates no package, and blocks later packaging", async () => {
    const id = injectAwaitingRun();
    const res = await postCancel(id);
    expect(res.status).toBe(200);
    const state = (await res.json()) as { status: string };
    expect(state.status).toBe("cancelled");
    expect(getRun(id)?.package).toBeUndefined();

    const pkg = await postPackage(id, { confirm: true });
    expect(pkg.status).toBe(409);

    const again = await postCancel(id); // idempotent
    expect(again.status).toBe(200);
  });

  it("404 for an unknown run", async () => {
    const res = await postCancel("no-such-run");
    expect(res.status).toBe(404);
  });
});
