import type { Writable } from "node:stream";
import ExcelJS from "exceljs";
import type { ColumnInfo, DbAdapter } from "@dbweb/adapters";
import type { DbKind } from "@dbweb/shared-types";
import { buildMultiInsert, quoteIdent, tableRef } from "./dialect.js";

/**
 * Row fetching + per-format encoding shared by the single-table export
 * (`GET /api/connections/:id/export`) and the multi-table bundle
 * (`POST /api/connections/:id/export-bundle`).
 *
 * Encoding is incremental: every format here can be emitted as it is built,
 * so the bundle route never holds a finished archive. What is still buffered
 * is one table's rows at a time — `fetchTable` reads a whole table through
 * `adapter.execute`, and going finer means a cursor on every adapter plus an
 * answer for Mongo, where the CSV column list is the union of the keys of
 * *all* documents and so is not known until the last one. For a table too big
 * for that, Backups (pg_dump/mysqldump/mongodump) is still the right tool.
 */
export interface TableData {
  table: string;
  fields: string[];
  rows: unknown[][];
}

/** Key-value stores have no tabular shape to export. */
export function isExportable(kind: DbKind): boolean {
  return kind !== "redis" && kind !== "dragonfly";
}

/** SQL dumps only make sense where there is SQL to replay. */
export function supportsSqlFormat(kind: DbKind): boolean {
  return isExportable(kind) && kind !== "mongodb";
}

export async function fetchTable(
  adapter: DbAdapter,
  database: string,
  table: string,
  maxRows: number | undefined,
): Promise<TableData> {
  const statement = buildSelectAll(adapter.kind, database, table, maxRows);
  const result = await adapter.execute(statement, {
    // The adapter's own default caps at 1000 rows, which would silently
    // truncate an export. MAX_SAFE_INTEGER makes its truncate-check a no-op.
    maxRows: maxRows ?? Number.MAX_SAFE_INTEGER,
    database,
  });
  return { table, fields: result.fields, rows: result.rows };
}

/**
 * Build a dialect-aware SELECT *. Mongo gets a shell expression because the
 * adapter dispatches on the `db.` prefix; Redis is rejected before this is
 * called.
 *
 * `maxRows = undefined` means "no cap" — emit the statement without a
 * LIMIT/TOP/FETCH clause so the whole table comes back.
 */
export function buildSelectAll(
  kind: DbKind,
  database: string,
  table: string,
  maxRows: number | undefined,
): string {
  if (kind === "mongodb") {
    return maxRows == null ? `db.${table}.find()` : `db.${table}.find().limit(${maxRows})`;
  }
  const t = quoteSqlTable(kind, table);
  if (kind === "mssql") return maxRows == null ? `SELECT * FROM ${t}` : `SELECT TOP ${maxRows} * FROM ${t}`;
  if (kind === "oracle")
    return maxRows == null ? `SELECT * FROM ${t}` : `SELECT * FROM ${t} FETCH FIRST ${maxRows} ROWS ONLY`;
  if (kind === "clickhouse") {
    // ClickHouse takes LIMIT like Postgres, but `database.table` qualification
    // doesn't survive the Postgres-flavoured quoting helper — backtick each part.
    const dot = table.indexOf(".");
    const w = (s: string) => `\`${s.replace(/`/g, "``")}\``;
    const qualified = dot === -1 ? w(table) : `${w(table.slice(0, dot))}.${w(table.slice(dot + 1))}`;
    return maxRows == null ? `SELECT * FROM ${qualified}` : `SELECT * FROM ${qualified} LIMIT ${maxRows}`;
  }
  // postgres / mysql
  return maxRows == null ? `SELECT * FROM ${t}` : `SELECT * FROM ${t} LIMIT ${maxRows}`;
  // `database` is unused at this layer — ExecuteOptions.database puts the
  // adapter on the right DB. Kept on the signature for call-site symmetry.
  void database;
}

export function quoteSqlTable(kind: DbKind, name: string): string {
  const dot = name.indexOf(".");
  const [schema, table] = dot === -1 ? [null, name] : [name.slice(0, dot), name.slice(dot + 1)];
  if (kind === "mssql") {
    const w = (s: string) => `[${s.replace(/]/g, "]]")}]`;
    return schema ? `${w(schema)}.${w(table)}` : w(table);
  }
  if (kind === "postgres" || kind === "oracle") {
    const w = (s: string) => `"${s.replace(/"/g, '""')}"`;
    return schema ? `${w(schema)}.${w(table)}` : w(table);
  }
  const w = (s: string) => `\`${s.replace(/`/g, "``")}\``;
  return schema ? `${w(schema)}.${w(table)}` : w(table);
}

