/**
 * Unit tests for lib/packager.ts. Fixtures are generated with sharp —
 * no binary files in the repo. Run: npx vitest run lib/packager.test.ts
 */
import JSZip from "jszip";
import sharp from "sharp";
import { beforeAll, describe, expect, it } from "vitest";
import {
  buildMetadataCsv,
  buildPackage,
  embedXmpInJpeg,
  type PackageResult,
} from "./packager";

const TITLE = `Clay Cat, "Sunny" & <Bright>`;
const KEYWORDS = ["clay cat", "sunny & warm", "handmade illustration"];

/** Minimal RFC 4180 parser, enough to prove cells survive quoting. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") { row.push(cell); cell = ""; }
    else if (c === "\n") { row.push(cell); rows.push(row); row = []; cell = ""; }
    else if (c !== "\r") cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function unescapeXml(text: string): string {
  return text
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

/** Read dc:title + dc:subject back out of a JPEG's embedded XMP. */
function readXmp(jpeg: Buffer): { title: string; keywords: string[] } {
  const text = jpeg.toString("utf8");
  const title = text.match(
    /<dc:title>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>/,
  )?.[1];
  const subject = text.match(/<dc:subject>([\s\S]*?)<\/dc:subject>/)?.[1] ?? "";
  const keywords = [...subject.matchAll(/<rdf:li>([\s\S]*?)<\/rdf:li>/g)]
    .map((m) => unescapeXml(m[1]));
  return { title: unescapeXml(title ?? ""), keywords };
}

let result: PackageResult;
let zip: JSZip;

beforeAll(async () => {
  const jpeg = await sharp({
    create: { width: 800, height: 600, channels: 3, background: "#c96f2e" },
  }).jpeg({ quality: 90 }).toBuffer();
  const png = await sharp({
    create: { width: 1024, height: 768, channels: 4, background: "#2e6fc9" },
  }).png().toBuffer();

  result = await buildPackage({
    platform: "adobe",
    images: [
      { originalFilename: "IMG_001.jpg", buffer: jpeg, title: TITLE, keywords: KEYWORDS, category: "Graphic Resources" },
      // Same title on purpose: rename must not collide.
      { originalFilename: "IMG_002.png", buffer: png, title: TITLE, keywords: KEYWORDS, category: "Graphic Resources" },
    ],
    qcSummary: [
      { originalFilename: "IMG_001.jpg", status: "passed", width: 800, height: 600, megapixels: 0.48, flags: [] },
      { originalFilename: "IMG_002.png", status: "passed", width: 1024, height: 768, megapixels: 0.786, flags: [] },
      {
        originalFilename: "IMG_003.jpg", status: "excluded",
        width: 1000, height: 1000, megapixels: 1,
        flags: [{ code: "undersized", message: "1 MP < minimum 4 MP." }],
        title: null, keywordCount: 0,
      },
    ],
  });
  zip = await JSZip.loadAsync(result.zip);
});

describe("buildPackage", () => {
  it("ZIP contains renamed JPGs + metadata.csv + qc-report.md only", () => {
    expect(Object.keys(zip.files).sort()).toEqual([
      "clay-cat-sunny-bright-01.jpg",
      "clay-cat-sunny-bright-02.jpg",
      "metadata.csv",
      "qc-report.md",
    ]);
    // Flagged image is reported, not packaged.
    expect(zip.file(/IMG_003/)).toHaveLength(0);
  });

  it("same title renames without collision, slug + sequence + .jpg", () => {
    const names = result.files.map((f) => f.filename);
    expect(new Set(names).size).toBe(2);
    expect(names).toEqual([
      "clay-cat-sunny-bright-01.jpg",
      "clay-cat-sunny-bright-02.jpg",
    ]);
  });

  it("PNG is converted to a valid JPEG", async () => {
    const buf = await zip.file("clay-cat-sunny-bright-02.jpg")!.async("nodebuffer");
    expect([buf[0], buf[1]]).toEqual([0xff, 0xd8]); // SOI
    const meta = await sharp(buf).metadata();
    expect(meta.format).toBe("jpeg");
    expect([meta.width, meta.height]).toEqual([1024, 768]);
  });

  it("XMP dc:title/dc:subject read back intact, XML-escaped", async () => {
    for (const name of ["clay-cat-sunny-bright-01.jpg", "clay-cat-sunny-bright-02.jpg"]) {
      const buf = await zip.file(name)!.async("nodebuffer");
      expect(readXmp(buf)).toEqual({ title: TITLE, keywords: KEYWORDS });
      // Raw packet must carry the escaped form, not bare & or <.
      expect(buf.toString("utf8")).toContain("&amp; &lt;Bright&gt;");
      expect(buf.toString("utf8")).toContain('<?xpacket begin="');
    }
  });

  it("metadata.csv parses; keywords cell stays whole", async () => {
    const csv = await zip.file("metadata.csv")!.async("string");
    expect(csv).toBe(result.csv);
    const rows = parseCsv(csv);
    expect(rows[0]).toEqual(["filename", "title", "keywords", "category"]);
    expect(rows).toHaveLength(3);
    expect(rows[1]).toEqual([
      "clay-cat-sunny-bright-01.jpg", TITLE, KEYWORDS.join(", "), "Graphic Resources",
    ]);
    expect(rows[2][0]).toBe("clay-cat-sunny-bright-02.jpg");
  });

  it("generic platform uses the same CSV layout", () => {
    const csv = buildMetadataCsv([
      { filename: "a-01.jpg", title: "A, B", keywords: ["x", "y"], category: "Food" },
    ]);
    expect(csv).toBe('filename,title,keywords,category\na-01.jpg,"A, B","x, y",Food\n');
  });

  it("qc-report.md covers passed + flagged with reasons", async () => {
    const report = await zip.file("qc-report.md")!.async("string");
    expect(report).toContain("## IMG_001.jpg");
    expect(report).toContain("- Status: passed");
    expect(report).toContain("800×600 (0.48 MP)");
    expect(report).toContain(`- Title: ${TITLE}`);
    expect(report).toContain("- Keywords: 3");
    expect(report).toContain("## IMG_003.jpg");
    expect(report).toContain("- Status: excluded");
    expect(report).toContain("[undersized] 1 MP < minimum 4 MP.");
    expect(report).toContain("- Included in package: 2");
  });

  it("refuses an empty package", async () => {
    await expect(
      buildPackage({ platform: "generic", images: [], qcSummary: [] }),
    ).rejects.toThrow(/no passed images/);
  });
});

describe("embedXmpInJpeg", () => {
  it("replaces an existing XMP APP1 instead of duplicating it", async () => {
    const jpeg = await sharp({
      create: { width: 64, height: 64, channels: 3, background: "#333333" },
    }).jpeg().toBuffer();
    const once = embedXmpInJpeg(jpeg, "Old Title", ["old"]);
    const twice = embedXmpInJpeg(once, "New Title", ["new", "fresh"]);
    const identifier = "http://ns.adobe.com/xap/1.0/";
    expect(twice.toString("latin1").split(identifier)).toHaveLength(2); // 1 hit
    expect(readXmp(twice)).toEqual({ title: "New Title", keywords: ["new", "fresh"] });
    // Still a decodable JPEG with untouched dimensions.
    const meta = await sharp(twice).metadata();
    expect([meta.format, meta.width, meta.height]).toEqual(["jpeg", 64, 64]);
  });

  it("rejects non-JPEG input", () => {
    expect(() => embedXmpInJpeg(Buffer.from("not a jpeg"), "t", [])).toThrow(/not a JPEG/);
  });
});
