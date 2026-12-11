# MicroStop

MicroStop is an AI agent that finishes a real, repetitive task for a
microstock contributor: it QCs a batch of images, writes a title and
25–40 keywords for each one, and — after an explicit confirmation gate —
prepares an upload-ready package (renamed JPGs with embedded metadata,
an Adobe-format `metadata.csv`, and a `qc-report.md`, zipped).

> **Status: work in progress.** Built during the Edvinci AI Hackathon 2026
> (PS-04, open innovation). This first commit is the deployable skeleton;
> the QC tool, vision-metadata tool, agent runner, and packager land in
> subsequent commits.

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

## Run locally

```bash
npm install
cp .env.example .env.local   # fill in your own keys
npm run dev                  # http://localhost:3000
```

Environment variables (server-side only, never exposed to the browser):

- `GEMINI_API_KEY` — vision model for visual QC + title/keyword generation
- `GROQ_API_KEY` — fallback vision provider

## Built with

Next.js (App Router) + TypeScript, deployed on Vercel. Planned tools:
Gemini API (vision judgement + metadata), sharp (deterministic image
analysis + duplicate hashing), and a hand-rolled XMP embedder/packager.

**AI coding assistants:** this project was written fresh inside the
hackathon hacking window with the help of AI coding agents (Hannibal /
Muse agents), as permitted and declared here per the Edvinci rules.
The product direction, verdicts, and submission are Iwan's.
