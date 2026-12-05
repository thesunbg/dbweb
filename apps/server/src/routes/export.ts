import { PassThrough, Readable } from "node:stream";
import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { DbAdapter } from "@dbweb/adapters";
import { getAdapter } from "../services/adapter-pool.js";
import { getConnection } from "../store/connections.js";
import { zipStream, type ZipSource } from "../services/zip.js";
import {
  csvChunks,
  fetchDdl,
  fetchTable,
  isExportable,
  jsonChunks,
  sqlInsertChunks,
  supportsSqlFormat,
  writeXlsxStream,
  type TableData,
} from "../services/table-export.js";

/**
 * Two shapes of the same idea:
 *
 *  - `GET  /api/connections/:id/export`        one table, one file.
 *  - `POST /api/connections/:id/export-bundle` N tables. CSV/JSON come back as
 *                                              a .zip, SQL as one .sql script,
 *                                              XLSX as one workbook with a
 *                                              sheet per table.
 *
 * Both are unbounded by default — the user clicked "Export" expecting *the
 * whole table*, not a silently capped slice. `limit` opts into a cap.
 *
 * The bundle route streams. It used to read every table into an array and
 * then encode the lot into one Buffer, so exporting a 4 GB database needed
 * 4 GB of rows plus a 4 GB archive resident before the first byte left the
 * process. Now each table is read, encoded and written out in turn, and the
 * zip is produced on the way past, so the high-water mark is one table.
 *
 * What that costs: the response is chunked, so there is no Content-Length
 * and no determinate progress bar, and a failure after the first byte cannot
 * become a JSON error — the stream is destroyed instead, which the browser
 * reports as a failed download rather than a short file. Connection, engine
 * and format are checked before any header goes out, and so is the first
 * table, which is where nearly every export failure actually happens.
 *
 * A single table bigger than memory is still out of reach here; Backups
 * (pg_dump/mysqldump/mongodump) is the tool for that and the UI says so.
 */

interface ExportQuery {
  database: string;
  table: string;
  format: "json" | "csv" | "xlsx";
  limit?: string;
}

const bundleSchema = z.object({
  database: z.string().min(1),
  tables: z.array(z.string().min(1)).min(1).max(500),
  format: z.enum(["json", "csv", "xlsx", "sql"]),
  /** Row cap per table. Omitted means "everything". */
  limit: z.number().int().positive().optional(),
  /** SQL only: prepend a best-effort CREATE TABLE before the INSERTs. */
  includeSchema: z.boolean().optional(),
});

