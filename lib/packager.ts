/**
 * MicroStop packager (deterministic, server-side only).
 *
 * Pure library: it turns already-approved images + their metadata into an
 * upload-ready ZIP (renamed JPGs with embedded XMP, metadata.csv,
 * qc-report.md). It does NOT enforce the confirmation gate and never
 * uploads anywhere — the API/UI layer must obtain explicit user
 * confirmation before calling buildPackage() (build spec §2 #4), and the
 * user uploads the ZIP to Adobe Stock manually.
 */
import JSZip from "jszip";
import sharp from "sharp";

export type PackagePlatform = "adobe" | "generic";

/** One image that passed QC and is included in the package. */
export interface PackageImageInput {
  /** Original filename as uploaded, e.g. "IMG_2041.png". */
  originalFilename: string;
  /** Raw JPEG or PNG bytes. PNG is converted to JPEG. */
  buffer: Buffer;
  title: string;
  keywords: string[];
  category: string;
}

export interface QcSummaryFlag {
  code: string;
  /** Human-readable reason, safe to show in the report. */
  message: string;
}

/**
 * QC summary for one image in the batch, including flagged/excluded
 * images (those appear in qc-report.md but not as files in the ZIP).
 * Field names mirror lib/qc.ts QcResult where they overlap.
 */
export interface QcSummaryEntry {
  originalFilename: string;
  /** passed = included in package; flagged/excluded = left out. */
  status: "passed" | "flagged" | "excluded";
  width?: number | null;
  height?: number | null;
  megapixels?: number | null;
  flags?: QcSummaryFlag[];
  title?: string | null;
  keywordCount?: number | null;
}

export interface PackageInput {
  images: PackageImageInput[];
  qcSummary: QcSummaryEntry[];
  platform: PackagePlatform;
}

export interface PackagedFile {
  originalFilename: string;
  /** Final filename inside the ZIP, e.g. "clay-cat-on-roof-01.jpg". */
  filename: string;
  title: string;
  keywordCount: number;
}

export interface PackageResult {
  zip: Buffer;
  files: PackagedFile[];
  /** Exact contents of metadata.csv inside the ZIP. */
  csv: string;
  /** Exact contents of qc-report.md inside the ZIP. */
  qcReport: string;
}

const XMP_IDENTIFIER = "http://ns.adobe.com/xap/1.0/\0";
const MAX_SLUG_LENGTH = 60;

/** Title -> filename-safe slug: "Kucing Liat & <Senyum>!" -> "kucing-liat-senyum". */
export function slugifyTitle(title: string): string {
  const slug = title
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "") // strip diacritics left by NFKD
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
  return slug || "image";
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Standard XMP packet carrying dc:title and dc:subject (keywords). */
export function buildXmpPacket(title: string, keywords: string[]): string {
  const items = keywords
    .map((k) => `        <rdf:li>${escapeXml(k)}</rdf:li>`)
    .join("\n");
  return [
    `<?xpacket begin="\uFEFF" id="W5M0MpCehiHzreSzNTczkc9d"?>`,
    `<x:xmpmeta xmlns:x="adobe:ns:meta/" x:xmptk="MicroStop">`,
    `  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">`,
    `    <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">`,
    `      <dc:title>`,
    `        <rdf:Alt>`,
    `          <rdf:li xml:lang="x-default">${escapeXml(title)}</rdf:li>`,
    `        </rdf:Alt>`,
    `      </dc:title>`,
    `      <dc:subject>`,
    `        <rdf:Bag>`,
    items,
    `        </rdf:Bag>`,
    `      </dc:subject>`,
    `    </rdf:Description>`,
    `  </rdf:RDF>`,
    `</x:xmpmeta>`,
    `<?xpacket end="w"?>`,
  ].join("\n");
}

/**
 * Embed an XMP packet as a JPEG APP1 segment right after SOI.
 * Any pre-existing XMP APP1 segment is removed first (replaced, never
 * duplicated); other segments (EXIF APP1, JFIF APP0, SOS scan data, ...)
 * are copied byte-for-byte.
 */
