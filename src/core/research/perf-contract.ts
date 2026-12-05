import { cleanText } from "../team/clean-data";

export type PerfMetric = { key: string; value: number; unit: "ms" | "bytes" };
export type PerfReport = {
  schemaVersion: 1;
  version: string;
  measuredAt: string;
  environment: string;
  metrics: PerfMetric[];
};

const prefix = "COBBLE_PERF_V1 ";
export function validatePerfReport(value: unknown): PerfReport {
  const fail = (): never => {
    throw new Error("Invalid performance report");
  };
  if (!value || typeof value !== "object" || Array.isArray(value))
    return fail();
  const r = value as PerfReport;
  if (
    Object.keys(r).sort().join() !==
    "environment,measuredAt,metrics,schemaVersion,version"
  )
    return fail();
  const safe = (s: unknown, max: number): s is string =>
    typeof s === "string" &&
    s.length > 0 &&
    s.length <= max &&
    cleanText(s) === s &&
    !/[\r\n\x00-\x1f]/.test(s);
  if (
    r.schemaVersion !== 1 ||
    !safe(r.version, 128) ||
    !safe(r.environment, 256) ||
    typeof r.measuredAt !== "string" ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(r.measuredAt) ||
    !Number.isFinite(Date.parse(r.measuredAt)) ||
    new Date(r.measuredAt).toISOString() !== r.measuredAt ||
    !Array.isArray(r.metrics) ||
    r.metrics.length > 1000
  )
    return fail();
  const keys = new Set<string>();
  for (const m of r.metrics) {
    if (
      !m ||
      Object.keys(m).sort().join() !== "key,unit,value" ||
      !safe(m.key, 256) ||
      keys.has(m.key) ||
      !Number.isFinite(m.value) ||
      m.value < 0 ||
      !["ms", "bytes"].includes(m.unit)
    )
      return fail();
    keys.add(m.key);
  }
  return r;
}

export function formatPerfOutput(report: PerfReport): string {
  return prefix + JSON.stringify(validatePerfReport(report));
}

export function parsePerfOutput(output: string): PerfReport {
  const lines = output.split(/\r?\n/).filter((line) => line.startsWith(prefix));
  if (lines.length !== 1 || lines[0].length > 400_000)
    throw new Error("Expected exactly one bounded performance report");
  return validatePerfReport(JSON.parse(lines[0].slice(prefix.length)));
}
