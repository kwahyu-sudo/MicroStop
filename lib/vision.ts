// MicroStop S3 — vision LLM tool: visual QC + Adobe Stock metadata for one image.
//
// Provider order: Gemini (free tier, primary) -> Groq vision (fallback).
// Keys are read server-side from env only (GEMINI_API_KEY / GROQ_API_KEY) and
// never leave this module. With no key at all, or when every provider fails,
// the result is a structured { ok: false, reason } — metadata is never invented.
//
// Model defaults verified 2026-12-12 against public docs:
// - Gemini "gemini-3.8-flash": current GA Flash, listed on the free tier;
//   gemini-2.5-flash is retired for new API keys. Override with GEMINI_MODEL.
// - Groq "qwen/qwen3.8-27b": the multimodal (text+image, JSON mode) model on
//   GroqDocs' Images and Vision page; meta-llama/llama-4-scout-17b-16e-instruct
//   was shut down 2026-07-17. Override with GROQ_VISION_MODEL.

import sharp from "sharp";

export interface VisionResult {
  subject: string;
  defects: string[];
  commercial_ok: boolean;
  /** 0..1. Capped below 0.5 when the keyword count could not be repaired. */
  confidence: number;
  /** Descriptive Adobe Stock title, max 200 characters. */
  title: string;
  /** 25-40 cleaned keywords (lowercase, deduped) when the model cooperates. */
  keywords: string[];
  category: string;
}

export type VisionOutcome =
  | {
      ok: true;
      provider: "gemini" | "groq";
      model: string;
      result: VisionResult;
      /** Non-fatal repairs/flags applied during validation (e.g. low keywords). */
      warnings: string[];
    }
  | { ok: false; code: string; reason: string };

export interface AnalyzeOptions {
  /** Injectable for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
  /** Per-attempt timeout. Default 30_000 ms. */
  timeoutMs?: number;
  /** Retries per provider after the first attempt. Default 1. */
  retries?: number;
  geminiApiKey?: string;
  groqApiKey?: string;
  geminiModel?: string;
  groqModel?: string;
}

export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
export const DEFAULT_GROQ_VISION_MODEL = "qwen/qwen3.8-27b";

const ADOBE_CATEGORIES = [
  "Animals", "Buildings and Architecture", "Business", "Drinks",
  "The Environment", "States of Mind", "Food", "Graphic Resources",
  "Hobbies and Leisure", "Industry", "Landscape", "Lifestyle", "People",
  "Plants and Flowers", "Culture and Religion", "Science", "Social Issues",
  "Sports", "Technology", "Transport", "Travel",
];

const PROMPT = `You are a microstock QC reviewer and metadata writer for Adobe Stock.
Inspect the attached image and answer with ONE JSON object only — no markdown, no commentary.

Check visually for defects: blur or soft focus, noise/grain, compression or AI-generation artifacts, distorted anatomy/hands/faces, garbled or gibberish text, watermarks, visible logos/trademarks/brand names, recognizable people or private property that would need a release, clipped subject, poor composition or lighting.
"commercial_ok" is true only if the image could plausibly be accepted for commercial stock use (no watermark/logo/release problem, no severe defect).

Return exactly this shape:
{
  "subject": "short plain description of what the image shows",
  "defects": ["each visual defect found, empty array if none"],
  "commercial_ok": true,
  "confidence": 0.0,
  "title": "descriptive Adobe Stock title, max 200 characters, no keyword stuffing",
  "keywords": ["25 to 40 keywords, lowercase, single words or phrases of at most 3 words, ordered most relevant first, covering subject, style, colors, mood and use case"],
  "category": "exactly one of: ${ADOBE_CATEGORIES.join(", ")}"
}
"confidence" is your honest 0..1 confidence in this assessment. Describe only what is actually visible; do not invent details.`;

// ---------------------------------------------------------------- validation

export function cleanKeywords(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const kw = item
      .toLowerCase()
      .replace(/[^a-z0-9\s-]/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!kw || kw.length > 30 || kw.split(" ").length > 3) continue;
    if (seen.has(kw)) continue;
    seen.add(kw);
    out.push(kw);
  }
  return out;
}

function asBool(v: unknown): boolean | null {
  if (typeof v === "boolean") return v;
  if (v === "true") return true;
  if (v === "false") return false;
  return null;
}

