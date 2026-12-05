import type { DatabaseSync } from "node:sqlite";
import { addSource, listSources } from "./registry";
import { addRows, datasets, DATASET_LIMITS, installDatasets, parseCsv } from "./datasets";
import { cleanRow } from "./quality";
import { INTAKE_LIMITS } from "./intake";
import { cleanText } from "../team/clean-data";

export const MANUAL_DATA_MAX_BYTES = 5_000_000;
export interface ManualDataInput { name: string; content: string; format: "csv" | "text" }

export function parseManualDataMessage(text: string): (ManualDataInput & { format: "text" }) | null {
  const match = /^\s*this is data for ([^\r\n]+?)\s*:?\r?\n([\s\S]*)$/i.exec(text);
  return match ? { name: match[1]!.replace(/:$/, "").trim(), content: match[2]!, format: "text" } : null;
}

// Validate the CSV structure before the shared parser can discard extra cells.
function validateCsv(text: string): void {
  let quoted = false;
  let afterQuote = false;
  let field = "";
  let count = 1;
  let width: number | undefined;
  let cells: string[] = [];
  let nonempty = false;
  const endRow = () => {
    if (nonempty || field.trim()) {
      if (width !== undefined && width !== count) throw new Error("That CSV has rows with different numbers of columns.");
      if (width === undefined) {
        const names = [...cells, field].map((v, i) => v.trim() || `column${i + 1}`);
        if (new Set(names).size !== names.length || names.some((v) => v.length > 100))
          throw new Error("That CSV needs distinct, short column names.");
      }
      width = count;
    }
    cells = []; count = 1; field = ""; nonempty = false; afterQuote = false;
  };
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (c === '"') { quoted = false; afterQuote = true; }
      else field += c;
    } else if (c === ",") { nonempty ||= !!field.trim(); cells.push(field); count++; field = ""; afterQuote = false; }
    else if (c === "\r" || c === "\n") { if (c === "\r" && text[i + 1] === "\n") i++; endRow(); }
    else if (c === '"' && !field && !afterQuote) quoted = true;
    else {
      if (afterQuote || c === '"') throw new Error("That CSV has a misplaced quote.");
      field += c;
    }
  }
  if (quoted) throw new Error("That CSV has an unfinished quoted value.");
  endRow();
}

export function addManualData(db: DatabaseSync, teamId: string, input: ManualDataInput) {
  if (!input || typeof input.name !== "string" || typeof input.content !== "string" || !["csv", "text"].includes(input.format))
    throw new Error("Choose a CSV or text file to add.");
  if (Buffer.byteLength(input.content, "utf8") >= MANUAL_DATA_MAX_BYTES)
    throw new Error(input.format === "csv" || /\.(csv|txt)$/i.test(input.name)
      ? "That file is too large. Please use a file smaller than 5 MB."
      : "That pasted text is too large. Please use text smaller than 5 MB.");
  if (!input.content.trim()) throw new Error("That data is empty. Please add some text or rows.");
  const label = cleanText(input.name.replace(/\\/g, "/").split("/").at(-1) ?? "").replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 240);
  if (!label) throw new Error("Give the data a name first.");
  const base = label.replace(/[^\p{L}\p{N} ._-]/gu, " ").replace(/^[^\p{L}\p{N}]+/u, "").trim().slice(0, 50) || "Manual data";
  const content = cleanText(input.content);
  let rows: Record<string, unknown>[];
  if (input.format === "csv") {
    validateCsv(content.replace(/^\uFEFF/, ""));
    rows = parseCsv(content);
  } else {
    rows = [];
    for (let at = 0; at < content.length; at += INTAKE_LIMITS.textChunk) rows.push({ text: content.slice(at, at + INTAKE_LIMITS.textChunk) });
  }
  if (!rows.length) throw new Error("That data has no rows to add.");
  if (rows.some((row) => Object.keys(row).length > DATASET_LIMITS.columns || JSON.stringify(cleanRow(row, { emails: 0, phones: 0, secrets: 0 })).length > DATASET_LIMITS.rowChars))
    throw new Error("That data has a row that is too large. Please split it into smaller rows.");
  installDatasets(db);
  const names = new Set([...listSources(db, teamId), ...datasets(db, teamId)].map((s) => s.name.toLowerCase()));
  let name = base;
  for (let n = 2; names.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  const receivedAt = new Date().toISOString();
  db.exec("SAVEPOINT manual_data");
  try {
    const source = addSource(db, teamId, name, "manual", {});
    const result = addRows(db, teamId, { dataset: name, sourceId: source.id, rows, sourceRef: label, fetchedAt: receivedAt });
    db.exec("RELEASE manual_data");
    return { sourceId: source.id, name, added: result.added, receivedAt, message: `Added ${name}: ${result.added} row${result.added === 1 ? "" : "s"}.` };
  } catch (error) {
    db.exec("ROLLBACK TO manual_data; RELEASE manual_data");
    throw error;
  }
}