export async function exportRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/connections/:id/export", async (req, reply) => {
    const { id } = req.params as { id: string };
    const q = req.query as ExportQuery;
    if (!q.database || !q.table || !q.format) {
      return bad(reply, "BAD_INPUT", "database, table, format required");
    }
    if (!["json", "csv", "xlsx"].includes(q.format)) {
      return bad(reply, "BAD_INPUT", "format must be json|csv|xlsx");
    }
    const parsedLimit = q.limit ? parseInt(q.limit, 10) : NaN;
    const maxRows = Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined;

    // Check the stored kind first: opening a connection only to refuse the
    // export wastes a dial-out (and a pool slot) on every KV store.
    const conn = await getConnection(id);
    if (!conn) return bad(reply, "NOT_FOUND", "Connection not found", 404);
    if (!isExportable(conn.kind)) {
      return bad(reply, "NOT_SUPPORTED", "Export not applicable to key-value stores");
    }

    let adapter;
    try {
      adapter = await getAdapter(id);
    } catch (err) {
      return bad(reply, "CONNECT_FAILED", (err as Error).message);
    }

    let data: TableData;
    try {
      data = await fetchTable(adapter, q.database, q.table, maxRows);
    } catch (err) {
      return bad(reply, "EXPORT_FAILED", (err as Error).message);
    }

    const safeName = safeFile(q.table);
    reply.header("Content-Disposition", `attachment; filename="${safeName}.${q.format}"`);

    // Chunked out, like the bundle route. Building the answer as one string
    // put a hard ceiling on this endpoint that had nothing to do with memory
    // pressure: `JSON.stringify` of a table past ~536 million characters
    // throws `RangeError: Invalid string length`, V8's maximum, so a large
    // table failed outright rather than exporting slowly.
    if (q.format === "json") {
      reply.header("Content-Type", "application/json; charset=utf-8");
      return reply.send(Readable.from(jsonChunks(data.fields, data.rows)));
    }
    if (q.format === "csv") {
      reply.header("Content-Type", "text/csv; charset=utf-8");
      return reply.send(Readable.from(csvChunks(data.fields, data.rows, true)));
    }
    reply.header(
      "Content-Type",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    );
    const out = new PassThrough();
    void writeXlsxStream(out, (async function* () { yield data; })()).catch((err: Error) => {
      req.log.error({ err }, "xlsx export failed mid-stream");
      out.destroy(err);
    });
    return reply.send(out);
  });

  app.post("/api/connections/:id/export-bundle", async (req, reply) => {
    const { id } = req.params as { id: string };
    const parsed = bundleSchema.safeParse(req.body);
    if (!parsed.success) return bad(reply, "BAD_INPUT", parsed.error.issues[0]?.message ?? "Bad input");
    const { database, tables, format, limit, includeSchema } = parsed.data;

    const conn = await getConnection(id);
    if (!conn) return bad(reply, "NOT_FOUND", "Connection not found", 404);
    if (!isExportable(conn.kind)) {
      return bad(reply, "NOT_SUPPORTED", "Export not applicable to key-value stores");
    }
    if (format === "sql" && !supportsSqlFormat(conn.kind)) {
      return bad(reply, "NOT_SUPPORTED", `SQL export is not available for ${conn.kind}`);
    }

    let adapter: DbAdapter;
    try {
      adapter = await getAdapter(id);
    } catch (err) {
      return bad(reply, "CONNECT_FAILED", (err as Error).message);
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
    const base = `${safeFile(conn.name)}-${safeFile(database)}-${stamp}`;

    /**
     * One table at a time, in the order the user picked them. Sequential on
     * purpose: a pool holds a handful of connections and ten parallel
     * full-table scans would starve the rest of the app — and reading ahead
     * would put back exactly the memory this route is trying not to use.
     */
    async function* eachTable(): AsyncGenerator<TableData> {
      for (const table of tables) {
        try {
          yield await fetchTable(adapter, database, table, limit);
        } catch (err) {
          throw new Error(`${table}: ${(err as Error).message}`);
        }
      }
    }

    // Read the first table before any header goes out. Almost every failure
    // this route sees — a table that is gone, a permission the user does not
    // have, a connection that drops — happens on the first read, and once the
    // response has started the only thing left is to destroy it. Paying for
    // one table up front (which the loop holds anyway) keeps a real
    // `EXPORT_FAILED` with the engine's own message for that case.
    const pending = eachTable();
    let head: IteratorResult<TableData>;
    try {
      head = await pending.next();
    } catch (err) {
      return bad(reply, "EXPORT_FAILED", (err as Error).message);
    }
    async function* allTables(): AsyncGenerator<TableData> {
      if (head.done) return;
      yield head.value;
      yield* pending;
    }

    const attach = (filename: string, mime: string): void => {
      reply.header("Content-Disposition", `attachment; filename="${filename}"`);
      reply.type(mime);
    };

    if (format === "sql") {
      attach(`${base}.sql`, "application/sql; charset=utf-8");
      return reply.send(Readable.from(sqlBundle(adapter, database, includeSchema === true, conn.name, tables.length, allTables())));
    }

    if (format === "xlsx") {
      attach(`${base}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      // WorkbookWriter pushes into a stream rather than returning one, so the
      // reply gets the read end and the writer runs alongside it. A failure
      // has to be forwarded by hand or the download would hang on a stream
      // nobody is going to end.
      const out = new PassThrough();
      void writeXlsxStream(out, allTables()).catch((err: Error) => {
        req.log.error({ err }, "xlsx export failed mid-stream");
        out.destroy(err);
      });
      return reply.send(out);
    }

    // csv / json — a single table needs no archive wrapper.
    const ext = format;
    const encode = (t: TableData): Generator<string> =>
      format === "csv" ? csvChunks(t.fields, t.rows, true) : jsonChunks(t.fields, t.rows);

    if (tables.length === 1) {
      const mime = format === "csv" ? "text/csv; charset=utf-8" : "application/json; charset=utf-8";
      attach(`${safeFile(tables[0]!)}.${ext}`, mime);
      return reply.send(
        Readable.from(
          (async function* () {
            for await (const t of allTables()) yield* encode(t);
          })(),
        ),
      );
    }

    attach(`${base}.zip`, "application/zip");
    const taken = new Set<string>();
    async function* entries(): AsyncGenerator<ZipSource> {
      for await (const t of allTables()) {
        // The entry's `data` is pulled lazily, after the zip writer has put
        // this entry's header out — so the name has to be claimed now, in
        // selection order, while the body is produced later.
        yield {
          name: uniqueEntryName(`${safeFile(t.table)}.${ext}`, taken),
          data: (async function* () {
            yield* encode(t);
          })(),
        };
      }
    }
    return reply.send(Readable.from(zipStream(entries())));
  });
}

/** The `-- header` block plus every table's DDL and INSERTs, streamed. */
async function* sqlBundle(
  adapter: DbAdapter,
  database: string,
  includeSchema: boolean,
  connName: string,
  tableCount: number,
  tables: AsyncIterable<TableData>,
): AsyncGenerator<string> {
  yield sqlHeader(connName, database, tableCount, includeSchema);
  for await (const t of tables) {
    yield `\n-- ----------------------------------------------------------\n`;
    yield `-- ${t.table} (${t.rows.length} rows)\n`;
    yield `-- ----------------------------------------------------------\n`;
    if (includeSchema) {
      const ddl = await fetchDdl(adapter, database, t.table);
      if (ddl) {
        if (!ddl.exact) {
          yield `-- NOTE: reconstructed from column metadata — no indexes,\n`;
          yield `--       foreign keys, checks or triggers. Use Backups for an exact dump.\n`;
        }
        yield ddl.sql + "\n\n";
      } else {
        yield `-- (schema unavailable for this object)\n`;
      }
    }
    yield* sqlInsertChunks(adapter.kind, database, t.table, t.fields, t.rows);
  }
}

function sqlHeader(connName: string, database: string, tableCount: number, withSchema: boolean): string {
  return [
    `-- dbweb export`,
    `-- connection : ${connName}`,
    `-- database   : ${database}`,
    `-- tables     : ${tableCount}`,
    `-- generated  : ${new Date().toISOString()}`,
    `--`,
    withSchema
      ? `-- Schema is best-effort; see the per-table notes below.`
      : `-- Data only (INSERT statements). Tick "Include schema" for CREATE TABLE.`,
    `-- For a faithful dump with indexes and triggers, use Backups (pg_dump / mysqldump).`,
    ``,
  ].join("\n");
}

/** Strip anything that would break a Content-Disposition or a zip entry path. */
function safeFile(name: string): string {
  return name.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "_") || "export";
}

function uniqueEntryName(name: string, taken: Set<string>): string {
  if (!taken.has(name.toLowerCase())) {
    taken.add(name.toLowerCase());
    return name;
  }
  const dot = name.lastIndexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const ext = dot === -1 ? "" : name.slice(dot);
  let n = 2;
  let candidate = `${stem}-${n}${ext}`;
  while (taken.has(candidate.toLowerCase())) candidate = `${stem}-${++n}${ext}`;
  taken.add(candidate.toLowerCase());
  return candidate;
}

function bad(reply: FastifyReply, code: string, message: string, status = 400) {
  return reply.code(status).send({ ok: false, error: { code, message } });
}
