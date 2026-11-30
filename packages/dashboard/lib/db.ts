import { createDb, type EngineDb } from "@arth/engine";

export type { EngineDb };

// Persist the DB connection across Next.js HMR in dev mode.
// Without this, every hot reload creates a new postgres connection pool
// without closing the old one, eventually exhausting max_connections.
const globalForDb = globalThis as unknown as {
  __arth_db?: { db: EngineDb; client: ReturnType<typeof createDb>["client"] };
};

function getConnectionString(): string {
  return process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";
}

/**
 * Get a singleton Drizzle DB instance.
 * Reuses the connection across Next.js server requests and HMR cycles.
 */
export function getDb(): EngineDb {
  if (globalForDb.__arth_db) {
    return globalForDb.__arth_db.db;
  }

  const { db, client } = createDb(getConnectionString());
  globalForDb.__arth_db = { db, client };
  return db;
}