// ---------------------------------------------------------------- encoders

/**
 * Coerce a Mongo/BSON-flavoured value to a plain scalar before CSV/Excel
 * serialization. Without this, ObjectId and Date go through JSON.stringify
 * and gain literal `"..."` wrappers, which collide with CSV quoting and
 * produce `"""hex"""` triple-quoted cells.
 */
export function toCellValue(v: unknown): string | number | boolean | null {
  if (v === null || v === undefined) return null;
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "object") {
    const bson = (v as { _bsontype?: string })._bsontype;
    if (bson === "ObjectID" || bson === "ObjectId") return (v as { toString(): string }).toString();
    return JSON.stringify(v, jsonReplacer);
  }
  return String(v);
}

export function jsonReplacer(_k: string, v: unknown): unknown {
  if (v && typeof v === "object") {
    const bson = (v as { _bsontype?: string })._bsontype;
    if (bson === "ObjectID" || bson === "ObjectId") return (v as { toString(): string }).toString();
  }
  return v;
}

function csvEscape(v: unknown): string {
  const cell = toCellValue(v);
  if (cell === null) return "";
  // Normalize every flavour of in-field line break to CRLF. Excel for Mac
  // respects quote-state for embedded CRLF but treats a *lone* LF as a hard
  // row terminator even inside `"…"`, so a multi-line text field
  // (Vietnamese addresses, JSON blobs with `\n`) silently truncates the
  // import. Forcing CRLF keeps embedded breaks visible *and* parseable.
  const s = String(cell).replace(/\r\n|\r|\n/g, "\r\n");
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

/** UTF-8 BOM so Excel auto-detects the encoding instead of mangling Unicode. */
export const CSV_BOM = "﻿";

/**
 * Rows of one table as CSV, a chunk at a time.
 *
 * Chunked rather than per-row: a `yield` per row of a million-row table costs
 * a million generator resumptions and a million small writes through the
 * deflater for no memory benefit worth having.
 */
const CSV_CHUNK_ROWS = 500;

export function* csvChunks(fields: string[], rows: unknown[][], bom: boolean): Generator<string> {
  let buf = bom ? CSV_BOM : "";
  buf += fields.map((f) => csvEscape(f)).join(",");
  for (let i = 0; i < rows.length; i++) {
    // CRLF record terminator per RFC4180 — see the note in csvEscape.
    buf += "\r\n" + rows[i]!.map(csvEscape).join(",");
    if ((i + 1) % CSV_CHUNK_ROWS === 0) {
      yield buf;
      buf = "";
    }
  }
  if (buf.length > 0) yield buf;
}

/**
 * Rows of one table as a JSON array, a chunk at a time. Each document is
 * stringified on its own, so the whole array never exists as one string —
 * `JSON.stringify` on a 4 GB array throws past the V8 string limit long
 * before it runs out of heap.
 */
export function* jsonChunks(fields: string[], rows: unknown[][]): Generator<string> {
  if (rows.length === 0) {
    yield "[]";
    return;
  }
  let buf = "[";
  for (let i = 0; i < rows.length; i++) {
    const doc = Object.fromEntries(fields.map((f, j) => [f, rows[i]![j]]));
    buf += (i === 0 ? "\n  " : ",\n  ") + JSON.stringify(doc, jsonReplacer, 2).replace(/\n/g, "\n  ");
    if ((i + 1) % CSV_CHUNK_ROWS === 0) {
      yield buf;
      buf = "";
    }
  }
  yield buf + "\n]\n";
}

/** Excel caps sheet names at 31 chars and rejects a handful of symbols. */
function safeSheetName(name: string, taken: Set<string>): string {
  let base = name.slice(0, 31).replace(/[\\/?*[\]:]/g, "_") || "Sheet1";
  let candidate = base;
  let n = 2;
  while (taken.has(candidate.toLowerCase())) {
    const suffix = `~${n++}`;
    base = name.slice(0, 31 - suffix.length).replace(/[\\/?*[\]:]/g, "_");
    candidate = base + suffix;
  }
  taken.add(candidate.toLowerCase());
  return candidate;
}

const HEADER_FILL = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF0F0F0" } } as const;

/**
 * One workbook, one sheet per table, written to `out` as it is built.
 *
 * `WorkbookWriter` finishes each sheet into the zip as soon as it is
 * committed, so the only thing alive at once is the table currently being
 * read. The buffered `tablesToXlsx` below is still what the single-table
 * route uses, where there is nothing to stream past.
 */
export async function writeXlsxStream(
  out: Writable,
  tables: AsyncIterable<TableData>,
): Promise<void> {
  const wb = new ExcelJS.stream.xlsx.WorkbookWriter({ stream: out, useStyles: true });
  const taken = new Set<string>();
  let any = false;
  for await (const t of tables) {
    any = true;
    const sheet = wb.addWorksheet(safeSheetName(t.table, taken));
    sheet.columns = t.fields.map((f) => ({
      header: f,
      key: f,
      width: Math.min(40, Math.max(10, f.length + 2)),
    }));
    const header = sheet.getRow(1);
    header.font = { bold: true };
    header.alignment = { vertical: "middle" };
    header.fill = { ...HEADER_FILL };
    header.commit();
    for (const r of t.rows) {
      const cells: Record<string, string | number | boolean | null> = {};
      t.fields.forEach((f, i) => {
        cells[f] = toCellValue(r[i]);
      });
      sheet.addRow(cells).commit();
    }
    sheet.commit();
  }
  // Excel refuses to open a workbook with no sheets at all.
  if (!any) wb.addWorksheet("Empty").commit();
  await wb.commit();
}

// -------------------------------------------------------------- sql dumps

/** INSERT batch size — big enough to be fast, small enough to stay readable. */
const INSERT_CHUNK = 200;

export function* sqlInsertChunks(
  kind: DbKind,
  database: string,
  table: string,
  fields: string[],
  rows: unknown[][],
): Generator<string> {
  if (rows.length === 0) {
    yield `-- ${table}: no rows\n`;
    return;
  }
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    yield buildMultiInsert(kind, database, table, fields, rows.slice(i, i + INSERT_CHUNK)) + ";\n";
  }
}

