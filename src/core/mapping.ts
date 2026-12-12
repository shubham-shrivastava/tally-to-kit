/**
 * Pure mapping engine: (NormalizedSubmission, Mapping) -> KitPlan.
 * No I/O, no clock. Every rule keys on Tally field `key` and option `id`,
 * never on labels or option texts, which a creator can edit.
 */
import type { NormalizedSubmission, SourceField } from "../sources/types";
import { isPerOptionCheckboxEntry } from "../sources/tally/parse";

export interface FieldRule {
  /** Tally field key. */
  sourceKey: string;
  /** Kit custom field key (e.g. `last_name`, not the label). */
  kitFieldKey: string;
}

export interface OptionTagRule {
  sourceKey: string;
  optionId: string;
  tagId: number;
}

export interface HiddenValueRule {
  /** Tally field key of a HIDDEN_FIELDS entry. */
  sourceKey: string;
  equals: string;
  tagId: number;
}

/**
 * How a new person is added. `active` is Kit's own default for the upsert.
 * `double_opt_in_form` creates them `inactive` and adds them to `formId`, so
 * Kit sends its confirmation email. Which one is the default for new
 * connections is open decision D3; this code supports both.
 * TODO(probe P4): confirm what adding an `inactive` subscriber to a double
 * opt-in form does on a real account.
 */
export type OptInMode = "active" | "double_opt_in_form";

export interface Mapping {
  emailFieldKey: string;
  firstNameFieldKey?: string | null;
  fields: FieldRule[];
  optionTags: OptionTagRule[];
  hiddenRules: HiddenValueRule[];
  alwaysTagIds: number[];
  sequenceId?: number | null;
  formId?: number | null;
  /** Only subscribe when this field is true / ticked. */
  consentFieldKey?: string | null;
  optIn: OptInMode;
}

/** Kit takes at most 140 custom fields per call. */
export const KIT_MAX_FIELDS = 140;
/** Above 10 custom fields Kit returns 202 and writes them asynchronously, so we write in chunks of 10. */
export const KIT_SYNC_FIELD_CHUNK = 10;

export const UNSUPPORTED_TYPES: ReadonlySet<string> = new Set(["RANKING", "MATRIX", "FILE_UPLOAD", "SIGNATURE"]);
export const CHOICE_TYPES: ReadonlySet<string> = new Set(["MULTIPLE_CHOICE", "DROPDOWN", "CHECKBOXES", "MULTI_SELECT"]);

export type KitPlan =
  | {
      kind: "write";
      email: string;
      firstName: string | null;
      /** Custom field values to write, in the order the rules list them. */
      fields: Array<[string, string]>;
      tagIds: number[];
      sequenceId: number | null;
      formId: number | null;
      /** `inactive` only in double opt-in mode. */
      state: "inactive" | null;
      notes: string[];
    }
  | { kind: "skip"; reason: "no_consent" }
  | { kind: "reject"; reason: "missing_email" | "invalid_email" | "too_many_fields" };

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function buildPlan(sub: NormalizedSubmission, mapping: Mapping): KitPlan {
  const byKey = new Map<string, SourceField>();
  for (const f of sub.fields) byKey.set(f.key, f);

  const emailField = byKey.get(mapping.emailFieldKey);
  const rawEmail = typeof emailField?.value === "string" ? emailField.value.trim() : "";
  if (!rawEmail) return { kind: "reject", reason: "missing_email" };
  if (!EMAIL_RE.test(rawEmail)) return { kind: "reject", reason: "invalid_email" };

  if (mapping.consentFieldKey) {
    const consent = byKey.get(mapping.consentFieldKey);
    if (!isTruthyAnswer(consent?.value)) return { kind: "skip", reason: "no_consent" };
  }

  const notes: string[] = [];
  let firstName: string | null = null;
  if (mapping.firstNameFieldKey) {
    const v = stringValue(byKey.get(mapping.firstNameFieldKey));
    firstName = v && v.trim() ? v.trim() : null;
  }

  const fields: Array<[string, string]> = [];
  const seenKitKeys = new Set<string>();
  for (const rule of mapping.fields) {
    const src = byKey.get(rule.sourceKey);
    if (!src) {
      notes.push("field_missing_in_submission");
      continue;
    }
    if (UNSUPPORTED_TYPES.has(src.type)) {
      notes.push("unsupported_field_type");
      continue;
    }
    const v = stringValue(src);
    if (v === null) continue; // unanswered: never overwrite with empty
    if (seenKitKeys.has(rule.kitFieldKey)) continue;
    seenKitKeys.add(rule.kitFieldKey);
    fields.push([rule.kitFieldKey, v]);
  }
  if (fields.length > KIT_MAX_FIELDS) return { kind: "reject", reason: "too_many_fields" };

  const tagIds: number[] = [];
  const addTag = (id: number) => {
    if (!tagIds.includes(id)) tagIds.push(id);
  };
  for (const id of mapping.alwaysTagIds) addTag(id);

  const rulesByField = new Map<string, OptionTagRule[]>();
  for (const r of mapping.optionTags) {
    const list = rulesByField.get(r.sourceKey) ?? [];
    list.push(r);
    rulesByField.set(r.sourceKey, list);
  }
  for (const [sourceKey, rules] of rulesByField) {
    const src = byKey.get(sourceKey);
    if (!src || isPerOptionCheckboxEntry(src, sub.fields)) continue;
    const chosen = Array.isArray(src.value) ? src.value.filter((x): x is string => typeof x === "string") : [];
    for (const optionId of chosen) {
      const rule = rules.find((r) => r.optionId === optionId);
      if (rule) addTag(rule.tagId);
      else notes.push("unmapped_option");
    }
  }

  for (const rule of mapping.hiddenRules) {
    const src = byKey.get(rule.sourceKey);
    if (src && typeof src.value === "string" && src.value === rule.equals) addTag(rule.tagId);
  }

  const doubleOptIn = mapping.optIn === "double_opt_in_form" && mapping.formId != null;
  return {
    kind: "write",
    email: rawEmail,
    firstName,
    fields,
    tagIds,
    sequenceId: mapping.sequenceId ?? null,
    formId: mapping.formId ?? null,
    state: doubleOptIn ? "inactive" : null,
    notes,
  };
}

