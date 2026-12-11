// S3 unit tests — mock fetch only, no real API keys, no network.
// Run: npm run test:vision   (node --test, type-stripping)
import assert from "node:assert/strict";
import test from "node:test";
import sharp from "sharp";
import { analyzeImage, cleanKeywords } from "./vision.ts";

const KEYWORDS_30 = [
  "clay", "cat", "kitten", "cute", "orange", "pet", "animal", "illustration",
  "3d render", "handmade", "miniature", "sitting", "isolated", "white background",
  "playful", "domestic", "feline", "whiskers", "tail", "paws", "cartoon",
  "character", "mascot", "adorable", "small", "fur", "eyes", "studio",
  "craft", "figurine",
];

function validPayload(overrides: Record<string, unknown> = {}) {
  return {
    subject: "orange clay cat figurine sitting",
    defects: [],
    commercial_ok: true,
    confidence: 0.92,
    title: "Cute Orange Clay Cat Figurine Sitting Isolated on White Background",
    keywords: KEYWORDS_30,
    category: "Animals",
    ...overrides,
  };
}

function geminiResponse(payload: unknown) {
  return new Response(
    JSON.stringify({
      candidates: [{ content: { parts: [{ text: JSON.stringify(payload) }] } }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

function groqResponse(payload: unknown) {
  return new Response(
    JSON.stringify({
      choices: [{ message: { content: JSON.stringify(payload) } }],
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  );
}

async function testImage(width = 64, height = 64): Promise<Buffer> {
  return sharp({
    create: { width, height, channels: 3, background: { r: 200, g: 120, b: 40 } },
  })
    .png()
    .toBuffer();
}

test("valid Gemini output passes validation", async () => {
  const calls: string[] = [];
  const fetchImpl = (async (url: string) => {
    calls.push(String(url));
    return geminiResponse(validPayload());
  }) as typeof fetch;
  const out = await analyzeImage(await testImage(), "image/png", {
    fetchImpl,
    geminiApiKey: "test-gemini",
    groqApiKey: "",
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.provider, "gemini");
  assert.equal(out.result.keywords.length, 30);
  assert.equal(out.result.commercial_ok, true);
  assert.ok(out.result.title.length <= 200);
  assert.deepEqual(out.warnings, []);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /generativelanguage\.googleapis\.com/);
});

test("broken JSON -> safe failure, no invented metadata", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    return new Response(
      JSON.stringify({ choices: [{ message: { content: "not json {{{" } }] }),
      { status: 200 },
    );
  }) as typeof fetch;
  const out = await analyzeImage(await testImage(), "image/png", {
    fetchImpl,
    geminiApiKey: "",
    groqApiKey: "test-groq",
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, "vision_failed");
  assert.match(out.reason, /not generated/);
  assert.equal(calls, 2); // first attempt + 1 retry
});

test("dirty keywords are cleaned (case, dupes, punctuation, long phrases)", async () => {
  const dirty = [
    "Clay", "CLAY", " Cat!! ", "this phrase is way too long", "x".repeat(31),
    42, null, "", ...KEYWORDS_30.slice(2),
  ];
  const fetchImpl = (async () =>
    groqResponse(validPayload({ keywords: dirty }))) as typeof fetch;
  const out = await analyzeImage(await testImage(), "image/png", {
    fetchImpl,
    geminiApiKey: "",
    groqApiKey: "test-groq",
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.result.keywords[0], "clay");
  assert.equal(out.result.keywords[1], "cat");
  assert.equal(new Set(out.result.keywords).size, out.result.keywords.length);
  assert.ok(out.result.keywords.every((k) => k === k.toLowerCase()));
  assert.ok(out.result.keywords.every((k) => k.split(" ").length <= 3 && k.length <= 30));
  assert.deepEqual(cleanKeywords(["A B C D", "ok"]), ["ok"]);
});

test("too few keywords -> kept, confidence flagged low, no crash", async () => {
  const fetchImpl = (async () =>
    groqResponse(
      validPayload({ keywords: KEYWORDS_30.slice(0, 10), confidence: 0.95 }),
    )) as typeof fetch;
  const out = await analyzeImage(await testImage(), "image/png", {
    fetchImpl,
    geminiApiKey: "",
    groqApiKey: "test-groq",
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.result.keywords.length, 10);
  assert.ok(out.result.confidence <= 0.49);
  assert.ok(out.warnings.some((w) => w.includes("needs review")));
});

test("no API key -> clean structured error, fetch never called", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    throw new Error("must not be called");
  }) as typeof fetch;
  const out = await analyzeImage(await testImage(), "image/png", {
    fetchImpl,
    geminiApiKey: "",
    groqApiKey: "",
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, "no_api_key");
  assert.equal(calls, 0);
});

test("Gemini failure (429, retried once) falls back to Groq", async () => {
  const urls: string[] = [];
  const fetchImpl = (async (url: string) => {
    urls.push(String(url));
    if (String(url).includes("googleapis")) {
      return new Response("rate limited", { status: 429 });
    }
    return groqResponse(validPayload());
  }) as typeof fetch;
  const out = await analyzeImage(await testImage(), "image/png", {
    fetchImpl,
    geminiApiKey: "test-gemini",
    groqApiKey: "test-groq",
  });
  assert.equal(out.ok, true);
  if (!out.ok) return;
  assert.equal(out.provider, "groq");
  assert.equal(urls.filter((u) => u.includes("googleapis")).length, 2);
  assert.equal(urls.filter((u) => u.includes("api.groq.com")).length, 1);
});

test("image is resized to <=1024px JPEG before sending", async () => {
  let sentBase64 = "";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    sentBase64 = body.messages[0].content[1].image_url.url.split(",")[1];
    return groqResponse(validPayload());
  }) as typeof fetch;
  const out = await analyzeImage(await testImage(2000, 500), "image/png", {
    fetchImpl,
    geminiApiKey: "",
    groqApiKey: "test-groq",
  });
  assert.equal(out.ok, true);
  const meta = await sharp(Buffer.from(sentBase64, "base64")).metadata();
  assert.equal(meta.format, "jpeg");
  assert.equal(meta.width, 1024);
  assert.equal(meta.height, 256);
});

test("corrupt image -> structured error, fetch never called", async () => {
  let calls = 0;
  const fetchImpl = (async () => {
    calls++;
    throw new Error("must not be called");
  }) as typeof fetch;
  const out = await analyzeImage(Buffer.from("not an image"), "image/jpeg", {
    fetchImpl,
    geminiApiKey: "test-gemini",
    groqApiKey: "",
  });
  assert.equal(out.ok, false);
  if (out.ok) return;
  assert.equal(out.code, "image_unreadable");
  assert.equal(calls, 0);
});
