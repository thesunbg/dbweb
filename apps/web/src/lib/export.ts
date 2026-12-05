function csvEscape(v: unknown): string {
  if (v === null || v === undefined) return "";
  // Normalize every flavour of in-field line break to CRLF. Excel for Mac
  // respects quote-state for embedded CRLF but treats a lone LF as a hard
  // row terminator even inside `"…"`, which silently truncates a CSV with
  // multi-line text fields (Vietnamese poems, JSON blobs, etc.).
  const s = (typeof v === "object" ? JSON.stringify(v) : String(v)).replace(
    /\r\n|\r|\n/g,
    "\r\n",
  );
  // RFC4180: wrap in quotes if needed, double internal quotes.
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function rowsToCsv(fields: string[], rows: unknown[][]): string {
  const lines = [fields.map(csvEscape).join(",")];
  for (const r of rows) lines.push(r.map(csvEscape).join(","));
  // CRLF record terminator (RFC4180). Excel for Mac in particular needs
  // this to distinguish row boundaries from `\n` embedded inside a quoted
  // field — LF-only files often get silently truncated mid-import.
  return lines.join("\r\n");
}

export function rowsToJson(fields: string[], rows: unknown[][]): string {
  const out = rows.map((r) => Object.fromEntries(fields.map((f, i) => [f, r[i]])));
  return JSON.stringify(out, null, 2);
}

export function downloadText(name: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  URL.revokeObjectURL(url);
}

/** Same as downloadText but for binary payloads (zip / xlsx bundles). */
export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  // Revoking synchronously can race Safari's download start — give it a tick.
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

// ---------------------------------------------------------------------------
// Saving a bundle where the user wants it
// ---------------------------------------------------------------------------

/** Handle to a file the user picked. Minimal shape — see `pickSaveTarget`. */
export interface SaveTarget {
  readonly name: string;
  createWritable(): Promise<WritableStream<unknown>>;
}

type SavePicker = (opts?: {
  suggestedName?: string;
  types?: { description?: string; accept: Record<string, string[]> }[];
}) => Promise<SaveTarget>;

/**
 * `showSaveFilePicker` is not in TypeScript's lib.dom yet (checked against
 * 5.9). Declaring the slice we use beats pulling in a types package for one
 * call, and the `typeof === "function"` guard is what actually decides.
 */
function savePicker(): SavePicker | null {
  const fn = (window as unknown as { showSaveFilePicker?: SavePicker }).showSaveFilePicker;
  return typeof fn === "function" ? fn : null;
}

/** True where the OS save sheet (folder + name) is available — Chrome, Edge. */
export function canPickSaveLocation(): boolean {
  return savePicker() !== null;
}

/** Strip anything that would break a filename, same rule as the server's `safeFile`. */
export function safeFileName(name: string): string {
  return name.replace(/[^\w.-]+/g, "_").replace(/^\.+/, "_") || "export";
}

/**
 * Extension the bundle route will produce.
 *
 * Deliberately duplicated from `routes/export.ts`: the save sheet has to open
 * inside the click handler (Chrome grants it only transient user activation,
 * which a multi-GB fetch far outlives), so we cannot wait for the response's
 * Content-Disposition to tell us. Getting it wrong only mislabels the
 * suggested name — the bytes are whatever the server sends either way.
 */
export function bundleExtension(format: "csv" | "json" | "xlsx" | "sql", tableCount: number): string {
  if (format === "sql") return "sql";
  if (format === "xlsx") return "xlsx";
  // One table needs no archive wrapper; two or more come back zipped.
  return tableCount === 1 ? format : "zip";
}

const MIME_BY_EXT: Record<string, string> = {
  csv: "text/csv",
  json: "application/json",
  sql: "application/sql",
  zip: "application/zip",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
};

/** `my-conn-portal_db-2026-12-05T09-41-02` — the shape the server falls back to. */
export function suggestedExportName(connection: string, database: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  return `${safeFileName(connection)}-${safeFileName(database)}-${stamp}`;
}

/**
 * Opens the OS save sheet so the user chooses the folder *and* the name.
 *
 * MUST be awaited as the first thing in the click handler — user activation
 * is spent by the time a fetch resolves. Returns null when the user dismissed
 * the dialog, which is a cancel and not an error.
 */
export async function pickSaveTarget(filename: string): Promise<SaveTarget | null> {
  const show = savePicker();
  if (!show) return null;
  const ext = filename.slice(filename.lastIndexOf(".") + 1).toLowerCase();
  const mime = MIME_BY_EXT[ext];
  try {
    return await show({
      suggestedName: filename,
      types: mime ? [{ description: `${ext.toUpperCase()} file`, accept: { [mime]: [`.${ext}`] } }] : undefined,
    });
  } catch (err) {
    if ((err as Error).name === "AbortError") return null;
    throw err;
  }
}

/**
 * Pipes the response body into the chosen file. Nothing is buffered in JS —
 * that is the whole point of going through the picker: the same bundle held
 * as a Blob is its full size in browser memory. `pipeTo` closes the stream.
 */
export async function streamToTarget(target: SaveTarget, res: Response): Promise<void> {
  const writable = await target.createWritable();
  if (res.body) {
    await res.body.pipeTo(writable as WritableStream<Uint8Array>);
    return;
  }
  // No streaming body (very old engine): fall back to one write.
  const writer = writable.getWriter();
  await writer.write(await res.blob());
  await writer.close();
}
