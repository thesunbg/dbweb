import { useMemo, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ConnectionConfig } from "@dbweb/shared-types";
import { api } from "../api.js";
import { Modal, confirmDialog, toast } from "../lib/ui.js";
import { fmtBytes, fmtRows } from "../lib/format.js";
import { sumStats, TablePicker } from "./TablePicker.js";

interface Props {
  connection: ConnectionConfig;
  database?: string;
  onClose: () => void;
}

/** pg_dump / mysqldump / mongodump wrappers with a job log. */
export function BackupsModal({ connection, database, onClose }: Props) {
  const qc = useQueryClient();
  const [db, setDb] = useState(database ?? connection.database ?? "");
  const [openLog, setOpenLog] = useState<string | null>(null);
  // Empty = dump the whole database, which is what the CLI tools do by default.
  const [tables, setTables] = useState<string[]>([]);
  const [pickTables, setPickTables] = useState(false);
  const tools = useQuery({ queryKey: ["backup-tools", connection.id], queryFn: () => api.backupTools(connection.id) });
  const dbs = useQuery({ queryKey: ["dbs", connection.id], queryFn: () => api.listDatabases(connection.id) });
  const objects = useQuery({
    queryKey: ["objects", connection.id, db],
    queryFn: () => api.listObjects(connection.id, db),
    enabled: pickTables && db.length > 0,
  });
  const statsQuery = useQuery({
    queryKey: ["object-stats", connection.id, db],
    queryFn: () => api.listObjectStats(connection.id, db),
    enabled: pickTables && db.length > 0,
    staleTime: 60_000,
  });
  const stats = useMemo(
    () => new Map((statsQuery.data ?? []).map((st) => [st.name, st])),
    [statsQuery.data],
  );
  const picked = useMemo(() => sumStats(tables, stats), [tables, stats]);

  const list = useQuery({
    queryKey: ["backups", connection.id],
    queryFn: () => api.listBackups(connection.id),
    refetchInterval: (q) => (q.state.data?.jobs.some((j) => j.status === "running") ? 1500 : 10_000),
  });

  const backup = useMutation({
    mutationFn: () => api.startBackup(connection.id, db, pickTables ? tables : undefined),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["backups", connection.id] });
      toast.info(pickTables && tables.length > 0 ? `Backup of ${tables.length} table(s) in ${db} started` : `Backup of ${db} started`);
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const restore = useMutation({
    mutationFn: (file: string) => api.startRestore(connection.id, db, file),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["backups", connection.id] });
      toast.info(`Restore into ${db} started`);
    },
    onError: (e) => toast.error((e as Error).message),
  });
  const remove = useMutation({
    mutationFn: (file: string) => api.deleteBackup(file),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["backups", connection.id] }),
    onError: (e) => toast.error((e as Error).message),
  });
  const reveal = useMutation({
    mutationFn: (file: string) => api.revealBackup(file),
    onError: (e) => toast.error((e as Error).message),
  });

  const t = tools.data;
  const canBackup = t?.supported && t.backup?.available;
  const canRestore = t?.supported && t.restore?.available && !connection.readOnly;

  return (
    <Modal title={`Backups · ${connection.name}`} onClose={onClose} width={760}>
      {tools.isSuccess && !t?.supported && <div className="banner error-banner">Backup via CLI tools is only wired up for PostgreSQL, MySQL and MongoDB.</div>}
      {t?.supported && (!t.backup?.available || !t.restore?.available) && (
        <div className="banner error-banner">
          Missing on this Mac: {[!t.backup?.available && t.backup?.tool, !t.restore?.available && t.restore?.tool].filter(Boolean).join(", ")}. Install the client tools (e.g. <code>brew install libpq mysql-client mongodb-database-tools</code>) and make sure they are in PATH.
        </div>
      )}
      <div className="row" style={{ alignItems: "flex-end" }}>
        <label className="grow">
          <span>Database</span>
          <input list="backup-dbs" value={db} onChange={(e) => setDb(e.target.value)} />
          <datalist id="backup-dbs">
            {dbs.data?.map((d) => (
              <option key={d.name} value={d.name} />
            ))}
          </datalist>
        </label>
        <button
          type="button"
          className="primary"
          disabled={!canBackup || !db || backup.isPending || (pickTables && tables.length === 0)}
          onClick={() => backup.mutate()}
        >
          ↓ Back up now
        </button>
      </div>

      <label className="inline">
        <input
          type="checkbox"
          checked={pickTables}
          onChange={(e) => {
            setPickTables(e.target.checked);
            if (!e.target.checked) setTables([]);
          }}
        />{" "}
        Only these tables
      </label>
      {pickTables && (
        <>
          <TablePicker
            objects={objects.data}
            loading={objects.isLoading}
            selected={tables}
            onChange={setTables}
            tablesOnly
            emptyHint="Pick at least one table, or untick to dump the whole database."
            stats={stats}
            statsLoading={statsQuery.isLoading}
          />
          <p className="muted hint">
            A partial dump restores only the tables it contains — the file name says how many.
            {tables.length > 0 && picked.bytes !== undefined && (
              <>
                {" "}Selected: {fmtRows(picked.rows, picked.approx)}{" "}
                {picked.rows === 1 ? "row" : "rows"} · {fmtBytes(picked.bytes)}
                {picked.approx && " (catalog estimate)"}.
              </>
            )}
          </p>
        </>
      )}

      <p className="muted hint">Files are written to ~/.dbweb/backups. Restore replaces objects in the chosen database (pg_restore --clean, mongorestore --drop).</p>

      {list.data && list.data.jobs.length > 0 && (
        <section>
          <h4 className="section-title">Jobs</h4>
          <ul className="snippet-list">
            {list.data.jobs.map((j) => (
              <li key={j.id} className="snippet-item">
                <div className="snippet-head">
                  <span className={`status-dot ${j.status === "running" ? "pending" : j.status === "done" ? "ok" : "down"}`} />
                  <strong>{j.kind}</strong>
                  <span className="muted hint">
                    {j.database} · {j.file} · {new Date(j.startedAt).toLocaleTimeString()} · {j.status}
                  </span>
                  <div className="grow" />
                  <button type="button" className="ghost tiny" onClick={() => setOpenLog(openLog === j.id ? null : j.id)}>
                    {openLog === j.id ? "Hide log" : "Log"}
                  </button>
                </div>
                {openLog === j.id && <pre className="snippet-code">{j.log || "(no output yet)"}</pre>}
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h4 className="section-title">Backup files</h4>
        {list.data?.files.length === 0 && <div className="muted hint">No backups for this connection yet.</div>}
        <ul className="snippet-list">
          {list.data?.files.map((f) => (
            <li key={f.file} className="snippet-item">
              <div className="snippet-head">
                <strong>{f.file}</strong>
                <span className="muted hint">
                  {fmtBytes(f.sizeBytes)} · {new Date(f.createdAt).toLocaleString()}
                  {f.tables && f.tables.length > 0 ? ` · ${f.tables.length} table(s)` : ""}
                </span>
                <div className="grow" />
                <a className="ghost tiny" href={api.downloadBackupUrl(f.file)} download title="Save a copy to your Downloads folder">
                  ↓ Download
                </a>
                <button
                  type="button"
                  className="ghost tiny"
                  title="Show the file in Finder"
                  onClick={() => reveal.mutate(f.file)}
                >
                  ⌕ Finder
                </button>
                <button
                  type="button"
                  className="ghost tiny"
                  disabled={!canRestore || !db || restore.isPending}
                  onClick={async () => {
                    const ok = await confirmDialog({
                      title: `Restore into "${db}"?`,
                      message: `Existing objects in ${db} will be replaced with the contents of ${f.file}. Make sure this is the right connection.`,
                      danger: true,
                      confirmLabel: "Restore",
                    });
                    if (ok) restore.mutate(f.file);
                  }}
                >
                  ↑ Restore into {db || "…"}
                </button>
                <button
                  type="button"
                  className="ghost icon-btn danger"
                  onClick={async () => {
                    if (await confirmDialog({ title: `Delete ${f.file}?`, danger: true, confirmLabel: "Delete" })) remove.mutate(f.file);
                  }}
                >
                  ×
                </button>
              </div>
            </li>
          ))}
        </ul>
      </section>
    </Modal>
  );
}

