import vm from "node:vm";

/**
 * Driver-agnostic MongoDB shell evaluator.
 *
 * Both `mongodb@3.7` (legacy, wire v0–9 → MongoDB 2.6 to 4.2) and
 * `mongodb@6` (modern, wire v8+ → MongoDB 4.2+) expose enough common runtime
 * surface that one evaluator can speak to either: `db.collection()`,
 * `db.command()`, `coll.find()/aggregate()/insertOne()/...`, cursor `.sort/
 * .limit/.skip/.project/.toArray`. The few differences that mattered
 * (collection-level `.stats()` removed in v4, `.count()` removed in v4,
 * `.save()` removed in v4) are handled by routing through `db.command()`
 * which works identically in both lines.
 *
 * The caller passes in the driver package — that's the only piece that
 * actually differs between modern and legacy. We use it to access
 * `ObjectId` for the user's expressions.
 */
/**
 * `defaultLimit = null` means "do not auto-`.limit()` an unannotated cursor"
 * — used by the export path, which really does want every document. For
 * interactive editor use, callers pass a small integer (typically 50) to
 * avoid pulling huge collections into the workbench by accident.
 */
export async function runMongoShell(
  db: unknown,
  expression: string,
  defaultLimit: number | null,
  driverPkg: { ObjectId: new (s?: string) => unknown },
): Promise<unknown> {
  const dbProxy = createDbProxy(db, defaultLimit);
  const ctx = vm.createContext({
    db: dbProxy,
    ObjectId: driverPkg.ObjectId,
    ISODate: (s?: string) => (s ? new Date(s) : new Date()),
    Date,
    NumberLong: (v: unknown) => Number(v),
    NumberInt: (v: unknown) => Number(v),
    print: () => undefined,
    printjson: () => undefined,
  });

  // Wrap in an async IIFE so `await` works inside the user's expression.
  const code = `(async () => (${expression.trim().replace(/;\s*$/, "")}))()`;
  let result: unknown;
  try {
    result = vm.runInContext(code, ctx, { timeout: 30_000 });
  } catch (err) {
    throw new Error(`Shell parse: ${(err as Error).message}`);
  }
  result = await result;

  // Belt and braces: a cursor that reaches here unresolved still goes through
  // the proxy's own toArray(), which is where the default limit is applied.
  // In practice `await` above has already resolved it — CursorProxy is a
  // thenable, so the async IIFE adopts it. That is exactly why the limit
  // cannot live here; see wrapCursor.
  if (isCursorProxy(result)) return result.toArray();
  return result;
}

interface CursorProxy {
  __cursor: {
    toArray(): Promise<unknown[]>;
    limit(n: number): unknown;
    sort(s: unknown): unknown;
    skip(n: number): unknown;
    project(p: unknown): unknown;
    count(): Promise<number>;
  };
  __userLimited: boolean;
  sort(s: unknown): CursorProxy;
  limit(n: number): CursorProxy;
  skip(n: number): CursorProxy;
  project(p: unknown): CursorProxy;
  toArray(): Promise<unknown[]>;
  count(): Promise<number>;
  then<T>(onFulfilled?: (v: unknown[]) => T, onRejected?: (e: Error) => T): Promise<T>;
}

function isCursorProxy(v: unknown): v is CursorProxy {
  return !!v && typeof v === "object" && "__cursor" in (v as object);
}

/**
 * Every way of draining the cursor has to go through one place, because
 * CursorProxy is a *thenable*: `(async () => db.x.find())()` adopts it and
 * calls `.then()`, so a `db.x.find()` with no `.toArray()` never comes back
 * to the caller as a cursor at all. Applying the default limit only at the
 * top level therefore never fired, and the workbench pulled whole
 * collections — unnoticeable on a small one, four minutes and a dropped
 * connection on a 4 GB one.
 *
 * `defaultLimit = null` means the caller (the export path) really does want
 * every document. A sentinel like Number.MAX_SAFE_INTEGER is not a
 * substitute: the legacy mongodb@3.7 driver sends the limit as int32 and
 * silently truncates it to a few hundred docs.
 */
function wrapCursor(
  cursor: CursorProxy["__cursor"],
  defaultLimit: number | null,
  userLimited = false,
): CursorProxy {
  const resolve = async (): Promise<unknown[]> => {
    if (userLimited || defaultLimit == null) return cursor.toArray();
    // Aggregation cursors have no .limit() on the modern driver (it is a
    // pipeline stage there), so cap client-side for those rather than throw.
    if (typeof cursor.limit === "function") {
      cursor.limit(defaultLimit);
      return cursor.toArray();
    }
    const docs = await cursor.toArray();
    return docs.length > defaultLimit ? docs.slice(0, defaultLimit) : docs;
  };

  const proxy: CursorProxy = {
    __cursor: cursor,
    __userLimited: userLimited,
    sort: (s) => {
      cursor.sort(s);
      return wrapCursor(cursor, defaultLimit, userLimited);
    },
    limit: (n) => {
      cursor.limit(n);
      return wrapCursor(cursor, defaultLimit, true);
    },
    skip: (n) => {
      cursor.skip(n);
      return wrapCursor(cursor, defaultLimit, userLimited);
    },
    project: (p) => {
      cursor.project(p);
      return wrapCursor(cursor, defaultLimit, userLimited);
    },
    toArray: () => resolve(),
    count: () => cursor.count(),
    then: (onFulfilled, onRejected) =>
      resolve().then(onFulfilled as (v: unknown[]) => unknown, onRejected) as Promise<never>,
  };
  return proxy;
}

