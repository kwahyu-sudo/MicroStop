/**
 * Tests for the stateless confirmation path: the browser resubmits the
 * prepared files + final run state, and the package endpoint must build
 * the ZIP without the run existing in server memory (serverless fix),
 * while rejecting/sanitizing hostile payloads.
 *
 * Run: npx vitest run lib/stateless-package.test.ts
 */
import JSZip from "jszip";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import { POST as packagePost } from "@/app/api/runs/[id]/package/route";
import {
  PackagePayloadError,
  parseStatelessPackage,
  sanitizeFilename,
} from "./stateless-package";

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

function runState(overrides: Record<string, unknown> = {}) {
  return {
    id: "client-held-run",
    platform: "adobe",
    status: "awaiting-confirmation",
    images: [
      {
        index: 0,
        name: "clay-cat.jpg",
        status: "passed",
        flags: [],
        qc: { width: 2600, height: 1950, megapixels: 5.07 },
        vision: {
          title: "Clay Cat Sitting on a Roof",
          keywords: KEYWORDS,
          category: "Animals",
          commercialOk: true,
        },
      },
      {
        index: 1,
        name: "tiny.jpg",
        status: "flagged",
        flags: [{ code: "undersized", message: "Undersized — 1.00 MP." }],
        qc: { width: 1000, height: 1000, megapixels: 1 },
      },
    ],
    ...overrides,
  };
}

const FILES = () => [
  { name: "clay-cat.jpg", buffer: jpeg },
  { name: "tiny.jpg", buffer: smallJpeg },
];

function postMultipart(
  id: string,
  fields: { confirm?: string; run?: string; files?: { name: string; buffer: Buffer }[] },
): Promise<Response> {
  const form = new FormData();
  if (fields.confirm !== undefined) form.set("confirm", fields.confirm);
  if (fields.run !== undefined) form.set("run", fields.run);
  for (const f of fields.files ?? []) {
    form.append("images", new File([new Uint8Array(f.buffer)], f.name, { type: "image/jpeg" }));
  }
  return packagePost(
    new Request(`http://test/api/runs/${id}/package`, { method: "POST", body: form }),
    { params: Promise.resolve({ id }) },
  );
}

describe("stateless package: validation", () => {
  it("accepts a well-formed resubmission", () => {
    const parsed = parseStatelessPackage(JSON.stringify(runState()), FILES());
    expect(parsed.platform).toBe("adobe");
    expect(parsed.images).toHaveLength(1);
    expect(parsed.images[0].title).toBe("Clay Cat Sitting on a Roof");
    expect(parsed.qcSummary).toHaveLength(2);
    expect(parsed.qcSummary[1].status).toBe("flagged");
  });

  it("rejects bad JSON, wrong status, and file-count mismatch", () => {
    expect(() => parseStatelessPackage("{nope", FILES())).toThrow(PackagePayloadError);
    expect(() =>
      parseStatelessPackage(JSON.stringify(runState({ status: "running" })), FILES()),
    ).toThrow(/not awaiting confirmation/);
    expect(() =>
      parseStatelessPackage(JSON.stringify(runState()), FILES().slice(0, 1)),
    ).toThrow(/Expected 2 image file/);
  });

  it("rejects when nothing passed QC (409)", () => {
    const run = runState();
    (run.images[0] as { status: string }).status = "flagged";
    try {
      parseStatelessPackage(JSON.stringify(run), FILES());
      expect.unreachable();
    } catch (err) {
      expect(err).toBeInstanceOf(PackagePayloadError);
      expect((err as PackagePayloadError).status).toBe(409);
    }
  });

  it("caps image count, title and keyword lengths/counts", () => {
    const many = runState({
      images: Array.from({ length: 21 }, (_, i) => ({
        index: i, name: `i${i}.jpg`, status: "flagged", flags: [],
      })),
    });
    expect(() =>
      parseStatelessPackage(JSON.stringify(many), Array.from({ length: 21 }, () => FILES()[0])),
    ).toThrow(/Too many images/);

    const run = runState();
    const vision = run.images[0].vision!;
    vision.title = "T".repeat(1000);
    vision.keywords = Array.from({ length: 200 }, (_, i) => `k${i} ${"x".repeat(200)}`);
    const parsed = parseStatelessPackage(JSON.stringify(run), FILES());
    expect(parsed.images[0].title.length).toBeLessThanOrEqual(300);
    expect(parsed.images[0].keywords.length).toBeLessThanOrEqual(50);
    expect(Math.max(...parsed.images[0].keywords.map((k) => k.length))).toBeLessThanOrEqual(80);
  });

  it("sanitizes path traversal in names and strips control chars", () => {
    expect(sanitizeFilename("../../etc/passwd")).toBe("passwd");
    expect(sanitizeFilename("..\\..\\evil.jpg")).toBe("evil.jpg");
    const run = runState();
    run.images[0].name = "../../../tmp/clay-cat.jpg";
    run.images[0].vision!.title = "Clay\r\nCat\u0000 Title";
    const parsed = parseStatelessPackage(JSON.stringify(run), FILES());
    expect(parsed.images[0].originalFilename).toBe("clay-cat.jpg");
    expect(parsed.images[0].title).toBe("Clay Cat Title");
  });

  it("excludes not-commercial images even if marked passed", () => {
    const run = runState();
    run.images[0].vision!.commercialOk = false;
    expect(() => parseStatelessPackage(JSON.stringify(run), FILES())).toThrow(
      /nothing to package/,
    );
  });
});

describe("stateless package: endpoint without server memory", () => {
  it("200 ZIP for an unknown run id when files+state are resubmitted", async () => {
    const res = await postMultipart("never-seen-by-this-instance", {
      confirm: "true",
      run: JSON.stringify(runState()),
      files: FILES(),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/zip");
    const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
    expect(Object.keys(zip.files).sort()).toEqual([
      "clay-cat-sitting-on-a-roof-01.jpg",
      "metadata.csv",
      "qc-report.md",
    ]);
    const csv = await zip.file("metadata.csv")!.async("string");
    expect(csv.split("\n")[0]).toBe("filename,title,keywords,category");
    expect(csv).toContain("Clay Cat Sitting on a Roof");
    const report = await zip.file("qc-report.md")!.async("string");
    expect(report).toContain("tiny.jpg");
  });

  it("400 without explicit confirm=true, no ZIP", async () => {
    for (const confirm of [undefined, "yes", "1"]) {
      const res = await postMultipart("x", {
        confirm,
        run: JSON.stringify(runState()),
        files: FILES(),
      });
      expect(res.status).toBe(400);
      expect(res.headers.get("content-type")).not.toContain("application/zip");
    }
  });

  it("neutralizes CSV formula injection in titles", async () => {
    const run = runState();
    run.images[0].vision!.title = "=HYPERLINK(evil) Clay Cat";
    const res = await postMultipart("x", {
      confirm: "true",
      run: JSON.stringify(run),
      files: FILES(),
    });
    expect(res.status).toBe(200);
    const zip = await JSZip.loadAsync(Buffer.from(await res.arrayBuffer()));
    const csv = await zip.file("metadata.csv")!.async("string");
    expect(csv).toContain("'=HYPERLINK(evil) Clay Cat");
    // ZIP entry names stay slug-safe regardless of the title.
    for (const name of Object.keys(zip.files)) {
      expect(name).not.toContain("..");
      expect(name).not.toContain("/");
    }
  });
});
