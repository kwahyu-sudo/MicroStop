"use client";

/**
 * Confirmation gate + package result (S5b, spec §2 #4/#6).
 *
 * The agent stops here: batch summary (passed / needs review / excluded
 * with reasons), the titles that will be packaged, and two explicit
 * choices. No ZIP exists before "Yes, create the upload package".
 * MicroStop never uploads to the user's Adobe account — it prepares
 * the publish-ready package, which the user downloads and uploads.
 */
import type { RunState } from "@/lib/run-types";

interface Props {
  run: RunState;
  /** True while the package request / download is in flight. */
  packaging: boolean;
  cancelling: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

export default function ConfirmationGate({
  run,
  packaging,
  cancelling,
  onConfirm,
  onCancel,
}: Props) {
  const summary = run.summary;
  if (!summary) return null;

  const included = run.images.filter(
    (i) => (i.status === "passed" || i.status === "needs-review") && i.vision,
  );
  const needsReview = included.filter((i) => i.status === "needs-review");
  const excluded = run.images.filter((i) => i.status === "flagged");
  const honestText =
    run.platform === "adobe"
      ? "MicroStop never uploads to your Adobe account — it prepares the publish-ready package. You download the ZIP and upload it to Adobe Stock Contributor yourself."
      : "MicroStop never uploads to your stock account — it prepares the publish-ready package. You download the ZIP and upload it yourself.";

  if (run.status === "cancelled") {
    return (
      <section className="card summary" aria-label="Run cancelled">
        <h2>Cancelled — no package was created</h2>
        <p>
          You said no at the confirmation gate, so nothing was packaged,
          renamed, or uploaded. The images were dropped from server memory.
          Start a new run whenever you are ready.
        </p>
      </section>
    );
  }

  if (run.status === "completed" && run.package) {
    return (
      <section className="card summary" aria-label="Package ready">
        <h2>Package ready — {run.package.filename}</h2>
        <p className="banner note">{honestText}</p>
        <h3>Inside the ZIP</h3>
        <ul className="titles">
          {run.package.files.map((f) => (
            <li key={f.filename}>
              <strong>{f.filename}</strong>{" "}
              <span className="hint">
                (from {f.originalFilename} · {f.keywordCount} keywords) —{" "}
                {f.title}
              </span>
            </li>
          ))}
          <li>
            <strong>metadata.csv</strong>{" "}
            <span className="hint">
              — filename, title, keywords, category for every image
            </span>
          </li>
          <li>
            <strong>qc-report.md</strong>{" "}
            <span className="hint">
              — per-image QC result, including excluded images and why
            </span>
          </li>
        </ul>
        <div className="actions">
          <button
            type="button"
            className="primary"
            disabled={packaging}
            onClick={onConfirm}
          >
            {packaging ? "Preparing download…" : "Download the package again"}
          </button>
          <span className="hint">
            Same ZIP as before — re-downloading needs this explicit click too.
          </span>
        </div>
      </section>
    );
  }

  if (run.status !== "awaiting-confirmation") return null;

  return (
    <section className="card summary" aria-label="Confirmation gate">
      <h2>Batch summary — your confirmation decides what happens next</h2>
      <ul className="counts">
        <li>
          <strong>{summary.passed}</strong> passed
        </li>
        <li>
          <strong>{summary.needsReview}</strong> need review (included, marked)
        </li>
        <li>
          <strong>{summary.flagged}</strong> flagged &amp; excluded
        </li>
        <li>
          <strong>{summary.total}</strong> total
        </li>
      </ul>

      {included.length > 0 && (
        <>
          <h3>Titles that will go into the package</h3>
          <ul className="titles">
            {included.map((img) => (
              <li key={img.index}>
                <span className="hint">{img.name}</span> — {img.vision!.title}
                {img.status === "needs-review" && (
                  <span className="review-tag"> needs review</span>
                )}
              </li>
            ))}
          </ul>
        </>
      )}

      {needsReview.length > 0 && (
        <>
          <h3>Needs review — included, but check these before uploading</h3>
          <ul className="titles">
            {needsReview.map((img) => (
              <li key={img.index}>
                <span className="hint">{img.name}</span> —{" "}
                {img.steps.validation.detail ?? "Marked for review."}
              </li>
            ))}
          </ul>
        </>
      )}

      {excluded.length > 0 && (
        <>
          <h3>Excluded from the package</h3>
          <ul className="titles excluded">
            {excluded.map((img) => (
              <li key={img.index}>
                <span className="hint">{img.name}</span> —{" "}
                {img.flags.map((f) => f.message).join(" ") ||
                  "Flagged during QC."}
              </li>
            ))}
          </ul>
        </>
      )}

      <p className="banner note">{honestText}</p>
      {included.length === 0 ? (
        <p className="banner error" role="alert">
          No image in this batch passed QC, so there is nothing to package.
          Cancel here, fix the flagged images, and start a new run.
        </p>
      ) : (
        <p>
          Nothing has been packaged or renamed yet. Only your explicit yes
          creates the ZIP ({included.length} image
          {included.length === 1 ? "" : "s"} + metadata.csv + qc-report.md).
        </p>
      )}

      <div className="actions gate-actions">
        <button
          type="button"
          className="primary"
          disabled={packaging || cancelling || included.length === 0}
          onClick={onConfirm}
        >
          {packaging ? "Creating package…" : "Yes, create the upload package"}
        </button>
        <button
          type="button"
          className="ghost"
          disabled={packaging || cancelling}
          onClick={onCancel}
        >
          {cancelling ? "Cancelling…" : "Cancel"}
        </button>
      </div>
    </section>
  );
}
