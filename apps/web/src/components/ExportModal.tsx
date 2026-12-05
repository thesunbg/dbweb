import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import type { ConnectionConfig } from "@dbweb/shared-types";
import { api } from "../api.js";
import {
  bundleExtension,
  canPickSaveLocation,
  downloadBlob,
  pickSaveTarget,
  safeFileName,
  streamToTarget,
  suggestedExportName,
  type SaveTarget,
} from "../lib/export.js";
import { Modal, toast } from "../lib/ui.js";
import { fmtBytes, fmtRows } from "../lib/format.js";
import { sumStats, TablePicker } from "./TablePicker.js";

type Format = "csv" | "json" | "xlsx" | "sql";

interface Props {
  connection: ConnectionConfig;
  database?: string;
  /** Pre-tick the table the user came from (tree / browse tab). */
  initialTables?: string[];
  /** Tick every table once the listing arrives — "export whole database". */
  selectAll?: boolean;
  onClose: () => void;
}

const FORMATS: { value: Format; label: string; note: string }[] = [
  { value: "csv", label: "CSV", note: "One .csv per table, zipped when you pick more than one." },
  { value: "json", label: "JSON", note: "One .json per table, zipped when you pick more than one." },
  { value: "xlsx", label: "Excel (.xlsx)", note: "A single workbook with one sheet per table." },
  { value: "sql", label: "SQL", note: "One .sql script of INSERT statements, in selection order." },
];

/**
 * Pick N tables, get files. Everything is read through the normal adapter, so
 * this works for every engine the app supports — no pg_dump/mysqldump needed.
 * The honest trade-off (no indexes, no triggers, buffered in memory) is
 * spelled out in the footer and points at Backups instead.
 */