function asConfidence(v: unknown): number | null {
  const n = typeof v === "string" ? Number(v) : v;
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return null;
  if (n > 1) return n <= 100 ? n / 100 : null;
  return n;
}

/** Parse + validate raw model text. Throws Error with a short reason if unusable. */
export function validateVisionOutput(
  text: string,
): { result: VisionResult; warnings: string[] } {
  const warnings: string[] = [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/); // tolerate fences / stray prose
    if (!match) throw new Error("model did not return JSON");
    try {
      parsed = JSON.parse(match[0]);
    } catch {
      throw new Error("model returned malformed JSON");
    }
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new Error("model JSON is not an object");
  }
  const o = parsed as Record<string, unknown>;

  const subject = typeof o.subject === "string" ? o.subject.trim() : "";
  let title =
    typeof o.title === "string" ? o.title.replace(/\s+/g, " ").trim() : "";
  const commercial = asBool(o.commercial_ok);
  let confidence = asConfidence(o.confidence);
  if (!subject) throw new Error("missing subject");
  if (!title) throw new Error("missing title");
  if (commercial === null) throw new Error("missing commercial_ok");
  if (confidence === null) throw new Error("missing confidence");
  if (title.length > 200) {
    title = title.slice(0, 200).replace(/\s+\S*$/, "").trim();
    warnings.push("title truncated to 200 characters");
  }

  const defects = Array.isArray(o.defects)
    ? o.defects
        .filter((d): d is string => typeof d === "string" && d.trim() !== "")
        .map((d) => d.trim().slice(0, 200))
        .slice(0, 20)
    : [];
  if (!Array.isArray(o.defects)) warnings.push("defects missing, assumed none");

  let keywords = cleanKeywords(o.keywords);
  if (keywords.length === 0) throw new Error("no usable keywords");
  if (keywords.length > 40) {
    keywords = keywords.slice(0, 40);
    warnings.push("keywords trimmed to 40");
  } else if (keywords.length < 25) {
    // Cannot invent keywords: keep what we have, flag for human review.
    warnings.push(`only ${keywords.length} keywords (target 25-40), needs review`);
    confidence = Math.min(confidence, 0.49);
  }

  let category = typeof o.category === "string" ? o.category.trim() : "";
  const known = ADOBE_CATEGORIES.find(
    (c) => c.toLowerCase() === category.toLowerCase(),
  );
  if (known) category = known;
  else {
    warnings.push(`unknown category "${category || "(empty)"}", needs review`);
    if (!category) category = "Graphic Resources";
  }

  return {
    result: {
      subject: subject.slice(0, 300),
      defects,
      commercial_ok: commercial,
      confidence,
      title,
      keywords,
      category,
    },
    warnings,
  };
}

// ----------------------------------------------------------------- providers

class ProviderError extends Error {
  readonly retryable: boolean;
  constructor(message: string, retryable: boolean) {
    super(message);
    this.retryable = retryable;
  }
}

async function postJson(
  fetchImpl: typeof fetch,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  timeoutMs: number,
): Promise<unknown> {
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    throw new ProviderError(
      name === "TimeoutError" || name === "AbortError"
        ? `timeout after ${timeoutMs}ms`
        : `network error: ${err instanceof Error ? err.message : String(err)}`,
      true,
    );
  }
  if (!res.ok) {
    // Status only — never echo response bodies that might contain key material.
    throw new ProviderError(
      `HTTP ${res.status}`,
      res.status === 429 || res.status >= 500,
    );
  }
  try {
    return await res.json();
  } catch {
    throw new ProviderError("response was not JSON", true);
  }
}

