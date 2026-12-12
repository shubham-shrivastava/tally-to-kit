/**
 * Structured logger with an allowlist. Any key not on the list is dropped, so
 * a field value, email, token or URL cannot reach the logs by accident.
 */
import { now } from "./runtime";

export const LOG_KEYS = [
  "level",
  "kind",
  "route",
  "account_id",
  "connection_id",
  "submission_id",
  "attempt",
  "step",
  "kit_status",
  "error_class",
  "duration_ms",
  "count",
  "reason",
  "status",
  "content_version",
] as const;

type LogKey = (typeof LOG_KEYS)[number];
export type LogFields = Partial<
  Record<LogKey, string | number | boolean | null | undefined>
>;

const ALLOWED = new Set<string>(LOG_KEYS);
const SAFE_VALUE = /^[A-Za-z0-9_.:\-/ ]{0,120}$/;

/** Builds the log record. Exported for the redaction tests. */
export function buildRecord(
  level: string,
  kind: string,
  fields: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {
    ts: new Date(now()).toISOString(),
    level,
    kind,
  };
  for (const [k, v] of Object.entries(fields)) {
    if (!ALLOWED.has(k) || k === "level" || k === "kind") continue;
    if (v === undefined) continue;
    if (typeof v === "number" || typeof v === "boolean" || v === null) {
      out[k] = v;
    } else if (
      typeof v === "string" &&
      SAFE_VALUE.test(v) &&
      !v.includes("@")
    ) {
      out[k] = v;
    } else {
      out[k] = "[redacted]";
    }
  }
  return out;
}

let sink: (line: string) => void = (line) => console.log(line);

export function setLogSink(fn: (line: string) => void): () => void {
  const prev = sink;
  sink = fn;
  return () => {
    sink = prev;
  };
}

export function log(
  level: "info" | "warn" | "error",
  kind: string,
  fields: LogFields = {},
): void {
  sink(JSON.stringify(buildRecord(level, kind, fields)));
}
