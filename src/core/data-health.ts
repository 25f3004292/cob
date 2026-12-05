import type { DatabaseSync } from "node:sqlite";

export const DATA_HEALTH_LAST_CHECK_KEY = "dataHealth:lastCheckAt";
export const DATA_HEALTH_BACKUP_KEY = "dataHealth:lastBackupPath";

export interface DataHealthIssue {
  kind: "integrity" | "foreign-key" | "json" | "query";
  table?: string;
  rowId?: string;
  column?: string;
  message: string;
}

export interface DataHealthReport {
  healthy: boolean;
  checkedAt: number;
  counts: { events: number; chatMessages: number };
  issues: DataHealthIssue[];
  backupPath: string | null;
}

const requiredTables = [
  "teams",
  "team_members",
  "team_roles",
  "team_runs",
  "team_tasks",
  "team_decisions",
  "team_events",
  "team_project_chat",
  "team_chat",
  "team_inbox",
];
const quote = (name: string) => `"${name.replaceAll('"', '""')}"`;

export function checkDataHealth(
  db: DatabaseSync,
  options: { now?: number } = {},
): DataHealthReport {
  const report: DataHealthReport = {
    healthy: false,
    checkedAt: options.now ?? Date.now(),
    counts: { events: 0, chatMessages: 0 },
    issues: [],
    backupPath: null,
  };
  const probe = (message: string, run: () => void, table?: string) => {
    try {
      run();
    } catch {
      report.issues.push({ kind: "query", table, message });
    }
  };
  probe("Could not complete integrity_check.", () => {
    let rows = 0;
    for (const row of db.prepare("PRAGMA integrity_check").iterate()) {
      rows++;
      if (Object.values(row)[0] !== "ok")
        report.issues.push({
          kind: "integrity",
          message: "SQLite integrity check failed.",
        });
    }
    if (!rows)
      report.issues.push({
        kind: "query",
        message: "Integrity check returned no result.",
      });
  });
  probe("Could not complete foreign_key_check.", () => {
    for (const row of db.prepare("PRAGMA foreign_key_check").iterate()) {
      report.issues.push({
        kind: "foreign-key",
        table: String(row.table),
        ...(row.rowid === null ? {} : { rowId: String(row.rowid) }),
        message: "Foreign key reference is missing.",
      });
    }
  });
  probe("Could not inspect team table schema.", () => {
    const tables = db
      .prepare("SELECT name FROM sqlite_schema WHERE type='table'")
      .all()
      .map((row) => String(row.name));
    for (const table of requiredTables) {
      if (!tables.includes(table))
        report.issues.push({
          kind: "query",
          table,
          message: "Required table is missing.",
        });
    }
    for (const table of tables.filter(
      (name) => name === "teams" || name.startsWith("team_"),
    )) {
      probe(
        "Could not inspect JSON data.",
        () => {
          const columns = db
            .prepare(`PRAGMA table_info(${quote(table)})`)
            .all();
          if (!columns.some((column) => column.name === "data")) {
            if (
              requiredTables.includes(table) &&
              !["team_members", "team_roles"].includes(table)
            )
              report.issues.push({
                kind: "query",
                table,
                column: "data",
                message: "Required data column is missing.",
              });
            return;
          }
          for (const row of db
            .prepare(
              `SELECT CAST(rowid AS TEXT) AS health_rowid, data FROM ${quote(table)}`,
            )
            .iterate()) {
            try {
              if (typeof row.data !== "string") throw new Error();
              JSON.parse(row.data);
            } catch {
              report.issues.push({
                kind: "json",
                table,
                rowId: String(row.health_rowid),
                column: "data",
                message: "Stored JSON cannot be parsed.",
              });
            }
          }
        },
        table,
      );
    }
  });
  const count = (table: string): number => {
    let result = 0;
    probe(
      "Could not count records.",
      () => {
        result = Number(
          db.prepare(`SELECT count(*) AS total FROM ${quote(table)}`).get()!
            .total,
        );
      },
      table,
    );
    return result;
  };
  report.counts.events = count("team_events");
  report.counts.chatMessages = count("team_chat") + count("team_project_chat");
  probe(
    "Could not read recorded backup setting.",
    () => {
      const row = db
        .prepare("SELECT value FROM settings WHERE key=?")
        .get(DATA_HEALTH_BACKUP_KEY);
      if (row) {
        const value: unknown = JSON.parse(String(row.value));
        if (typeof value !== "string") throw new Error();
        report.backupPath = value;
      }
    },
    "settings",
  );
  report.healthy = report.issues.length === 0;
  return report;
}

export function checkDataHealthDaily(
  db: DatabaseSync,
  options: { now?: number } = {},
): DataHealthReport | null {
  const now = options.now ?? Date.now();
  let began = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    began = true;
    const row = db
      .prepare("SELECT value FROM settings WHERE key=?")
      .get(DATA_HEALTH_LAST_CHECK_KEY);
    let previous: unknown;
    try {
      previous = row ? JSON.parse(String(row.value)) : undefined;
    } catch {
      /* Due. */
    }
    if (
      typeof previous === "number" &&
      Number.isFinite(previous) &&
      now - previous < 86_400_000
    ) {
      db.exec("COMMIT");
      return null;
    }
    db.prepare(
      "INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    ).run(DATA_HEALTH_LAST_CHECK_KEY, JSON.stringify(now));
    db.exec("COMMIT");
  } catch {
    if (began) {
      try {
        db.exec("ROLLBACK");
      } catch {
        /* Preserve the original diagnostic. */
      }
    }
    const report = checkDataHealth(db, { now });
    report.issues.push({
      kind: "query",
      table: "settings",
      message: "Could not claim daily health check timestamp.",
    });
    report.healthy = false;
    return report;
  }
  return checkDataHealth(db, { now });
}

export function formatDataHealthSummary(report: DataHealthReport): string {
  if (report.healthy)
    return `Database healthy: ${report.counts.events.toLocaleString("en-US")} events, ${report.counts.chatMessages.toLocaleString("en-US")} chat messages.`;
  const plain = (value: string) =>
    value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  const issues = report.issues
    .map((issue) => {
      const location = [
        issue.table && `table ${plain(issue.table)}`,
        issue.rowId !== undefined && `row ${plain(issue.rowId)}`,
        issue.column && `column ${plain(issue.column)}`,
      ]
        .filter(Boolean)
        .join(", ");
      return `${issue.kind}${location ? ` (${location})` : ""}: ${plain(issue.message)}`;
    })
    .join(" ");
  const backup =
    report.backupPath !== null
      ? `Recorded backup candidate: ${plain(report.backupPath)}. Verify this backup before considering recovery; it has not been validated by this check.`
      : "No backup is recorded.";
  return `Database unhealthy. ${issues} ${backup}`;
}