async function callGemini(
  fetchImpl: typeof fetch,
  apiKey: string,
  model: string,
  jpegBase64: string,
  timeoutMs: number,
): Promise<string> {
  const data = (await postJson(
    fetchImpl,
    `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    { "x-goog-api-key": apiKey },
    {
      contents: [
        {
          parts: [
            { text: PROMPT },
            { inline_data: { mime_type: "image/jpeg", data: jpegBase64 } },
          ],
        },
      ],
      generationConfig: {
        responseMimeType: "application/json",
        temperature: 0.2,
        maxOutputTokens: 2048,
      },
    },
    timeoutMs,
  )) as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
  const text = data.candidates?.[0]?.content?.parts
    ?.map((p) => p.text ?? "")
    .join("");
  if (!text) throw new ProviderError("empty Gemini response", true);
  return text;
}

async function callGroq(
  fetchImpl: typeof fetch,
  apiKey: string,
  model: string,
  jpegBase64: string,
  timeoutMs: number,
): Promise<string> {
  const data = (await postJson(
    fetchImpl,
    "https://api.groq.com/openai/v1/chat/completions",
    { authorization: `Bearer ${apiKey}` },
    {
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: PROMPT },
            {
              type: "image_url",
              image_url: { url: `data:image/jpeg;base64,${jpegBase64}` },
            },
          ],
        },
      ],
      response_format: { type: "json_object" },
      temperature: 0.2,
      max_tokens: 2048,
    },
    timeoutMs,
  )) as { choices?: { message?: { content?: string } }[] };
  const text = data.choices?.[0]?.message?.content;
  if (!text) throw new ProviderError("empty Groq response", true);
  return text;
}

// -------------------------------------------------------------------- public

/**
 * Analyze one image (visual QC + Adobe metadata).
 * `mimeType` is the source type (e.g. "image/png"); the image is resized to
 * at most 1024px and re-encoded as JPEG before it is sent to any provider.
 * Never throws for provider/config/image problems — returns { ok: false }.
 */
export async function analyzeImage(
  image: Buffer,
  mimeType: string,
  options: AnalyzeOptions = {},
): Promise<VisionOutcome> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30_000;
  const retries = options.retries ?? 1;
  const geminiKey = options.geminiApiKey ?? process.env.GEMINI_API_KEY;
  const groqKey = options.groqApiKey ?? process.env.GROQ_API_KEY;
  const geminiModel =
    options.geminiModel ?? process.env.GEMINI_MODEL ?? DEFAULT_GEMINI_MODEL;
  const groqModel =
    options.groqModel ??
    process.env.GROQ_VISION_MODEL ??
    DEFAULT_GROQ_VISION_MODEL;

  if (!geminiKey && !groqKey) {
    return {
      ok: false,
      code: "no_api_key",
      reason:
        "No vision API key configured (set GEMINI_API_KEY and/or GROQ_API_KEY server-side). Metadata was not generated.",
    };
  }
  if (!mimeType.startsWith("image/")) {
    return { ok: false, code: "not_an_image", reason: `Unsupported type: ${mimeType}` };
  }

  let jpegBase64: string;
  try {
    const jpeg = await sharp(image)
      .rotate()
      .resize(1024, 1024, { fit: "inside", withoutEnlargement: true })
      .flatten({ background: "#ffffff" })
      .jpeg({ quality: 85 })
      .toBuffer();
    jpegBase64 = jpeg.toString("base64");
  } catch {
    return {
      ok: false,
      code: "image_unreadable",
      reason: "Image could not be decoded for vision analysis.",
    };
  }

  const providers: {
    name: "gemini" | "groq";
    model: string;
    call: () => Promise<string>;
  }[] = [];
  if (geminiKey) {
    providers.push({
      name: "gemini",
      model: geminiModel,
      call: () => callGemini(fetchImpl, geminiKey, geminiModel, jpegBase64, timeoutMs),
    });
  }
  if (groqKey) {
    providers.push({
      name: "groq",
      model: groqModel,
      call: () => callGroq(fetchImpl, groqKey, groqModel, jpegBase64, timeoutMs),
    });
  }

  const failures: string[] = [];
  for (const provider of providers) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      try {
        const text = await provider.call();
        const { result, warnings } = validateVisionOutput(text);
        return {
          ok: true,
          provider: provider.name,
          model: provider.model,
          result,
          warnings,
        };
      } catch (err) {
        const retryable =
          err instanceof ProviderError ? err.retryable : true; // bad JSON: one retry may fix it
        const message = err instanceof Error ? err.message : String(err);
        if (attempt < retries && retryable) continue;
        failures.push(`${provider.name}: ${message}`);
        break;
      }
    }
  }

  return {
    ok: false,
    code: "vision_failed",
    reason: `Vision analysis failed (${failures.join("; ")}). Metadata was not generated; safe to retry.`,
  };
}
