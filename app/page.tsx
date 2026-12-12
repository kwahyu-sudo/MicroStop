"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import ConfirmationGate from "@/components/confirmation-gate";
import { optimizeImages, UPLOAD_BUDGET_BYTES } from "@/lib/optimize-image";
import type {
  ImageState,
  PackagedFileInfo,
  RunState,
  StepStatus,
} from "@/lib/run-types";

const MAX_IMAGES = 20;
const EXAMPLES = [
  "Prepare these images for Adobe Stock upload",
  "Siapkan gambar-gambar ini buat upload Adobe Stock, gaya clay",
  "Prepare these images for Shutterstock",
];

/**
 * Built-in sample batch (public/samples): 6 images, including 1
 * undersized (~1 MP) and 1 duplicate of the first — so the full flow,
 * including flags, runs end-to-end with no images of your own. How many
 * of the rest pass visual QC is the vision model's call and can vary.
 */
const SAMPLE_REQUEST = "Prepare these images for Adobe Stock upload";
const SAMPLE_FILES = [
  "sample-01-onde-onde.jpg",
  "sample-02-kue-lapis.jpg",
  "sample-03-steak.jpg",
  "sample-04-nasi-goreng-merah.jpg",
  "sample-05-undersized.jpg",
  "sample-06-duplicate.jpg",
];

interface PickedFile {
  file: File;
  thumbUrl: string | null;
}

const STEP_LABELS: { key: keyof ImageState["steps"]; label: string }[] = [
  { key: "qc", label: "Technical QC" },
  { key: "duplicate", label: "Duplicate check" },
  { key: "vision", label: "Visual QC + metadata" },
  { key: "validation", label: "Validation" },
];

const STATUS_ICON: Record<StepStatus, string> = {
  waiting: "○",
  running: "◐",
  passed: "✓",
  flagged: "⚑",
  failed: "✗",
  skipped: "–",
};

const IMAGE_STATUS_LABEL: Record<ImageState["status"], string> = {
  waiting: "Waiting",
  running: "Working…",
  passed: "Passed",
  flagged: "Flagged — excluded",
  failed: "Failed — run stopped here",
  "needs-review": "Needs review",
};

/** Read an SSE snapshot stream from fetch, calling onState per event. */
async function consumeStream(
  res: Response,
  onState: (s: RunState) => void,
): Promise<void> {
  if (!res.ok || !res.body) {
    let message = `Request failed (${res.status}).`;
    try {
      const data = (await res.json()) as { error?: string };
      if (data.error) message = data.error;
    } catch {
      /* keep default */
    }
    throw new Error(message);
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let sep: number;
    while ((sep = buffer.indexOf("\n\n")) >= 0) {
      const chunk = buffer.slice(0, sep);
      buffer = buffer.slice(sep + 2);
      const dataLine = chunk
        .split("\n")
        .find((l) => l.startsWith("data:"));
      if (!dataLine) continue;
      const payload = JSON.parse(dataLine.slice(5).trim()) as
        | RunState
        | { message: string };
      if ("message" in payload) throw new Error(payload.message);
      onState(payload);
    }
  }
}

