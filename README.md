# MicroStop

MicroStop is an AI agent that finishes a real, repetitive task for a
microstock contributor: it QCs a batch of images, writes a title and
25–40 keywords for each one, and — after an explicit confirmation gate —
prepares an upload-ready package (renamed JPGs with embedded metadata,
an Adobe-format `metadata.csv`, and a `qc-report.md`, zipped).

> **Status: built, tested, and deployed** (https://microstop.vercel.app). Written fresh during the Edvinci
> AI Hackathon 2026 (PS-04, open innovation), 12–13 Dec 2026. The full
> flow runs end to end: plain-language request → visible plan →
> technical QC + duplicate check → vision metadata → confirmation gate →
> ZIP package. A built-in sample batch (6 images, including 1
> undersized and 1 duplicate) lets anyone try it without uploading
> their own files; how many of the rest pass visual QC is the vision
> model's call and can vary between runs. Automated tests: 53 unit/integration
> tests + 8 vision tests, all passing. Judge-variation evaluation,
> including forced-failure cases, is in
> [`docs/evaluation.md`](docs/evaluation.md).

## The task

Preparing one microstock image by hand — technical QC (size, format,
duplicates), visual QC, title + keywords, metadata embedding, renaming —
takes several minutes of judgement work. A batch of 10 takes roughly an
hour before anything is uploaded. MicroStop takes that batch
start-to-finish from a plain-language request ("prepare these 10 images
for Adobe Stock"), shows its plan and per-tool progress, flags failures
per image instead of dying on them, and stops for confirmation before
finalizing the package. It does not upload to a real contributor account;
the confirmation gate is on finalizing the publish-ready package.

**Manual vs agent time:** measured manual baseline — one real image
prepared entirely by hand (QC, title, ~19 keywords, metadata embed +
rename, upload-ready) took the contributor **5 minutes 51 seconds**,
timed 13 Dec 2026. Note the ~19 keywords is below MicroStop's 25–40
target, so full-spec manual prep would take longer. Extrapolated at
that average (5.85 min/image), a 10-image batch is ≈58–59 minutes of
manual work. The agent side is shown end to end in the demo video;
details and limitations in [`docs/evaluation.md`](docs/evaluation.md).

## How it works

1. **Request** — plain language, Indonesian or English. Naming a
   platform MicroStop does not support (e.g. Shutterstock) falls back to
   a generic package with a visible note, never silently.
2. **Plan** — the agent shows its plan before touching anything.
3. **Technical QC** (sharp, deterministic) — dimensions/megapixels,
   format, file size, and duplicate detection via perceptual hashing.
   Failures are flagged per image with the actual numbers; the batch
   continues.
4. **Vision metadata** (Gemini API, Groq fallback) — visual QC plus a
   title and 25–40 keywords per passed image, output validated before
   use. If vision is unavailable, the run stops cleanly and retryably —
   metadata is never invented.
5. **Confirmation gate** — nothing is packaged until the user explicitly
   confirms. Cancelling creates nothing.
6. **Package** — renamed JPGs with embedded XMP metadata, Adobe-format
   `metadata.csv`, and `qc-report.md`, delivered as one ZIP.

Safe failure is a design rule throughout: corrupt files, oversized
files, unsupported formats, missing/invalid API keys, and client
disconnects all produce a clear message and a retryable state, never a
dead end or a fabricated result. Details and test evidence:
[`docs/evaluation.md`](docs/evaluation.md).

## Run locally

```bash
npm install
cp .env.example .env.local   # fill in your own keys
npm run dev                  # http://localhost:3000
```

Environment variables (server-side only, never exposed to the browser):

- `GEMINI_API_KEY` — vision model for visual QC + title/keyword generation
- `GROQ_API_KEY` — fallback vision provider

Tests: `npm test` and `npm run test:vision`.

## Known limitations

- Run state lives in server memory during a run, but confirmation and
  retry do not depend on it: the browser resubmits the prepared files
  plus the final run state, so they work across serverless instances.
  A page refresh still loses the in-browser results.
- Rate limit: 10 runs per 10 minutes per IP; max 20 images per run.
- Only Adobe has a platform-specific package format; other named
  platforms get the generic package with an explanatory note.
- The browser downscales large images before upload (kept ≥4 MP when
  the original is), so packaged files are the optimized versions — this
  is stated in the UI.

## Built with

Next.js (App Router) + TypeScript, deployed on Vercel. Tools: Gemini API
(vision judgement + metadata, Groq as fallback), sharp (deterministic
image analysis + duplicate hashing), and a hand-rolled XMP
embedder/packager (JSZip).

**AI coding assistants:** this project was written fresh inside the
hackathon hacking window with the help of AI coding agents (Hannibal /
Muse agents), as permitted and declared here per the Edvinci rules.
The product direction, verdicts, and submission are Iwan's.
