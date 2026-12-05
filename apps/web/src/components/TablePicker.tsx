import { useMemo, useState } from "react";
import type { ObjectStatDto, SchemaObjectDto } from "@dbweb/shared-types";
import { fmtBytes, fmtRows } from "../lib/format.js";

interface Props {
  objects: SchemaObjectDto[] | undefined;
  loading?: boolean;
  /** Selected object names. Empty array is a meaningful state — see `emptyHint`. */
  selected: string[];
  onChange: (next: string[]) => void;
  /** Shown under the list when nothing is ticked (e.g. "all tables"). */
  emptyHint?: string;
  /** Hide views — the Backups flow dumps tables only. */
  tablesOnly?: boolean;
  /** Row/byte counts keyed by object name. Arrives after the listing. */
  stats?: Map<string, ObjectStatDto>;
  statsLoading?: boolean;
}

/** Listing order is the default — it is the order the export writes in. */
type SortKey = "listed" | "name" | "rows" | "bytes";
type SortDir = "asc" | "desc";

/**
 * Shared checkbox list of tables/collections. Used by the multi-table export
 * and by Backups' "only these tables" narrowing, so the two stay consistent
 * about what counts as a selectable object.
 *
 * Row counts and sizes are optional and arrive on their own query — the list
 * must be tickable the moment the names land, even on a database where
 * gathering stats takes a few seconds.
 */
