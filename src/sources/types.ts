/**
 * What every form source (Tally now, others later) turns a delivery into.
 * The mapping engine and the Kit side only ever see this shape.
 */
export interface SourceOption {
  id: string;
  text: string;
}

export interface SourceField {
  /** Stable id of the question. Mapping is keyed on this, never on the label. */
  key: string;
  label: string;
  type: string;
  value: unknown;
  options?: SourceOption[];
}

export interface NormalizedSubmission {
  /** Dedupe key within one connection. */
  submissionId: string;
  /** Logged, not trusted as a dedupe key. */
  eventId: string | null;
  formId: string | null;
  /** Submission time in ms; drives the ordering watermark. */
  occurredAt: number;
  fields: SourceField[];
}

export type ParseResult =
  | { ok: true; submission: NormalizedSubmission }
  | { ok: false; reason: string };
