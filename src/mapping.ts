/**
 * The creator's mapping, and the pure function that turns one Tally
 * submission into a plan of Kit writes. No I/O here. Rules use Tally's field
 * keys and option ids, never labels, which a creator can edit.
 */
import { z } from "zod";
import {
  isPerOptionCheckbox,
  type TallyField,
  type TallySubmission,
} from "./tally";

/** Field types Kit has no sensible text value for. */
const UNSUPPORTED_TYPES = new Set([
  "RANKING",
  "MATRIX",
  "FILE_UPLOAD",
  "SIGNATURE",
]);

const key = z.string().min(1).max(200);
const id = z.number().int().positive();

export const MappingSchema = z.object({
  emailFieldKey: key,
  firstNameFieldKey: key.nullable().default(null),
  /** Tally answer -> Kit custom field. At most 30, so one submission stays inside the Free plan's 50 calls per queue batch. */
  fields: z.array(z.object({ sourceKey: key, kitFieldKey: key })).max(30),
  /** Chosen option -> Kit tag. */
  optionTags: z.array(z.object({ sourceKey: key, optionId: key, tagId: id })),
  /** Hidden field equals a value -> Kit tag. */
  hiddenRules: z.array(
    z.object({ sourceKey: key, equals: z.string(), tagId: id }),
  ),
  alwaysTagId: id.nullable().default(null),
  sequenceId: id.nullable().default(null),
  formId: id.nullable().default(null),
  /** Only subscribe when this field is ticked. */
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

export function buildPlan(sub: TallySubmission, mapping: Mapping): KitPlan {
  const byKey = new Map(sub.fields.map((f) => [f.key, f]));
  const email = textValue(byKey.get(mapping.emailFieldKey))?.trim() ?? "";
  if (!email) return { kind: "reject", reason: "missing_email" };
  if (!z.email().safeParse(email).success)
    return { kind: "reject", reason: "invalid_email" };
  const consent = mapping.consentFieldKey;
  if (consent && !isTicked(byKey.get(consent)?.value))
    return { kind: "skip", reason: "no_consent" };
  const firstName = mapping.firstNameFieldKey
    ? textValue(byKey.get(mapping.firstNameFieldKey))?.trim() || null
    : null;
  return {
    kind: "write",
    email,
    firstName,
    fields: mapFields(byKey, mapping),
    tagIds: collectTags(byKey, sub.fields, mapping),
    sequenceId: mapping.sequenceId,
    formId: mapping.formId,
  };
}

/** Answered, supported fields only: an empty answer never overwrites a value in Kit. */
function mapFields(
  byKey: Map<string, TallyField>,
  mapping: Mapping,
): Array<[string, string]> {
  const out = new Map<string, string>();
  for (const rule of mapping.fields) {
    const source = byKey.get(rule.sourceKey);
    if (!source || UNSUPPORTED_TYPES.has(source.type)) continue;
    const value = textValue(source);
    if (value !== null && !out.has(rule.kitFieldKey))
      out.set(rule.kitFieldKey, value);
  }
  return [...out];
}

/** Always-tags, a tag per chosen option, and hidden-field rules, without repeats. */
function collectTags(
  byKey: Map<string, TallyField>,
  all: TallyField[],
  mapping: Mapping,
): number[] {
  const tags = new Set<number>();
  if (mapping.alwaysTagId) tags.add(mapping.alwaysTagId);
  for (const rule of mapping.optionTags) {
    const source = byKey.get(rule.sourceKey);
    if (!source || isPerOptionCheckbox(source, all)) continue;
    if (Array.isArray(source.value) && source.value.includes(rule.optionId))
      tags.add(rule.tagId);
  }
  for (const rule of mapping.hiddenRules) {
    if (byKey.get(rule.sourceKey)?.value === rule.equals) tags.add(rule.tagId);
  }
  return [...tags];
}

/** Kit field values are text. Choice answers become their option texts, comma-joined. */
export function textValue(field: TallyField | undefined): string | null {
  const value = field?.value;
  if (typeof value === "string") return value || null;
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

/** A ticked checkbox (true), a non-empty choice, or the text "true". */
function isTicked(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  return value === true || String(value).toLowerCase() === "true";
}

/** The questions a creator can map, for the settings page. Labels and options only, never answers. */
export function mappableFields(sub: TallySubmission) {
  return sub.fields
    .filter(
      (f) =>
        !UNSUPPORTED_TYPES.has(f.type) && !isPerOptionCheckbox(f, sub.fields),
    )
    .map(({ key, label, type, options }) => ({ key, label, type, options }));
}
