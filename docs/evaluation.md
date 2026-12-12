# MicroStop evaluation — judge-variation tests (S7, 2026-12-12)

How this was tested: production build (`npm run build` + `next start`)
running locally, driven through the real HTTP API (`POST /api/runs` SSE,
`/package`, `/cancel`, `/retry`) with the built-in sample batch and
generated fixtures (PNG conversion, corrupt file, oversized file).
Automated suites: `npm test` (44 tests) and `npm run test:vision`
(8 tests), all passing.

**Honest limitation up front:** no vision API key was installed in the
local test environment, so the *vision-success* path (real Gemini/Groq
call producing a title + keywords, then packaging that result) was
**not** exercised live end-to-end in this round. Cases below that need
vision therefore verify everything up to the vision step plus the clean
stop when vision is unavailable — which is itself one of the tested
failure modes. The confirmation gate and packager with a passed image
are covered by integration tests (`lib/package-gate.test.ts`) that
inject an awaiting-confirmation run state and call the real route
handlers, and vision output validation/fallback by
`lib/vision.test.mts` with a stubbed fetch. Live vision success still
needs one run with a real key before submission.

## Test tasks

| # | Case | What it tests | Result | Notes |
|---|------|---------------|--------|-------|
| a | Single image, Indonesian Adobe request | Smallest batch; plan + QC + duplicate check | Pass (to vision) | QC passed 3840×2560 (9.83 MP); stopped cleanly at vision (no local key), retryable, no metadata invented |
| b | English request, no platform named | Language variation; generic target | Pass (to vision) | Platform = generic with an explicit note explaining the generic package; same clean vision stop |
| c | Request says "Shutterstock" | Unsupported platform handling | Pass (to vision) | Falls back to generic **with a visible note** ("Shutterstock-specific packaging isn't supported yet…"), never silently pretends |
| d | PNG ≥4 MP (3840×2560, 3.3 MB) | Non-JPEG input | Pass (to vision) | QC passed as PNG; packager converts PNG→JPEG (unit-tested). Note: in the browser UI a PNG this large is downscaled to JPEG before upload |
| e | Corrupt file (text renamed `.jpg`) mid-batch | Forced failure inside a batch | Pass | Flagged `unreadable` with a clear English message, skipped; the other images were still QC'd (undersized one flagged with actual numbers) |
| f | Sample batch: 6 images incl. 1 undersized + 1 duplicate (pass count varies with vision) | Mixed batch, duplicate detection | Pass (to vision) | Samples 01–04 passed technical QC + duplicate check (visual-QC verdicts vary by run); 05 flagged undersized (1225×817, 1.00 MP); 06 flagged duplicate of 01 (hash distance 0/64); run stopped cleanly at vision with 3 images still queued, titles list empty (nothing invented) |
| g | No request text (and whitespace-only) | Plain-language request is mandatory | Pass | HTTP 400, clear English error; uploading images alone does not start the agent |
| h | 21 images | Batch cap (20) | Pass | HTTP 400 "Too many images: 21. One run handles at most 20." — rejected before any processing |
| i | File >15 MB (16.4 MB) | Per-file size limit | Pass | Flagged `too-large` with the actual size, excluded, batch continued to the gate. A 31 MB file is refused outright (HTTP 413). Note: in the UI, a decodable oversized image is downscaled in the browser first, so this flag mainly guards direct/API uploads |
| j | Vision API unavailable: (1) no key, (2) invalid key | Forced tool failure | Pass | (1) Clean stop, "No vision API key configured… Metadata was not generated", retryable; retry resumes and stops cleanly again. (2) Invalid key → Gemini HTTP 400 → same clean stop in ~1 s, key never echoed in any message, retry works |
| k | Package without explicit confirmation | Irreversible-action gate | Pass | No body / `{}` / `{"confirm":"yes"}` all → HTTP 400, JSON error, **no ZIP** (verified content-type + bytes); run stayed at the gate. Confirming with zero passed images → HTTP 409, still no ZIP. Locally the gate was reached with an all-flagged batch (no vision key); the passed-image gate + ZIP contents are covered by `lib/package-gate.test.ts` |
| l | Cancel at the confirmation gate | Saying no must create nothing | Pass | Cancel → status `cancelled`, package = none; confirm afterwards → HTTP 409 ("cancelled at the confirmation gate, so no package exists"), retry → HTTP 409. Same all-flagged-gate caveat as (k) |

### Extra probes

| Case | Result | Notes |
|------|--------|-------|
| Zero-byte file in a batch | **Bug found & fixed** | Was silently dropped (batch count lied). Now counted and flagged `unreadable`; batch continues. Regression test added |
| Client disconnects mid-run (refresh/closed tab during vision) | **Bug found & fixed** | Run wedged in `running` forever and retry was refused (409) — a dead end. Now the run finishes/stops cleanly in the background and stays retryable; verified live (disconnect → `stopped`, retryable → retry works) plus regression tests |
| GIF ≥4 MP | Pass | Flagged `unsupported-format (GIF) — only JPG/PNG are accepted`, batch continued |
| Non-multipart body to `POST /api/runs` | Pass | HTTP 400 with a clear English message |
| Unknown run id | Pass | HTTP 404 explaining runs expire after ~30 min in server memory |
| Package creation internal failure | **Hardened** | Returned the raw internal error message; now a clean generic English message (detail only in server logs), run stays at the gate for another confirm attempt. Regression test added |
| Vision done but validation interrupted | **Hardened** | Retry now re-validates the stored metadata instead of skipping the image or paying for a second vision call. Regression test added |

All user-facing error messages in these paths are in English, no stack
traces or internal error text leak to the API/UI, and no metadata is
ever generated when vision fails.

## Known limitations (for the README)

- Vision success has not yet been run live with a real API key in this
  evaluation round (see limitation above) — do one live run before
  claiming end-to-end timing.
- Confirmation/retry are stateless (browser resubmits files + run state); a refresh loses the in-browser results
  in the UI even though the run itself now completes safely server-side.
- Rate limit: 10 runs per 10 minutes per IP.
- Shutterstock (and other named platforms) get the generic package with
  an explanatory note; only Adobe has a platform-specific format.
- The browser downscales large images before upload (kept ≥4 MP when
  the original is), so packaged files are the optimized versions — this
  is stated in the UI.

## Ukur waktu manual (buat Iwan, Sabtu malam)

Tujuan: angka "manual vs agent" di README harus hasil ukur, bukan
estimasi. Ukur **3 gambar** dari batch aslimu (bukan data contoh),
tanpa bantuan MicroStop/AI sama sekali, pakai stopwatch HP.

Per gambar, satu sesi timer dari awal sampai akhir:

1. **Mulai timer** saat membuka gambar pertama.
2. QC manual: cek dimensi/MP, format, lihat cacat visual, cek duplikat
   terhadap batch.
3. Tulis title + 25–40 keywords sendiri (seperti biasanya buat Adobe).
4. Embed metadata ke file + rename, siap upload.
5. **Stop timer** saat file siap upload. Catat menitnya, lanjut gambar
   berikutnya dengan timer baru.

Catat di tabel ini (atau kirim angkanya ke Hannibal):

| Gambar | QC (mnt) | Title+keywords (mnt) | Embed+rename (mnt) | Total (mnt) |
|--------|----------|----------------------|--------------------|-------------|
| 1 | | | | |
| 2 | | | | |
| 3 | | | | |

Kalau sub-langkahnya susah dipisah, total per gambar saja cukup.
Angka README = rata-rata total × 10 gambar, dibandingkan dengan waktu
agent dari run demo (diukur terpisah, termasuk review di gerbang
konfirmasi).
