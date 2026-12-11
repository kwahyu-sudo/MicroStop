/**
 * Shared run-state types for the MicroStop agent (S4).
 * Imported by both the server runner (lib/agent.ts) and the client UI,
 * so this file must stay free of server-only imports.
 */

export type Platform = "adobe" | "generic";

export type StepStatus =
  | "waiting"
  | "running"
  | "passed"
  | "flagged"
  | "failed"
  | "skipped";

export type ImageStatus =
  | "waiting"
  | "running"
  | "passed"
  | "flagged"
  | "failed"
  | "needs-review";

export type RunStatus =
  | "running"
  | "awaiting-confirmation"
  | "stopped"
  | "completed"
  | "cancelled";

/** One file inside the finalized ZIP, as reported by the packager. */
export interface PackagedFileInfo {
  originalFilename: string;
  /** Final filename inside the ZIP, e.g. "clay-cat-on-roof-01.jpg". */
  filename: string;
  title: string;
  keywordCount: number;
}

/** Set only after the user explicitly confirms and the ZIP is built (S5b). */
export interface PackageInfo {
  /** Download filename, e.g. "microstop-package-adobe.zip". */
  filename: string;
  files: PackagedFileInfo[];
  createdAt: string;
}

export interface PlanStep {
  /** 1-based step number shown in the plan panel. */
  n: number;
  title: string;
  /** Tool that does the work, e.g. "sharp (deterministic image analysis)". */
  tool: string;
  /** One sentence: why this step exists. */
  why: string;
}

export interface StepState {
  status: StepStatus;
  /** Short human-readable outcome, e.g. "2400×1800 · 4.32 MP · JPEG". */
  detail?: string;
}

export interface ImageFlag {
  code: string;
  message: string;
}

export interface ImageQcSummary {
  width: number | null;
  height: number | null;
  megapixels: number | null;
  format: string | null;
  colorspace: string | null;
  sharpnessEstimate: number | null;
}

export interface ImageVisionSummary {
  subject: string;
  defects: string[];
  commercialOk: boolean;
  confidence: number;
  title: string;
  keywords: string[];
  category: string;
  provider: string;
  warnings: string[];
}

export interface ImageState {
  index: number;
  name: string;
  sizeBytes: number;
  status: ImageStatus;
  steps: {
    qc: StepState;
    duplicate: StepState;
    vision: StepState;
    validation: StepState;
  };
  qc?: ImageQcSummary;
  flags: ImageFlag[];
  duplicateOf?: string;
  vision?: ImageVisionSummary;
  /** Set when this image is where the run stopped (vision failure). */
  error?: string;
}

export interface RunSummary {
  total: number;
  passed: number;
  flagged: number;
  failed: number;
  needsReview: number;
  pending: number;
  /** True only when every survivor finished vision + validation. */
  readyForConfirmation: boolean;
  titles: { name: string; title: string }[];
}

export interface RunState {
  id: string;
  createdAt: string;
  request: string;
  platform: Platform;
  /** e.g. the Shutterstock -> generic note; shown in the plan panel. */
  platformNote?: string;
  plan: PlanStep[];
  status: RunStatus;
  images: ImageState[];
  summary?: RunSummary;
  /** Present only when status is "completed" (package built after yes). */
  package?: PackageInfo;
  /** Clean-stop message when status is "stopped". */
  error?: string;
  retryable: boolean;
}