export default function Home() {
  const [request, setRequest] = useState("");
  const [picked, setPicked] = useState<PickedFile[]>([]);
  const [run, setRun] = useState<RunState | null>(null);
  const [busy, setBusy] = useState(false);
  const [phase, setPhase] = useState<"idle" | "optimizing" | "running">("idle");
  const [packaging, setPackaging] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [optimizeNote, setOptimizeNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingSamples, setLoadingSamples] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  /**
   * Prepared (optimized) files + request of the current run, kept in the
   * browser. Serverless instances don't share memory, so confirmation and
   * retry resubmit these instead of relying on server-side run state.
   */
  const preparedRun = useRef<{ request: string; files: File[] } | null>(null);

  useEffect(
    () => () => picked.forEach((p) => p.thumbUrl && URL.revokeObjectURL(p.thumbUrl)),
    // revoke only on unmount; individual removals revoke in removeFile
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  const addFiles = useCallback((files: FileList | File[]) => {
    setError(null);
    setPicked((prev) => {
      const next = [...prev];
      for (const file of Array.from(files)) {
        if (next.length >= MAX_IMAGES) {
          setError(`One run handles at most ${MAX_IMAGES} images — extra files were not added.`);
          break;
        }
        next.push({
          file,
          thumbUrl: file.type.startsWith("image/")
            ? URL.createObjectURL(file)
            : null,
        });
      }
      return next;
    });
  }, []);

  const removeFile = (index: number) =>
    setPicked((prev) => {
      const target = prev[index];
      if (target?.thumbUrl) URL.revokeObjectURL(target.thumbUrl);
      return prev.filter((_, i) => i !== index);
    });

  /** Load the built-in sample batch + example request, ready to run. */
  async function loadSamples() {
    if (busy || loadingSamples) return;
    setLoadingSamples(true);
    setError(null);
    try {
      const files = await Promise.all(
        SAMPLE_FILES.map(async (name) => {
          const res = await fetch(`/samples/${name}`);
          if (!res.ok) throw new Error(`Sample ${name} failed to load (${res.status}).`);
          const blob = await res.blob();
          return new File([blob], name, { type: "image/jpeg" });
        }),
      );
      setPicked((prev) => {
        prev.forEach((p) => p.thumbUrl && URL.revokeObjectURL(p.thumbUrl));
        return files.map((file) => ({ file, thumbUrl: URL.createObjectURL(file) }));
      });
      setRequest(SAMPLE_REQUEST);
      preparedRun.current = null;
      setRun(null);
      setOptimizeNote(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingSamples(false);
    }
  }

  const canStart = !busy && request.trim().length > 0 && picked.length > 0;

  async function start() {
    if (!canStart) return;
    setBusy(true);
    setError(null);
    setRun(null);
    setOptimizeNote(null);
    try {
      // Downscale large images in the browser so the batch fits the
      // ~4.5 MB serverless upload limit (kept ≥4 MP when the original is).
      setPhase("optimizing");
      const { prepared, totalBytes, optimizedCount } = await optimizeImages(
        picked.map((p) => p.file),
      );
      setOptimizeNote(
        optimizedCount > 0
          ? `${optimizedCount} of ${prepared.length} image(s) optimized in your browser for upload; batch sent is ${(totalBytes / 1024 / 1024).toFixed(2)} MB.`
          : `Batch sent as-is (${(totalBytes / 1024 / 1024).toFixed(2)} MB) — no image needed optimizing.`,
      );
      if (totalBytes > UPLOAD_BUDGET_BYTES) {
        throw new Error(
          `This batch is still ${(totalBytes / 1024 / 1024).toFixed(1)} MB after optimization — over the ~4.5 MB upload limit. Split it into smaller batches and run them one at a time.`,
        );
      }
      setPhase("running");
      preparedRun.current = {
        request: request.trim(),
        files: prepared.map((p) => p.file),
      };
      const form = new FormData();
      form.set("request", request.trim());
      for (const p of prepared) form.append("images", p.file);
      const res = await fetch("/api/runs", { method: "POST", body: form });
      await consumeStream(res, setRun);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
      setPhase("idle");
    }
  }

  /** Explicit yes at the gate: create (or re-download) the ZIP package. */
  async function confirmPackage() {
    if (!run || packaging) return;
    setPackaging(true);
    setError(null);
    try {
      // Stateless confirm: resubmit the prepared files + final run state;
      // the server rebuilds the ZIP from this payload, so it works even
      // when this request lands on a different serverless instance.
      const kept = preparedRun.current;
      let res: Response;
      if (kept && kept.files.length === run.images.length) {
        const form = new FormData();
        form.set("confirm", "true");
        form.set("run", JSON.stringify(run));
        for (const file of kept.files) form.append("images", file);
        res = await fetch(`/api/runs/${run.id}/package`, {
          method: "POST",
          body: form,
        });
      } else {
        res = await fetch(`/api/runs/${run.id}/package`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ confirm: true }),
        });
      }
      if (!res.ok) {
        let message = `Package request failed (${res.status}).`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data.error) message = data.error;
        } catch {
          /* keep default */
        }
        throw new Error(message);
      }
      const disposition = res.headers.get("content-disposition") ?? "";
      const filename =
        disposition.match(/filename="([^"]+)"/)?.[1] ??
        `microstop-package-${run.platform}.zip`;
      let files: PackagedFileInfo[] | null = null;
      try {
        const header = res.headers.get("x-microstop-files");
        if (header) files = JSON.parse(decodeURIComponent(header)) as PackagedFileInfo[];
      } catch {
        files = null;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      // Mark completed from the package response itself — a follow-up
      // GET could land on an instance that never saw this run (404).
      setRun((prev) =>
        prev
          ? {
              ...prev,
              status: "completed",
              retryable: false,
              package: {
                filename,
                files: files ?? prev.package?.files ?? [],
                createdAt: new Date().toISOString(),
              },
            }
          : prev,
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setPackaging(false);
    }
  }

  /** Explicit no at the gate: cancel server-side, no package is created. */
  async function cancelAtGate() {
    if (!run || cancelling) return;
    setCancelling(true);
    setError(null);
    try {
      const res = await fetch(`/api/runs/${run.id}/cancel`, { method: "POST" });
      const data = (await res.json()) as RunState & { error?: string };
      if (res.status === 404) {
        // Different serverless instance: nothing to cancel server-side,
        // and no package was created. Reflect the choice locally.
        setRun((prev) =>
          prev ? { ...prev, status: "cancelled", retryable: false } : prev,
        );
        return;
      }
      if (!res.ok) throw new Error(data.error ?? `Cancel failed (${res.status}).`);
      setRun(data);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setCancelling(false);
    }
  }

  async function retry() {
    if (!run || busy) return;
    setBusy(true);
    setError(null);
    try {
      // Stateless retry: resubmit request + prepared files as a fresh
      // run (the stopped run may live on another serverless instance).
      const kept = preparedRun.current;
      let res: Response;
      if (kept) {
        const form = new FormData();
        form.set("request", kept.request);
        for (const file of kept.files) form.append("images", file);
        res = await fetch("/api/runs", { method: "POST", body: form });
      } else {
        res = await fetch(`/api/runs/${run.id}/retry`, { method: "POST" });
      }
      await consumeStream(res, setRun);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    preparedRun.current = null;
    setRun(null);
    setError(null);
  }

  return (
    <main className="page">
      <header className="hero">
        <p className="eyebrow">Edvinci AI Hackathon 2026 · PS-04</p>
        <h1>MicroStop</h1>
        <p className="lede">
          Tell the agent what to prepare, drop in a batch of microstock
          images, and it QCs each file, writes titles and keywords, then
          stops for your confirmation before anything is packaged.
        </p>
      </header>

      <section className="card" aria-label="Agent request">
        <label htmlFor="request" className="field-label">
          What should MicroStop do?{" "}
          <span className="hint">(plain language, English or Indonesian — required)</span>
        </label>
        <textarea
          id="request"
          rows={2}
          placeholder="e.g. Prepare these 10 images for Adobe Stock upload"
          value={request}
          onChange={(e) => setRequest(e.target.value)}
          disabled={busy}
        />
        <div className="chips" aria-label="Example requests">
          {EXAMPLES.map((ex) => (
            <button
              key={ex}
              type="button"
              className="chip"
              disabled={busy}
              onClick={() => setRequest(ex)}
            >
              {ex}
            </button>
          ))}
        </div>

        <div className="actions">
          <button
            type="button"
            className="ghost"
            disabled={busy || loadingSamples}
            onClick={loadSamples}
          >
            {loadingSamples ? "Loading sample data…" : "Try sample data"}
          </button>
          <span className="hint">
            No images handy? Load 6 sample images, including 1 undersized
            and 1 duplicate, with the request filled in — then press Start
            agent.
          </span>
        </div>

        <div
          className={`dropzone${dragOver ? " over" : ""}`}
          role="button"
          tabIndex={0}
          aria-label="Add images"
          onClick={() => fileInput.current?.click()}
          onKeyDown={(e) => e.key === "Enter" && fileInput.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            addFiles(e.dataTransfer.files);
          }}
        >
          Drop JPG or PNG images here, or click to choose
          <span className="hint"> — up to {MAX_IMAGES} per run, 15 MB each, ≥4 MP</span>
        </div>
        <p className="hint optimize-note">
          Large images are optimized in your browser before upload
          (downscaled to JPEG, kept at ≥4 MP when the original is) so the
          batch fits upload limits. QC dimensions are measured on the file
          actually sent, and the package contains those optimized files.
          Undersized images are never upscaled — they stay flagged.
        </p>
        <input
          ref={fileInput}
          type="file"
          accept="image/jpeg,image/png,.jpg,.jpeg,.png"
          multiple
          hidden
          onChange={(e) => {
            if (e.target.files) addFiles(e.target.files);
            e.target.value = "";
          }}
        />

        {picked.length > 0 && (
          <ul className="picked">
            {picked.map((p, i) => (
              <li key={`${p.file.name}-${i}`}>
                {p.thumbUrl ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={p.thumbUrl} alt="" />
                ) : (
                  <span className="thumb-fallback">?</span>
                )}
                <span className="picked-name">{p.file.name}</span>
                <span className="hint">
                  {(p.file.size / 1024).toFixed(0)} KB
                </span>
                <button
                  type="button"
                  className="remove"
                  aria-label={`Remove ${p.file.name}`}
                  disabled={busy}
                  onClick={() => removeFile(i)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        )}

        <div className="actions">
          <button type="button" className="primary" disabled={!canStart} onClick={start}>
            {phase === "optimizing"
              ? "Optimizing images…"
              : busy
                ? "Agent working…"
                : "Start agent"}
          </button>
          {!busy && request.trim() === "" && (
            <span className="hint">Write a request first — images alone don&apos;t start the agent.</span>
          )}
          {!busy && request.trim() !== "" && picked.length === 0 && (
            <span className="hint">Add at least one image.</span>
          )}
          {run && !busy && (
            <button type="button" className="ghost" onClick={reset}>
              Clear results
            </button>
          )}
        </div>
        {optimizeNote && <p className="hint">{optimizeNote}</p>}
        {error && (
          <p className="banner error" role="alert">
            {error}
          </p>
        )}
      </section>

      {run && (
        <>
          <section className="card" aria-label="Agent plan">
            <h2>Plan</h2>
            <p className="hint">
              Request: “{run.request}” · Target:{" "}
              {run.platform === "adobe" ? "Adobe Stock" : "generic package"}
            </p>
            {run.platformNote && <p className="banner note">{run.platformNote}</p>}
            <ol className="plan">
              {run.plan.map((step) => (
                <li key={step.n}>
                  <div>
                    <strong>
                      {step.n}. {step.title}
                    </strong>
                    <span className="tool">{step.tool}</span>
                  </div>
                  <p>{step.why}</p>
                </li>
              ))}
            </ol>
          </section>

          <section className="card" aria-label="Progress">
            <h2>
              Progress{" "}
              <span className={`run-status ${run.status}`}>
                {run.status === "running" && "running…"}
                {run.status === "awaiting-confirmation" && "done — awaiting your confirmation"}
                {run.status === "stopped" && "stopped cleanly"}
                {run.status === "completed" && "package created after your confirmation"}
                {run.status === "cancelled" && "cancelled — no package created"}
              </span>
            </h2>
            <div className="images">
              {run.images.map((img) => (
                <ImageCard
                  key={img.index}
                  img={img}
                  thumbUrl={picked[img.index]?.thumbUrl ?? null}
                />
              ))}
            </div>
          </section>

          {run.status === "stopped" && (
            <section className="card stopped" aria-label="Run stopped">
              <h2>The agent stopped — nothing was invented or packaged</h2>
              <p>{run.error}</p>
              <button type="button" className="primary" disabled={busy} onClick={retry}>
                {busy ? "Retrying…" : "Retry run"}
              </button>
            </section>
          )}

          <ConfirmationGate
            run={run}
            packaging={packaging}
            cancelling={cancelling}
            onConfirm={confirmPackage}
            onCancel={cancelAtGate}
          />
        </>
      )}

      <footer className="foot">
        <p>
          Images are processed in server memory for this session only and are
          not stored permanently. MicroStop never uploads to your Adobe
          account — it prepares the publish-ready package, and you upload it
          yourself.
        </p>
      </footer>
    </main>
  );
}

function ImageCard({
  img,
  thumbUrl,
}: {
  img: ImageState;
  thumbUrl: string | null;
}) {
  const [showKeywords, setShowKeywords] = useState(false);
  return (
    <article className={`image-card ${img.status}`}>
      <header>
        {thumbUrl ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={thumbUrl} alt="" />
        ) : (
          <span className="thumb-fallback">?</span>
        )}
        <div>
          <strong>{img.name}</strong>
          <span className={`badge ${img.status}`}>
            {IMAGE_STATUS_LABEL[img.status]}
          </span>
          {img.qc?.width && (
            <span className="hint">
              {img.qc.width}×{img.qc.height} · {img.qc.megapixels?.toFixed(2)} MP ·{" "}
              {(img.qc.format ?? "").toUpperCase()}
            </span>
          )}
        </div>
      </header>

      <ol className="steps-list">
        {STEP_LABELS.map(({ key, label }) => {
          const step = img.steps[key];
          return (
            <li key={key} className={step.status}>
              <span className="step-icon" aria-hidden>
                {STATUS_ICON[step.status]}
              </span>
              <span className="step-label">{label}</span>
              {step.detail && <span className="step-detail">{step.detail}</span>}
            </li>
          );
        })}
      </ol>

      {img.flags.length > 0 && (
        <ul className="flags">
          {img.flags.map((f) => (
            <li key={f.code}>⚑ {f.message}</li>
          ))}
        </ul>
      )}

      {img.vision && (
        <div className="vision">
          <p className="vision-title">{img.vision.title}</p>
          <p className="hint">
            {img.vision.category} · {img.vision.keywords.length} keywords ·
            confidence {Math.round(img.vision.confidence * 100)}% ·{" "}
            {img.vision.commercialOk ? "commercially OK" : "not commercially usable"} ·{" "}
            {img.vision.provider}
          </p>
          {img.vision.defects.length > 0 && (
            <p className="defects">Defects: {img.vision.defects.join("; ")}</p>
          )}
          {img.vision.warnings.length > 0 && (
            <p className="defects">Warnings: {img.vision.warnings.join("; ")}</p>
          )}
          <button
            type="button"
            className="ghost small"
            onClick={() => setShowKeywords((v) => !v)}
          >
            {showKeywords ? "Hide keywords" : "Show keywords"}
          </button>
          {showKeywords && (
            <p className="keywords">{img.vision.keywords.join(", ")}</p>
          )}
        </div>
      )}
    </article>
  );
}