export function TablePicker({
  objects,
  loading,
  selected,
  onChange,
  emptyHint,
  tablesOnly,
  stats,
  statsLoading,
}: Props) {
  const [filter, setFilter] = useState("");

  const items = useMemo(
    () =>
      (objects ?? []).filter((o) =>
        tablesOnly ? o.kind === "table" : o.kind === "table" || o.kind === "view" || o.kind === "collection",
      ),
    [objects, tablesOnly],
  );

  const [sort, setSort] = useState<{ key: SortKey; dir: SortDir }>({ key: "listed", dir: "asc" });

  /**
   * Clicking the active column flips direction; clicking another switches to
   * it with the direction that column is usually wanted in — names ascending,
   * numbers descending (nobody opens a size column to find the smallest
   * table). Clicking the active column a third time returns to listing order,
   * which is the order the export actually writes the tables in.
   */
  const sortBy = (key: Exclude<SortKey, "listed">) =>
    setSort((cur) => {
      if (cur.key !== key) return { key, dir: key === "name" ? "asc" : "desc" };
      const first = key === "name" ? "asc" : "desc";
      return cur.dir === first ? { key, dir: first === "asc" ? "desc" : "asc" } : { key: "listed", dir: "asc" };
    });

  const ordered = useMemo(() => {
    if (sort.key === "listed") return items;
    const sign = sort.dir === "asc" ? 1 : -1;
    if (sort.key === "name") return [...items].sort((a, b) => sign * a.name.localeCompare(b.name));
    // Unknown figures sink to the bottom in *either* direction rather than
    // pretending to be zero — a table whose size we failed to read is not
    // the smallest table. Ties fall back to the name so the order is stable.
    const field = sort.key;
    const num = (name: string) => stats?.get(name)?.[field];
    return [...items].sort((a, b) => {
      const av = num(a.name);
      const bv = num(b.name);
      if (av === undefined && bv === undefined) return a.name.localeCompare(b.name);
      if (av === undefined) return 1;
      if (bv === undefined) return -1;
      return av === bv ? a.name.localeCompare(b.name) : sign * (av - bv);
    });
  }, [items, sort, stats]);

  const arrow = (key: SortKey) => (sort.key !== key ? "" : sort.dir === "asc" ? " ▲" : " ▼");

  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? ordered.filter((o) => o.name.toLowerCase().includes(q)) : ordered;
  }, [ordered, filter]);

  const sel = useMemo(() => new Set(selected), [selected]);
  const shownNames = shown.map((o) => o.name);
  const allShownPicked = shownNames.length > 0 && shownNames.every((n) => sel.has(n));

  // Keep the original listing order so the export is predictable, whatever
  // order the rows happen to be displayed in.
  const emit = (next: Set<string>) => onChange(items.filter((o) => next.has(o.name)).map((o) => o.name));

  const toggle = (name: string) => {
    const next = new Set(sel);
    if (next.has(name)) next.delete(name);
    else next.add(name);
    emit(next);
  };

  const toggleShown = () => {
    const next = new Set(sel);
    for (const n of shownNames) {
      if (allShownPicked) next.delete(n);
      else next.add(n);
    }
    emit(next);
  };

  return (
    <div className="table-picker">
      <div className="row-tight table-picker-bar">
        <input
          className="grow"
          placeholder="Filter tables…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        <button type="button" className="ghost tiny" disabled={shownNames.length === 0} onClick={toggleShown}>
          {allShownPicked ? "Clear" : filter.trim() ? "Select matching" : "Select all"}
        </button>
      </div>

      <div className="table-picker-head">
        {/* A real checkbox, hidden: it is the only way to reserve exactly the
            width the browser gives the ones in the rows below, so the Name
            header lines up with the names whatever the platform does. */}
        <input type="checkbox" tabIndex={-1} aria-hidden readOnly />
        <button type="button" className="table-picker-sort grow" onClick={() => sortBy("name")}>
          Name{arrow("name")}
        </button>
        {stats && (
          <span className="table-picker-stat">
            <button
              type="button"
              className="table-picker-sort table-picker-rows"
              onClick={() => sortBy("rows")}
            >
              Rows{arrow("rows")}
            </button>
            <button
              type="button"
              className="table-picker-sort table-picker-bytes"
              onClick={() => sortBy("bytes")}
            >
              Size{arrow("bytes")}
            </button>
          </span>
        )}
      </div>

      <div className="table-picker-list">
        {loading && <div className="muted hint">Loading…</div>}
        {!loading && items.length === 0 && <div className="muted hint">No tables in this database.</div>}
        {!loading && items.length > 0 && shown.length === 0 && (
          <div className="muted hint">Nothing matches “{filter}”.</div>
        )}
        {shown.map((o) => {
          const st = stats?.get(o.name);
          return (
            <label key={o.name} className="table-picker-item" title={o.name}>
              <input type="checkbox" checked={sel.has(o.name)} onChange={() => toggle(o.name)} />
              <span className="table-picker-name">{o.name}</span>
              {o.kind === "view" && <span className="muted hint">view</span>}
              {stats && (
                <span className="table-picker-stat" aria-hidden={!st}>
                  {st ? (
                    <>
                      <span className="table-picker-rows">{fmtRows(st.rows, st.exact === false)}</span>
                      <span className="table-picker-bytes">{fmtBytes(st.bytes)}</span>
                    </>
                  ) : (
                    <span className="table-picker-rows">{statsLoading ? "…" : ""}</span>
                  )}
                </span>
              )}
            </label>
          );
        })}
      </div>

      <div className="muted hint">
        {selected.length > 0
          ? `${selected.length} of ${items.length} selected`
          : (emptyHint ?? `Nothing selected — pick at least one of ${items.length}.`)}
      </div>
    </div>
  );
}

/**
 * Totals across a selection. `approx` is sticky: one estimated table makes
 * the whole total an estimate, and `partial` flags that some picked tables
 * reported nothing at all, so the total is a floor rather than a sum.
 */
export function sumStats(
  selected: string[],
  stats: Map<string, ObjectStatDto> | undefined,
): { rows?: number; bytes?: number; approx: boolean; partial: boolean } {
  if (!stats || selected.length === 0) return { approx: false, partial: false };
  let rows = 0;
  let bytes = 0;
  let sawRows = false;
  let sawBytes = false;
  let approx = false;
  let partial = false;
  for (const name of selected) {
    const st = stats.get(name);
    if (!st) {
      partial = true;
      continue;
    }
    if (st.exact === false) approx = true;
    if (typeof st.rows === "number") {
      rows += st.rows;
      sawRows = true;
    } else partial = true;
    if (typeof st.bytes === "number") {
      bytes += st.bytes;
      sawBytes = true;
    } else partial = true;
  }
  return {
    rows: sawRows ? rows : undefined,
    bytes: sawBytes ? bytes : undefined,
    approx,
    partial,
  };
}
