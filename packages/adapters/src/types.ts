import type { ConnectionConfig, DbKind } from "@dbweb/shared-types";

export interface SchemaObject {
  name: string;
  /** Optional parent (e.g. schema for tables, db for collections). */
  parent?: string;
  kind: "database" | "schema" | "table" | "view" | "collection" | "key";
  meta?: Record<string, unknown>;
}

/**
 * Per-object size, for the export/backup pickers. Every engine answers this
 * from its catalog, never with a COUNT(*) scan — picking 90 collections must
 * not cost 90 full table reads. `exact: false` means the number is a planner
 * estimate (Postgres reltuples, MySQL table_rows) and the UI says "~".
 */
export interface ObjectStat {
  /** Matches `SchemaObject.name` exactly, schema qualification included. */
  name: string;
  rows?: number;
  bytes?: number;
  exact?: boolean;
}

export interface ColumnInfo {
  name: string;
  dataType: string;
  nullable: boolean;
  primaryKey: boolean;
  default?: string | null;
}

export interface QueryResult {
  /** Field names in the order returned. Empty for write-only statements. */
  fields: string[];
  rows: unknown[][];
  rowCount: number;
  /** Server-reported affected rows for DML, where applicable. */
  affectedRows?: number;
  /** Total wall-clock time in ms, measured by the adapter. */
  elapsedMs: number;
  /** Truncation flag when the adapter caps result size. */
  truncated?: boolean;
}

export interface ExecuteOptions {
  /** Caller-controlled cap to prevent runaway results. */
  maxRows?: number;
  /** Optional abort signal for cancellation. */
  signal?: AbortSignal;
  /** Transactional context if the driver supports it. */
  transactionId?: string;
  /** Run against this database/schema instead of the connection default.
   *  Adapters that cannot switch context per call ignore it. */
  database?: string;
}

export interface Relation {
  name: string;
  fromTable: string;
  fromColumn: string;
  toTable: string;
  toColumn: string;
}

export interface DbStats {
  sizeBytes?: number;
  tableCount?: number;
  rowEstimates?: Record<string, number>;
  /** Adapter-specific extras (uptime, version, ...). */
  extras?: Record<string, unknown>;
}

export interface RowChange {
  database: string;
  table: string;
  /** column → value map identifying the row. Must match a unique row. */
  primaryKey: Record<string, unknown>;
  /** column → new value map of fields to update. */
  changes: Record<string, unknown>;
}

/**
 * The single contract every database integration implements.
 * Keep this minimal — adapter-specific operations belong in subtypes
 * (SqlAdapter, MongoAdapter, RedisAdapter) layered on top.
 */
export interface DbAdapter {
  readonly kind: DbKind;
  connect(): Promise<void>;
  ping(): Promise<{ latencyMs: number; serverVersion?: string }>;
  listDatabases(): Promise<SchemaObject[]>;
  listObjects(database: string): Promise<SchemaObject[]>;
  describeObject(database: string, name: string): Promise<ColumnInfo[]>;
  execute(statement: string, opts?: ExecuteOptions): Promise<QueryResult>;
  getStats(database?: string): Promise<DbStats>;
  /** Optional — adapters that don't support parameterized writes throw. */
  updateRow?(change: RowChange): Promise<{ affectedRows: number }>;
  /** Bulk insert used by the CSV/Excel importer. */
  insertRows?(database: string, table: string, columns: string[], rows: unknown[][]): Promise<{ inserted: number }>;
  /** Optional — catalog-based row/byte estimates per object. */
  listObjectStats?(database: string): Promise<ObjectStat[]>;
  /** Foreign keys for the ER diagram. */
  listRelations?(database: string): Promise<Relation[]>;
  /** Explicit transactions: statements passing `transactionId` run on the
   *  pinned session until commit/rollback. */
  beginTransaction?(txId: string, database?: string): Promise<void>;
  commitTransaction?(txId: string): Promise<void>;
  rollbackTransaction?(txId: string): Promise<void>;
  close(): Promise<void>;
}

export type AdapterFactory = (config: ConnectionConfig) => DbAdapter;