export function embedXmpInJpeg(
  jpeg: Buffer,
  title: string,
  keywords: string[],
): Buffer {
  if (jpeg.length < 2 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) {
    throw new Error("embedXmpInJpeg: input is not a JPEG (missing SOI).");
  }
  const payload = Buffer.concat([
    Buffer.from(XMP_IDENTIFIER, "latin1"),
    Buffer.from(buildXmpPacket(title, keywords), "utf8"),
  ]);
  if (payload.length + 2 > 0xffff) {
    throw new Error("embedXmpInJpeg: XMP packet too large for one APP1 segment.");
  }
  const app1 = Buffer.alloc(4 + payload.length);
  app1[0] = 0xff;
  app1[1] = 0xe1;
  app1.writeUInt16BE(payload.length + 2, 2);
  payload.copy(app1, 4);

  // Walk the marker segments, dropping old XMP APP1s. Stop at SOS:
  // everything from there on is entropy-coded data, copied verbatim.
  const kept: Buffer[] = [jpeg.subarray(0, 2), app1];
  let offset = 2;
  while (offset < jpeg.length) {
    if (jpeg[offset] !== 0xff) {
      throw new Error(`embedXmpInJpeg: malformed JPEG at byte ${offset}.`);
    }
    let markerAt = offset;
    while (markerAt < jpeg.length && jpeg[markerAt] === 0xff) markerAt++;
    if (markerAt >= jpeg.length) break;
    const marker = jpeg[markerAt];
    const segmentStart = markerAt - 1; // the 0xFF directly before the marker
    if (marker === 0xda) {
      kept.push(jpeg.subarray(segmentStart));
      offset = jpeg.length;
      break;
    }
    // Standalone markers carry no length field.
    if (marker === 0xd8 || marker === 0xd9 || marker === 0x01 ||
        (marker >= 0xd0 && marker <= 0xd7)) {
      kept.push(jpeg.subarray(segmentStart, markerAt + 1));
      offset = markerAt + 1;
      continue;
    }
    if (markerAt + 3 > jpeg.length) {
      throw new Error("embedXmpInJpeg: truncated JPEG segment.");
    }
    const length = jpeg.readUInt16BE(markerAt + 1);
    const segmentEnd = markerAt + 1 + length;
    if (length < 2 || segmentEnd > jpeg.length) {
      throw new Error("embedXmpInJpeg: truncated JPEG segment.");
    }
    const isOldXmp =
      marker === 0xe1 &&
      jpeg
        .subarray(markerAt + 3, markerAt + 3 + XMP_IDENTIFIER.length)
        .equals(Buffer.from(XMP_IDENTIFIER, "latin1"));
    if (!isOldXmp) kept.push(jpeg.subarray(segmentStart, segmentEnd));
    offset = segmentEnd;
  }
  if (offset < jpeg.length) kept.push(jpeg.subarray(offset));
  return Buffer.concat(kept);
}

/**
 * RFC 4180 cell: quote when needed, double inner quotes. A leading
 * =, +, -, @ (or tab/CR) is prefixed with a single quote so spreadsheet
 * apps never evaluate a title/keyword as a formula (CSV injection).
 */
