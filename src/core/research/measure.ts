import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { collectPerfReport, type CollectPerfOptions } from "./measure-collect";
import { formatPerfOutput, type PerfReport } from "./perf-contract";
import { cleanText } from "../team/clean-data";

export interface MeasureDependencies {
  collect?: (options: CollectPerfOptions) => Promise<PerfReport>;
  persist?: (path: string, teamId: string, report: PerfReport) => Promise<void>;
  output?: (line: string) => void;
  diagnostic?: (line: string) => void;
}

export const measureHelp = `Usage: npm run measure -- [--skip-tests] [--db PATH --team ID]
Requires npm run build, installed Electron and a desktop display. Missing targets
are omitted with diagnostics. Desktop startup: process launch to main renderer
load completion. Idle memory: sum of Electron process working sets after 5 seconds.
CLI startup: built CLI process launch through --help exit; no database is opened.
Bundle: total built renderer JS/CSS bytes, excluding source maps.
Tests: actual node:test file durations, slowest first; may take about 15 minutes.
Use --skip-tests to omit tests. Processes have time/output limits and use temporary
profiles/data. Persistence requires BOTH explicit flags and an existing team/database.
Output: one COBBLE_PERF_V1 JSON line; diagnostics go to stderr.`;

async function persist(
  path: string,
  teamId: string,
  report: PerfReport,
): Promise<void> {
  const { DatabaseSync } = await import("node:sqlite");
  // T1 owns this module and its installPerf/recordPerf API.
  const modulePath = "./perf";
  const { installPerf, recordPerf } = await import(modulePath);
  const db = new DatabaseSync(path, { open: false });
  // Do not invent a database or project. Opening an existing path only is mandatory.
  const { stat } = await import("node:fs/promises");
  if (!(await stat(path)).isFile())
    throw new Error("Choose an existing project database");
  db.open();
  try {
    if (!db.prepare("SELECT id FROM teams WHERE id = ?").get(teamId))
      throw new Error("Team does not exist in the selected database");
    installPerf(db);
    recordPerf(db, teamId, report);
  } finally {
    db.close();
  }
}

export async function runMeasure(
  args: string[],
  dependencies: MeasureDependencies = {},
): Promise<PerfReport | undefined> {
  const { values } = parseArgs({
    args,
    options: {
      db: { type: "string" },
      team: { type: "string" },
      "skip-tests": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  const output = dependencies.output ?? console.log;
  if (values.help) {
    output(measureHelp);
    return;
  }
  if (!!values.db !== !!values.team || values.db === "" || values.team === "")
    throw new Error("Use --db PATH and --team ID together");
  const diagnostic = (line: string) =>
    (dependencies.diagnostic ?? console.error)(cleanText(line).slice(0, 1000));
  const report = await (dependencies.collect ?? collectPerfReport)({
    skipTests: values["skip-tests"],
    diagnostic,
  });
  const line = formatPerfOutput(report);
  if (values.db && values.team)
    await (dependencies.persist ?? persist)(values.db, values.team, report);
  output(line);
  return report;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  runMeasure(process.argv.slice(2)).catch(() => {
    console.error(
      "Measurement failed. Check arguments, build prerequisites and the selected database/team. Use --help for definitions.",
    );
    process.exitCode = 1;
  });
}