/* eslint-disable @typescript-eslint/no-explicit-any */
type Db = any;
type Collection = any;

function wrapCollection(coll: Collection, defaultLimit: number | null) {
  return {
    find: (q?: unknown, p?: unknown) =>
      wrapCursor(
        coll.find(
          (q as Record<string, unknown>) ?? {},
          p ? ({ projection: p } as Record<string, unknown>) : undefined,
        ),
        defaultLimit,
      ),
    findOne: (q?: unknown, p?: unknown) =>
      coll.findOne(
        (q as Record<string, unknown>) ?? {},
        p ? ({ projection: p } as Record<string, unknown>) : undefined,
      ),
    insert: (d: unknown) =>
      Array.isArray(d) ? coll.insertMany(d as object[]) : coll.insertOne(d as object),
    insertOne: (d: unknown) => coll.insertOne(d as object),
    insertMany: (d: unknown) => coll.insertMany(d as object[]),
    update: (q: unknown, u: unknown, opts?: unknown) =>
      coll.updateMany(q as object, u as object, opts as object),
    updateOne: (q: unknown, u: unknown, opts?: unknown) =>
      coll.updateOne(q as object, u as object, opts as object),
    updateMany: (q: unknown, u: unknown, opts?: unknown) =>
      coll.updateMany(q as object, u as object, opts as object),
    replaceOne: (q: unknown, d: unknown, opts?: unknown) =>
      coll.replaceOne(q as object, d as object, opts as object),
    remove: (q: unknown) => coll.deleteMany((q as object) ?? {}),
    deleteOne: (q: unknown) => coll.deleteOne((q as object) ?? {}),
    deleteMany: (q: unknown) => coll.deleteMany((q as object) ?? {}),
    // .count() was deprecated in v3 and removed in v4. Always route to
    // countDocuments so the same shell call works on every server version.
    count: (q?: unknown) => coll.countDocuments((q as object) ?? {}),
    countDocuments: (q?: unknown) => coll.countDocuments((q as object) ?? {}),
    distinct: (field: string, q?: unknown) => coll.distinct(field, (q as object) ?? {}),
    aggregate: (pipeline: unknown, opts?: unknown) =>
      wrapCursor(coll.aggregate(pipeline as object[], (opts as object) ?? {}), defaultLimit),
    createIndex: (spec: unknown, opts?: unknown) =>
      coll.createIndex(spec as Record<string, 1 | -1>, (opts as object) ?? {}),
    dropIndex: (name: unknown) => coll.dropIndex(name as string),
    getIndexes: () => coll.indexes(),
    indexes: () => coll.indexes(),
    drop: () => coll.drop(),
    rename: (n: unknown) => coll.rename(n as string),
    getName: () => coll.collectionName,
    // .stats() exists on the collection in v3 but was removed in v4. Routing
    // through db.command keeps the call portable.
    stats: () => {
      const dbRef = (coll as { s?: { db?: Db }; dbName?: string }).s?.db ?? coll.db;
      const cmdHost: Db = dbRef ?? coll;
      return cmdHost.command({ collStats: coll.collectionName });
    },
  };
}

function createDbProxy(db: Db, defaultLimit: number | null) {
  // Reserved db-level methods. Anything else is treated as a collection name.
  // Stats / serverStatus / hostInfo are routed through db.command() because
  // the corresponding sugar methods were removed in mongodb v4+.
  const reserved: Record<string, unknown> = {
    stats: () => db.command({ dbStats: 1 }),
    getCollectionNames: async () => {
      const list = (await db.listCollections({}, { nameOnly: true }).toArray()) as { name: string }[];
      return list.map((c) => c.name);
    },
    getCollection: (name: string) => wrapCollection(db.collection(name), defaultLimit),
    runCommand: (cmd: unknown) => db.command(cmd as object),
    listCollections: () => db.listCollections().toArray(),
    dropDatabase: () => db.dropDatabase(),
    getName: () => db.databaseName,
    serverStatus: () => db.command({ serverStatus: 1 }),
    hostInfo: () => db.command({ hostInfo: 1 }),
    version: async () => {
      const r = (await db.command({ buildInfo: 1 })) as { version?: string };
      return r.version;
    },
  };

  return new Proxy(reserved, {
    get(target, prop) {
      if (typeof prop === "symbol") return undefined;
      if (prop in target) return target[prop as string];
      return wrapCollection(db.collection(prop), defaultLimit);
    },
  });
}
/* eslint-enable @typescript-eslint/no-explicit-any */