export function ExportModal({ connection, database, initialTables, selectAll, onClose }: Props) {
  const [db, setDb] = useState(database ?? connection.database ?? "");
  const [tables, setTables] = useState<string[]>(initialTables ?? []);
  const [format, setFormat] = useState<Format>("csv");
  const [includeSchema, setIncludeSchema] = useState(true);
  const [limit, setLimit] = useState("");
  const [fileName, setFileName] = useState("");

  const sqlAvailable = connection.kind !== "mongodb";

  const dbs = useQuery({
    queryKey: ["dbs", connection.id],
    queryFn: () => api.listDatabases(connection.id),
  });
  const objects = useQuery({
    queryKey: ["objects", connection.id, db],
    queryFn: () => api.listObjects(connection.id, db),
    enabled: db.length > 0,
  });

  // Separate from the listing: on Mongo this is one round trip per
  // collection, and the picker has to be usable long before it finishes.
  const statsQuery = useQuery({
    queryKey: ["object-stats", connection.id, db],
    queryFn: () => api.listObjectStats(connection.id, db),
    enabled: db.length > 0,
    staleTime: 60_000,
  });
  const stats = useMemo(
    () => new Map((statsQuery.data ?? []).map((s) => [s.name, s])),
    [statsQuery.data],
  );
  const picked = useMemo(() => sumStats(tables, stats), [tables, stats]);

  // Where the file lands. The OS save sheet covers folder *and* name in one
  // dialog, so the text box here is only the suggestion it opens with — and
  // the actual filename when the browser has no picker and the file goes to
  // the download folder.
  const canPick = useMemo(() => canPickSaveLocation(), []);
  const ext = bundleExtension(format, tables.length);
  const defaultBase = useMemo(
    () => suggestedExportName(connection.name, db || "export"),
    [connection.name, db],
  );
  // Users type "backup.csv" as readily as "backup"; strip an extension they
  // already wrote rather than producing "backup.csv.csv".
  const base = safeFileName((fileName.trim() || defaultBase).replace(/\.[A-Za-z0-9]{1,5}$/, ""));
  const outName = `${base}.${ext}`;

  // Switching database invalidates the previous picks.
  const lastDb = useRef(db);
  useEffect(() => {
    if (lastDb.current === db) return;
    lastDb.current = db;
    setTables([]);
  }, [db]);

  // "Export whole database" arrives before the table list does, so the ticking
  // happens here. Once per database, so the user can untick afterwards without
  // this putting the boxes back.
  const autoPicked = useRef<string | null>(null);
  useEffect(() => {
    if (!selectAll || !objects.data || autoPicked.current === db) return;
    autoPicked.current = db;
    setTables(
      objects.data
        .filter((o) => o.kind === "table" || o.kind === "view" || o.kind === "collection")
        .map((o) => o.name),
    );
  }, [selectAll, objects.data, db]);

  const run = useMutation({
    // `target` is the file the user already picked, or null to fall back to
    // the browser download folder. Picking happens in the click handler, not
    // here: the save sheet needs user activation, which does not survive the
    // export request.
    mutationFn: async (target: SaveTarget | null) => {
      const parsedLimit = parseInt(limit, 10);
      const res = await api.exportBundleResponse(connection.id, {
        database: db,
        tables,
        format,
        limit: Number.isFinite(parsedLimit) && parsedLimit > 0 ? parsedLimit : undefined,
        includeSchema: format === "sql" ? includeSchema : undefined,
      });
      if (target) {
        await streamToTarget(target, res);
        return target.name;
      }
      downloadBlob(outName, await res.blob());
      return outName;
    },
    onSuccess: (filename) => {
      toast.info(`Exported ${tables.length} table${tables.length === 1 ? "" : "s"} → ${filename}`);
      onClose();
    },
    onError: (e) => toast.error((e as Error).message),
  });

  // Opens the save sheet first, then exports. Awaiting anything before the
  // picker spends the click's user activation and Chrome refuses the dialog.
  const startExport = async () => {
    if (!canPick) {
      run.mutate(null);
      return;
    }
    let target: SaveTarget | null;
    try {
      target = await pickSaveTarget(outName);
    } catch (e) {
      toast.error((e as Error).message);
      return;
    }
    // Dismissed the dialog — that is a cancel, not a failure.
    if (!target) return;
    run.mutate(target);
  };

  const formats = sqlAvailable ? FORMATS : FORMATS.filter((f) => f.value !== "sql");
  const activeNote = formats.find((f) => f.value === format)?.note;
  // Warn on actual weight where the catalog gave us one, and fall back to a
  // table count where it did not. 200 MB is roughly where a browser download
  // of a buffered response starts to feel like a mistake.
  const HEAVY_BYTES = 200 * 1024 * 1024;
  const heavy =
    tables.length > 0 &&
    (picked.bytes !== undefined ? picked.bytes > HEAVY_BYTES : tables.length >= 10);

  const canRun = db.length > 0 && tables.length > 0 && !run.isPending;

  return (
    <Modal title={`Export tables · ${connection.name}`} onClose={onClose} width={620}>
      <div className="row" style={{ alignItems: "flex-end" }}>
        <label className="grow">
          <span>Database</span>
          <input list="export-dbs" value={db} onChange={(e) => setDb(e.target.value)} />
          <datalist id="export-dbs">
            {dbs.data?.map((d) => (
              <option key={d.name} value={d.name} />
            ))}
          </datalist>
        </label>
        <label>
          <span>Format</span>
          <select value={format} onChange={(e) => setFormat(e.target.value as Format)}>
            {formats.map((f) => (
              <option key={f.value} value={f.value}>
                {f.label}
              </option>
            ))}
          </select>
        </label>
        <label style={{ width: 120 }}>
          <span>Row limit</span>
          <input
            placeholder="all"
            value={limit}
            inputMode="numeric"
            onChange={(e) => setLimit(e.target.value.replace(/[^\d]/g, ""))}
          />
        </label>
      </div>

      {activeNote && <p className="muted hint">{activeNote}</p>}

      {format === "sql" && (
        <label className="inline">
          <input
            type="checkbox"
            checked={includeSchema}
            onChange={(e) => setIncludeSchema(e.target.checked)}
          />{" "}
          Include CREATE TABLE before the data
        </label>
      )}

      <h4 className="section-title">Tables</h4>
      {db ? (
        <TablePicker
          objects={objects.data}
          loading={objects.isLoading}
          selected={tables}
          onChange={setTables}
          stats={stats}
          statsLoading={statsQuery.isLoading}
        />
      ) : (
        <div className="muted hint">Pick a database first.</div>
      )}

      {tables.length > 0 && (picked.rows !== undefined || picked.bytes !== undefined) && (
        <p className="muted hint">
          Selected: {fmtRows(picked.rows, picked.approx)} {picked.rows === 1 ? "row" : "rows"} ·{" "}
          {fmtBytes(picked.bytes)}
          {picked.approx && " (catalog estimate)"}
          {picked.partial && " · some tables did not report a size"}
        </p>
      )}

      <h4 className="section-title">Save as</h4>
      <div className="row save-as-row">
        <label className="grow">
          <span>File name</span>
          <input
            value={fileName}
            placeholder={defaultBase}
            spellCheck={false}
            onChange={(e) => setFileName(e.target.value)}
          />
        </label>
        <span className="save-ext" title={outName}>
          .{ext}
        </span>
      </div>
      <p className="muted hint">
        {canPick
          ? "Export asks where to save and writes straight to that folder — nothing is held in browser memory."
          : "This browser cannot ask for a folder, so the file goes to your download folder."}
      </p>

      {heavy && (
        <p className="warn-hint">
          {picked.bytes !== undefined
            ? `The server builds the whole ${fmtBytes(picked.bytes)} bundle in memory before sending it.`
            : `The server builds all ${tables.length} tables in memory before sending them.`}{" "}
          On a database this size set a row limit, or use Backups, which streams straight to disk.
        </p>
      )}

      <div className="row" style={{ marginTop: 12 }}>
        <p className="muted hint grow">
          Rows are read through the normal connection, so indexes, triggers and foreign keys are not
          included. For a dump you can restore, use Backups.
        </p>
        <button type="button" className="ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="primary" disabled={!canRun} onClick={() => void startExport()}>
          {run.isPending ? "Exporting…" : canPick ? "↓ Export…" : "↓ Export"}
        </button>
      </div>
    </Modal>
  );
}