function csvCell(value: string): string {
  const safe = /^[=+\-@\t\r]/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/**
 * metadata.csv — same layout for Adobe and generic:
 *   filename,title,keywords,category
 * Keywords are comma-joined inside a single (quoted) cell.
 */
export function buildMetadataCsv(
  rows: { filename: string; title: string; keywords: string[]; category: string }[],
): string {
  const lines = ["filename,title,keywords,category"];
  for (const row of rows) {
    lines.push(
      [row.filename, row.title, row.keywords.join(", "), row.category]
        .map(csvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

function dimensionsText(entry: QcSummaryEntry): string {
  if (entry.width == null || entry.height == null) return "unknown";
  const mp =
    entry.megapixels ?? Math.round((entry.width * entry.height) / 1e3) / 1e3;
  return `${entry.width}×${entry.height} (${mp} MP)`;
}

/** qc-report.md: one section per batch image, flagged ones included. */
export function buildQcReport(
  entries: (QcSummaryEntry & { finalFilename?: string })[],
  platform: PackagePlatform,
): string {
  const included = entries.filter((e) => e.status === "passed").length;
  const lines = [
    "# MicroStop QC Report",
    "",
    `- Platform: ${platform}`,
    `- Images in batch: ${entries.length}`,
    `- Included in package: ${included}`,
    `- Flagged/excluded: ${entries.length - included}`,
    "",
  ];
  for (const entry of entries) {
    lines.push(`## ${entry.originalFilename}`, "");
    lines.push(`- Status: ${entry.status}`);
    if (entry.finalFilename) lines.push(`- Final filename: ${entry.finalFilename}`);
    lines.push(`- Dimensions: ${dimensionsText(entry)}`);
    lines.push(`- Title: ${entry.title ?? "—"}`);
    lines.push(`- Keywords: ${entry.keywordCount ?? 0}`);
    if (entry.flags && entry.flags.length > 0) {
      lines.push("- Flags:");
      for (const flag of entry.flags) {
        lines.push(`  - [${flag.code}] ${flag.message}`);
      }
    } else {
      lines.push("- Flags: none");
    }
    lines.push("");
  }
  return lines.join("\n");
}

/** JPEG bytes for one image: JPEG passes through, PNG converts via sharp. */
async function toJpeg(image: PackageImageInput): Promise<Buffer> {
  const meta = await sharp(image.buffer).metadata();
  if (meta.format === "jpeg") return image.buffer;
  return sharp(image.buffer)
    .rotate()
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 95 })
    .toBuffer();
}

/**
 * Build the upload-ready ZIP. Throws if no image passed QC — an empty
 * package must never be produced silently; the caller reports that state.
 */
export async function buildPackage(input: PackageInput): Promise<PackageResult> {
  if (input.images.length === 0) {
    throw new Error("buildPackage: no passed images to package.");
  }
  const zip = new JSZip();
  const files: PackagedFile[] = [];
  const csvRows: Parameters<typeof buildMetadataCsv>[0] = [];

  for (const [index, image] of input.images.entries()) {
    const seq = String(index + 1).padStart(2, "0");
    const filename = `${slugifyTitle(image.title)}-${seq}.jpg`;
    const jpeg = embedXmpInJpeg(await toJpeg(image), image.title, image.keywords);
    zip.file(filename, jpeg);
    files.push({
      originalFilename: image.originalFilename,
      filename,
      title: image.title,
      keywordCount: image.keywords.length,
    });
    csvRows.push({
      filename,
      title: image.title,
      keywords: image.keywords,
      category: image.category,
    });
  }

  // Report covers the whole batch. Packaged images missing from the
  // summary are synthesized as passed; summary entries for packaged
  // images get their final filename + metadata filled in.
  const unmatched = [...files];
  const entries = input.qcSummary.map((entry) => {
    const at = unmatched.findIndex((f) => f.originalFilename === entry.originalFilename);
    if (at === -1) return { ...entry };
    const [file] = unmatched.splice(at, 1);
    return {
      ...entry,
      finalFilename: file.filename,
      title: entry.title ?? file.title,
      keywordCount: entry.keywordCount ?? file.keywordCount,
    };
  });
  for (const file of unmatched) {
    entries.push({
      originalFilename: file.originalFilename,
      status: "passed" as const,
      finalFilename: file.filename,
      title: file.title,
      keywordCount: file.keywordCount,
    });
  }

  const csv = buildMetadataCsv(csvRows);
  const qcReport = buildQcReport(entries, input.platform);
  zip.file("metadata.csv", csv);
  zip.file("qc-report.md", qcReport);
  const zipBuffer = await zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
  return { zip: zipBuffer, files, csv, qcReport };
}
