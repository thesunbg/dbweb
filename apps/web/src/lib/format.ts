/** Small display helpers shared across components. */

/** "PostgreSQL 18.4 on x86_64-pc-linux-musl, compiled by…" → "PostgreSQL 18.4". */
export function shortVersion(v?: string): string {
  if (!v) return "ok";
  const m = /^([A-Za-z]+(?:\s+Server)?\s+[\d.]+)/.exec(v);
  return m ? m[1]! : v.length > 40 ? v.slice(0, 40) + "…" : v;
}

/** Compact column type for badges: "character varying(255)" → "varchar". */
export function shortType(t: string): string {
  return t
    .replace(/character varying/i, "varchar")
    .replace(/timestamp without time zone/i, "timestamp")
    .replace(/timestamp with time zone/i, "timestamptz")
    .replace(/double precision/i, "double")
    .replace(/\(.*\)/, "")
    .toLowerCase();
}

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"];

export function fmtBytes(n?: number | null): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "—";
  let i = 0;
  let v = n;
  while (v >= 1024 && i < BYTE_UNITS.length - 1) {
    v /= 1024;
    i++;
  }
  // One decimal only where it carries information: "1.4 MB" but "812 KB".
  return `${v.toFixed(v >= 100 || i === 0 ? 0 : 1)} ${BYTE_UNITS[i]}`;
}

/**
 * Row counts, abbreviated past 10k. `approx` prefixes a tilde so a Postgres
 * reltuples figure never reads as a promise — the UI must not claim to know
 * a number the catalog only guessed at.
 */
export function fmtRows(n?: number | null, approx = false): string {
  if (n === undefined || n === null || !Number.isFinite(n)) return "—";
  const tilde = approx && n > 0 ? "~" : "";
  if (n >= 1e9) return `${tilde}${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${tilde}${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${tilde}${(n / 1e3).toFixed(0)}k`;
  return `${tilde}${n.toLocaleString()}`;
}
