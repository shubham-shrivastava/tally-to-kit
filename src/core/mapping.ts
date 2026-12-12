/**
 * Pure mapping engine: (NormalizedSubmission, Mapping) -> KitPlan.
 * No I/O. Rules key on Tally field `key` and option `id`, never on labels or
 * option texts, which a creator can edit.
 */
import { z } from "zod";
import { isPerOptionCheckboxEntry } from "../sources/tally/parse";
import type { NormalizedSubmission, SourceField } from "../sources/types";

/** Kit takes at most 140 custom fields per call. */
export const KIT_MAX_FIELDS = 140;
/** Above 10 custom fields Kit answers 202 and writes them later, so we write in chunks of 10. */
export const KIT_SYNC_FIELD_CHUNK = 10;

export const UNSUPPORTED_TYPES: ReadonlySet<string> = new Set([
  "RANKING",
  "MATRIX",
  "FILE_UPLOAD",
  "SIGNATURE",
]);
export const CHOICE_TYPES: ReadonlySet<string> = new Set([
  "MULTIPLE_CHOICE",
  "DROPDOWN",
  "CHECKBOXES",
  "MULTI_SELECT",
]);

const key = z.string().min(1).max(200);
const id = z.number().int().positive();

/**
 * The mapping a creator saves for one Tally form. Subscribers are added
 * `active` (Kit's default for the upsert).
 */
export const MappingSchema = z.object({
  emailFieldKey: key,
  firstNameFieldKey: key.nullable().default(null),
  fields: z
    .array(z.object({ sourceKey: key, kitFieldKey: key }))
    .max(KIT_MAX_FIELDS),
  optionTags: z.array(z.object({ sourceKey: key, optionId: key, tagId: id })),
  hiddenRules: z.array(
    z.object({ sourceKey: key, equals: z.string(), tagId: id }),
  ),
  alwaysTagIds: z.array(id),
  sequenceId: id.nullable().default(null),
  formId: id.nullable().default(null),
  /** Only subscribe when this field is true or ticked. */
  consentFieldKey: key.nullable().default(null),
});

export type Mapping = z.infer<typeof MappingSchema>;

export interface WritePlan {
  kind: "write";
  email: string;
  firstName: string | null;
  /** Custom field values, as [Kit field key, value]. */
  fields: Array<[string, string]>;
  tagIds: number[];
  sequenceId: number | null;
  formId: number | null;
}

export type KitPlan =
  | WritePlan
  | { kind: "skip"; reason: "no_consent" }
  | { kind: "reject"; reason: "missing_email" | "invalid_email" };

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function buildPlan(
  submission: NormalizedSubmission,
  mapping: Mapping,
): KitPlan {
  const byKey = new Map(submission.fields.map((f) => [f.key, f]));
  const email = stringValue(byKey.get(mapping.emailFieldKey))?.trim() ?? "";
  if (!email) return { kind: "reject", reason: "missing_email" };
  if (!EMAIL_PATTERN.test(email))
    return { kind: "reject", reason: "invalid_email" };
  if (
    mapping.consentFieldKey &&
    !isTruthyAnswer(byKey.get(mapping.consentFieldKey)?.value)
  ) {
    return { kind: "skip", reason: "no_consent" };
  }
  const firstName = mapping.firstNameFieldKey
    ? stringValue(byKey.get(mapping.firstNameFieldKey))?.trim() || null
    : null;
  return {
    kind: "write",
    email,
    firstName,
    fields: mapFields(byKey, mapping),
    tagIds: collectTags(byKey, submission.fields, mapping),
    sequenceId: mapping.sequenceId,
    formId: mapping.formId,
  };
}

/** Answered, supported fields only: an empty answer never overwrites a value in Kit. */
function mapFields(
  byKey: Map<string, SourceField>,
  mapping: Mapping,
): Array<[string, string]> {
  const out = new Map<string, string>();
  for (const rule of mapping.fields) {
    const source = byKey.get(rule.sourceKey);
    if (
      !source ||
      UNSUPPORTED_TYPES.has(source.type) ||
      out.has(rule.kitFieldKey)
    )
      continue;
    const value = stringValue(source);
    if (value !== null) out.set(rule.kitFieldKey, value);
  }
  return [...out];
}

/** Always-tags, then a tag per chosen option, then hidden-field rules. Unknown option ids are skipped. */
function collectTags(
  byKey: Map<string, SourceField>,
  all: SourceField[],
  mapping: Mapping,
): number[] {
  const tags = new Set(mapping.alwaysTagIds);
  for (const rule of mapping.optionTags) {
    const source = byKey.get(rule.sourceKey);
    if (!source || isPerOptionCheckboxEntry(source, all)) continue;
    if (Array.isArray(source.value) && source.value.includes(rule.optionId))
      tags.add(rule.tagId);
  }
  for (const rule of mapping.hiddenRules) {
    if (byKey.get(rule.sourceKey)?.value === rule.equals) tags.add(rule.tagId);
  }
  return [...tags];
}

/** Kit field values are strings. Choice answers become their option texts, comma-joined. */
export function stringValue(field: SourceField | undefined): string | null {
  const value = field?.value;
  if (typeof value === "string") return value;
  if (typeof value === "number")
    return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean") return String(value);
  if (Array.isArray(value) && field?.options) {
    const texts = field.options
      .filter((o) => value.includes(o.id))
      .map((o) => o.text);
    return texts.length ? texts.join(", ") : null;
  }
  return null;
}

/**
 * Consent: a ticked single checkbox (true), a non-empty choice, or "true".
 * TODO(probe T6): record a real delivery with a single required checkbox and
 * pin its type and value shape here; it is not in Tally's documented example.
 */
export function isTruthyAnswer(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return (
    value === true ||
    (typeof value === "string" && value.toLowerCase() === "true")
  );
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size)
    out.push(items.slice(i, i + size));
  return out;
}

/** Every Kit resource a mapping points at, for save-time validation and Kit webhook matching. */
export function referencedResources(m: Mapping) {
  return {
    tagIds: [
      ...new Set([
        ...m.alwaysTagIds,
        ...m.optionTags.map((r) => r.tagId),
        ...m.hiddenRules.map((r) => r.tagId),
      ]),
    ],
    fieldKeys: [...new Set(m.fields.map((f) => f.kitFieldKey))],
    sequenceId: m.sequenceId,
    formId: m.formId,
  };
}
