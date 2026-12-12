import type {
  NormalizedSubmission,
  ParseResult,
  SourceField,
  SourceOption,
} from "../types";

/**
 * Parses a Tally FORM_RESPONSE webhook body (shape from the example event on
 * https://tally.so/help/webhooks). Malformed input is rejected with a reason;
 * nothing here throws.
 */
export function parseTally(rawBody: Uint8Array): ParseResult {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(
      rawBody,
    );
  } catch {
    return { ok: false, reason: "not_utf8" };
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return { ok: false, reason: "not_json" };
  }
  if (!isObject(body)) return { ok: false, reason: "not_an_object" };
  if (body.eventType !== "FORM_RESPONSE")
    return { ok: false, reason: "unknown_event_type" };
  const data = body.data;
  if (!isObject(data)) return { ok: false, reason: "no_data" };
  const submissionId =
    typeof data.submissionId === "string" && data.submissionId
      ? data.submissionId
      : null;
  if (!submissionId) return { ok: false, reason: "no_submission_id" };
  if (!Array.isArray(data.fields)) return { ok: false, reason: "no_fields" };

  const fields: SourceField[] = [];
  for (const f of data.fields) {
    if (
      !isObject(f) ||
      typeof f.key !== "string" ||
      typeof f.type !== "string"
    ) {
      return { ok: false, reason: "bad_field" };
    }
    const field: SourceField = {
      key: f.key,
      label: typeof f.label === "string" ? f.label : "",
      type: f.type,
      value: f.value ?? null,
    };
    if (Array.isArray(f.options)) {
      field.options = f.options
        .filter(
          (o): o is Record<string, unknown> =>
            isObject(o) && typeof o.id === "string",
        )
        .map((o): SourceOption => ({
          id: o.id as string,
          text: typeof o.text === "string" ? o.text : "",
        }));
    }
    fields.push(field);
  }

  const created =
    typeof data.createdAt === "string" ? Date.parse(data.createdAt) : NaN;
  const envelopeCreated =
    typeof body.createdAt === "string" ? Date.parse(body.createdAt) : NaN;
  const submission: NormalizedSubmission = {
    submissionId,
    eventId: typeof body.eventId === "string" ? body.eventId : null,
    formId: typeof data.formId === "string" ? data.formId : null,
    occurredAt: Number.isFinite(created)
      ? created
      : Number.isFinite(envelopeCreated)
        ? envelopeCreated
        : 0,
    fields,
  };
  return { ok: true, submission };
}

/**
 * Content hash input: only the answers (field keys and values), never the
 * eventId, envelope createdAt or the tokenised PDF and preview URLs, so a
 * retry of the same submission hashes the same and only a real edit differs
 * (build plan 2.4).
 */
export function canonicalContent(sub: NormalizedSubmission): string {
  const pairs = sub.fields
    .map((f) => [f.key, f.value] as const)
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return JSON.stringify(pairs);
}

/**
 * CHECKBOXES arrive twice: one aggregate entry whose value is the array of
 * ticked option ids, plus one boolean entry per option with key
 * `<question key>_<option id>`. Tag rules use the aggregate entry only.
 */
export function isPerOptionCheckboxEntry(
  field: SourceField,
  all: SourceField[],
): boolean {
  if (field.type !== "CHECKBOXES" || typeof field.value !== "boolean")
    return false;
  return all.some(
    (other) =>
      other !== field &&
      other.type === "CHECKBOXES" &&
      Array.isArray(other.value) &&
      field.key.startsWith(other.key + "_"),
  );
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
