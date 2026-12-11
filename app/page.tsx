export default function Home() {
  return (
    <main className="page">
      <header className="hero">
        <p className="eyebrow">Edvinci AI Hackathon 2026 · PS-04 · Work in progress</p>
        <h1>MicroStop</h1>
        <p className="lede">
          Tell the agent what to prepare, drop in a batch of microstock images,
          and it QCs each file, writes titles and keywords, then — after your
          confirmation — hands back an upload-ready package.
        </p>
      </header>

      <section className="request" aria-label="Agent request">
        <label htmlFor="request">What should MicroStop do?</label>
        <textarea
          id="request"
          rows={3}
          placeholder="e.g. Prepare these 10 images for Adobe Stock upload"
          disabled
        />
        <div className="dropzone" aria-disabled="true">
          Drop JPG or PNG images here (up to 20 per run)
        </div>
        <button type="button" disabled>
          Start agent
        </button>
        <p className="note">
          The request box, plan panel, and live progress land in the next build
          blocks. This skeleton only proves the app builds and deploys.
        </p>
      </section>

      <section className="steps" aria-label="How it will work">
        <ol>
          <li>
            <strong>Plan</strong> — the agent shows its steps, tools, and why
            before it runs.
          </li>
          <li>
            <strong>QC + metadata</strong> — technical checks, duplicate
            detection, visual judgement, titles and 25–40 keywords per image.
          </li>
          <li>
            <strong>Confirm</strong> — nothing is packaged until you approve
            the batch summary.
          </li>
          <li>
            <strong>Package</strong> — renamed JPGs with embedded metadata, an
            Adobe-format CSV, and a QC report, zipped for upload.
          </li>
        </ol>
      </section>
    </main>
  );
}
