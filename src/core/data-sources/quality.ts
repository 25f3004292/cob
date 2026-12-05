/**
 * Data quality on intake: personal data and secrets are removed from every
 * row before it is stored (with a count of what was removed), and each
 * dataset gets a short quality report: columns that are mostly empty, the
 * duplicate rate, columns whose values do not match their type, and outliers
 * by a robust rule (more than 3.5 median deviations from the median).
 */
import { redactSecrets } from "../team/project-memory";
import type { DatasetColumn } from "./datasets";

const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/g;
// Phone numbers: 10 or more digits with optional +, spaces, dashes, dots or brackets.
const PHONE = /(?<![\w.])\+?\d[\d\s().-]{8,}\d(?![\w.])/g;

export interface Removed {
  emails: number;
  phones: number;
  secrets: number;
}

/** A text value with emails, phone numbers and secrets replaced; counts what was removed. */
export function cleanValue(value: string, removed: Removed): string {
  let out = value.replace(EMAIL, () => {
    removed.emails++;
    return "[email]";
  });
  out = out.replace(PHONE, (m) => {
    // Dates and plain numbers are not phone numbers.
    if (/^\d{4}-\d{2}-\d{2}/.test(m) || (m.replace(/\D/g, "").length < 10)) return m;
    removed.phones++;
    return "[phone]";
  });
  const before = out;
  out = redactSecrets(out);
  if (out !== before) removed.secrets++;
  return out;
}

/** A row with personal data and secrets removed from every text value. */
export function cleanRow(row: Record<string, unknown>, removed: Removed): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) out[k.slice(0, 100)] = typeof v === "string" ? cleanValue(v, removed) : v;
  return out;
}

export interface QualityReport {
  rows: number;
  duplicateRate: number;
  mostlyEmpty: string[];
  typeMismatches: { column: string; count: number }[];
  outliers: { column: string; count: number; examples: number[] }[];
  removed: Removed;
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
}

/** The quality of a dataset from its rows and inferred columns. */
export function qualityReport(
  rows: readonly Record<string, unknown>[],
  columns: readonly DatasetColumn[],
  duplicates: number,
  removed: Removed,
): QualityReport {
  const n = rows.length;
  const empty = (v: unknown) => v === null || v === undefined || (typeof v === "string" && !v.trim());
  const mostlyEmpty = columns.filter((c) => n && rows.filter((r) => empty(r[c.name])).length / n >= 0.8).map((c) => c.name);
  const typeMismatches: QualityReport["typeMismatches"] = [];
  const outliers: QualityReport["outliers"] = [];
  for (const column of columns.filter((c) => c.type === "number")) {
    const values = rows.map((r) => r[column.name]).filter((v) => !empty(v));
    const numbers = values.map((v) => Number(v)).filter((v) => Number.isFinite(v));
    const bad = values.length - numbers.length;
    if (bad) typeMismatches.push({ column: column.name, count: bad });
    if (numbers.length >= 8) {
      const m = median(numbers);
      const mad = median(numbers.map((v) => Math.abs(v - m))) || 1e-9;
      const far = numbers.filter((v) => Math.abs(v - m) / (1.4826 * mad) > 3.5);
      if (far.length) outliers.push({ column: column.name, count: far.length, examples: far.slice(0, 3) });
    }
  }
  return {
    rows: n,
    duplicateRate: n + duplicates ? Math.round((duplicates / (n + duplicates)) * 1000) / 1000 : 0,
    mostlyEmpty,
    typeMismatches,
    outliers,
    removed,
  };
}

export function qualityText(name: string, q: QualityReport): string {
  const parts = [
    q.duplicateRate ? `${Math.round(q.duplicateRate * 100)}% duplicates dropped` : "",
    q.mostlyEmpty.length ? `mostly empty: ${q.mostlyEmpty.join(", ")}` : "",
    ...q.typeMismatches.map((t) => `${t.count} non-numbers in ${t.column}`),
    ...q.outliers.map((o) => `${o.count} unusual values in ${o.column} (e.g. ${o.examples.join(", ")})`),
    q.removed.emails || q.removed.phones || q.removed.secrets
      ? `removed ${[q.removed.emails && `${q.removed.emails} email${q.removed.emails === 1 ? "" : "s"}`, q.removed.phones && `${q.removed.phones} phone number${q.removed.phones === 1 ? "" : "s"}`, q.removed.secrets && `${q.removed.secrets} secret${q.removed.secrets === 1 ? "" : "s"}`].filter(Boolean).join(", ")}`
      : "",
  ].filter(Boolean);
  return `${name}: ${q.rows} rows${parts.length ? `; ${parts.join("; ")}` : "; looks clean"}`;
}