/** Kit field values are strings. Choice answers become their option texts, comma-joined. */
export function stringValue(field: SourceField | undefined): string | null {
  if (!field) return null;
  const v = field.value;
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : null;
  if (typeof v === "boolean") return v ? "true" : "false";
  if (Array.isArray(v) && field.options) {
    const texts = v
      .filter((x): x is string => typeof x === "string")
      .map((id) => field.options!.find((o) => o.id === id)?.text)
      .filter((t): t is string => typeof t === "string");
    return texts.length ? texts.join(", ") : null;
  }
  return null;
}

/**
 * Consent: a ticked single checkbox (boolean true), a non-empty choice, or the
 * text "true". The exact shape of Tally's single consent checkbox is not in
 * the documented example payload.
 * TODO(probe T6): record a real delivery with a single required checkbox and
 * pin its type and value shape here.
 */
export function isTruthyAnswer(v: unknown): boolean {
  if (v === true) return true;
  if (typeof v === "string") return v.toLowerCase() === "true";
  if (Array.isArray(v)) return v.length > 0;
  return false;
}

export function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** Shape check for a mapping posted from the settings page. Returns an error string or null. */
export function validateMappingShape(input: unknown): { ok: true; mapping: Mapping } | { ok: false; error: string } {
  if (typeof input !== "object" || input === null) return { ok: false, error: "mapping must be an object" };
  const m = input as Record<string, unknown>;
  const str = (v: unknown) => typeof v === "string" && v.length > 0 && v.length <= 200;
  const optStr = (v: unknown) => v === undefined || v === null || str(v);
  const id = (v: unknown) => Number.isInteger(v) && (v as number) > 0;
  const optId = (v: unknown) => v === undefined || v === null || id(v);
  if (!str(m.emailFieldKey)) return { ok: false, error: "emailFieldKey is required" };
  if (!optStr(m.firstNameFieldKey)) return { ok: false, error: "firstNameFieldKey is invalid" };
  if (!optStr(m.consentFieldKey)) return { ok: false, error: "consentFieldKey is invalid" };
  if (!Array.isArray(m.fields) || !m.fields.every((r) => isRec(r) && str(r.sourceKey) && str(r.kitFieldKey)))
    return { ok: false, error: "fields is invalid" };
  if (m.fields.length > KIT_MAX_FIELDS) return { ok: false, error: `at most ${KIT_MAX_FIELDS} fields` };
  if (!Array.isArray(m.optionTags) || !m.optionTags.every((r) => isRec(r) && str(r.sourceKey) && str(r.optionId) && id(r.tagId)))
    return { ok: false, error: "optionTags is invalid" };
  if (!Array.isArray(m.hiddenRules) || !m.hiddenRules.every((r) => isRec(r) && str(r.sourceKey) && typeof r.equals === "string" && id(r.tagId)))
    return { ok: false, error: "hiddenRules is invalid" };
  if (!Array.isArray(m.alwaysTagIds) || !m.alwaysTagIds.every(id)) return { ok: false, error: "alwaysTagIds is invalid" };
  if (!optId(m.sequenceId)) return { ok: false, error: "sequenceId is invalid" };
  if (!optId(m.formId)) return { ok: false, error: "formId is invalid" };
  if (m.optIn !== "active" && m.optIn !== "double_opt_in_form") return { ok: false, error: "optIn must be active or double_opt_in_form" };
  if (m.optIn === "double_opt_in_form" && !id(m.formId)) return { ok: false, error: "double opt-in needs a Kit form" };
  const mapping: Mapping = {
    emailFieldKey: m.emailFieldKey as string,
    firstNameFieldKey: (m.firstNameFieldKey as string | null | undefined) ?? null,
    fields: (m.fields as FieldRule[]).map((r) => ({ sourceKey: r.sourceKey, kitFieldKey: r.kitFieldKey })),
    optionTags: (m.optionTags as OptionTagRule[]).map((r) => ({ sourceKey: r.sourceKey, optionId: r.optionId, tagId: r.tagId })),
    hiddenRules: (m.hiddenRules as HiddenValueRule[]).map((r) => ({ sourceKey: r.sourceKey, equals: r.equals, tagId: r.tagId })),
    alwaysTagIds: [...(m.alwaysTagIds as number[])],
    sequenceId: (m.sequenceId as number | null | undefined) ?? null,
    formId: (m.formId as number | null | undefined) ?? null,
    consentFieldKey: (m.consentFieldKey as string | null | undefined) ?? null,
    optIn: m.optIn,
  };
  return { ok: true, mapping };
}

/** Every Kit resource a mapping points at, for validation and for Kit webhook matching. */
export function referencedResources(m: Mapping): { tagIds: number[]; fieldKeys: string[]; sequenceId: number | null; formId: number | null } {
  const tagIds = new Set<number>([...m.alwaysTagIds, ...m.optionTags.map((r) => r.tagId), ...m.hiddenRules.map((r) => r.tagId)]);
  return {
    tagIds: [...tagIds],
    fieldKeys: [...new Set(m.fields.map((f) => f.kitFieldKey))],
    sequenceId: m.sequenceId ?? null,
    formId: m.formId ?? null,
  };
}

function isRec(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null;
}
