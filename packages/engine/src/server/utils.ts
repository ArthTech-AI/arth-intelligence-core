/**
 * Shared utilities for the engine server modules.
 * Holds the BigInt serializer and the DB singleton so every route module
 * references one pool rather than opening its own connection.
 */

import { createDb } from "../state/db.js";
import type { EngineDb } from "../state/db.js";

const DB_URL = process.env.DATABASE_URL ?? "postgres://arth:arth@localhost:5433/arth_engine";

// ─── BigInt serialization ─────────────────────────────────────────────────────
// JSON.stringify cannot handle BigInt. Convert BigInt fields to strings.

export function serializeBigInt<T>(value: T): T {
  return JSON.parse(JSON.stringify(value, (_key, val) =>
    typeof val === "bigint" ? val.toString() : val,
  )) as T;
}

// ─── DB singleton ─────────────────────────────────────────────────────────────

let _db: EngineDb | null = null;

export function getDb(): EngineDb {
  if (!_db) {
    const { db } = createDb(DB_URL);
    _db = db;
  }
  return _db;
}