/**
 * Best-effort CREATE TABLE. MySQL and ClickHouse hand back the real DDL via
 * SHOW CREATE TABLE; everywhere else we reconstruct it from column metadata,
 * which gets types, nullability and the primary key but *not* indexes,
 * foreign keys, checks or triggers — hence `exact: false` and the warning
 * comment the caller prints. The Backups flow is the answer for a faithful
 * schema dump.
 */
export async function fetchDdl(
  adapter: DbAdapter,
  database: string,
  table: string,
): Promise<{ sql: string; exact: boolean } | null> {
  const kind = adapter.kind;
  try {
    if (kind === "mysql") {
      const res = await adapter.execute(`SHOW CREATE TABLE ${tableRef(kind, database, table)}`, {
        maxRows: 1,
        database,
      });
      const sql = res.rows[0]?.[1];
      if (typeof sql === "string") return { sql: sql + ";", exact: true };
    }
    if (kind === "clickhouse") {
      const res = await adapter.execute(
        `SHOW CREATE TABLE ${quoteSqlTable(kind, table.includes(".") ? table : `${database}.${table}`)}`,
        { maxRows: 1, database },
      );
      const sql = res.rows[0]?.[0];
      if (typeof sql === "string") return { sql: sql + ";", exact: true };
    }
  } catch {
    // Fall through to the reconstructed form below.
  }
  try {
    const cols = await adapter.describeObject(database, table);
    if (cols.length === 0) return null;
    return { sql: generateDdl(kind, database, table, cols), exact: false };
  } catch {
    return null;
  }
}

function generateDdl(kind: DbKind, database: string, table: string, cols: ColumnInfo[]): string {
  const lines = cols.map((c) => {
    const parts = [`  ${quoteIdent(kind, c.name)} ${c.dataType}`];
    if (!c.nullable) parts.push(" NOT NULL");
    if (c.default != null && c.default !== "") parts.push(` DEFAULT ${c.default}`);
    return parts.join("");
  });
  const pk = cols.filter((c) => c.primaryKey).map((c) => quoteIdent(kind, c.name));
  if (pk.length > 0) lines.push(`  PRIMARY KEY (${pk.join(", ")})`);
  return `CREATE TABLE ${tableRef(kind, database, table)} (\n${lines.join(",\n")}\n);`;
}
