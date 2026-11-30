import postgres from "postgres";
import { drizzle } from "drizzle-orm/postgres-js";
import * as schema from "../state/schema.js";
import type { EngineDb } from "../state/db.js";
import { getTestDbUrl } from "./test-db-url.js";

const TEST_URL = getTestDbUrl();

// Single shared connection pool for all tests
let sharedClient: postgres.Sql | null = null;
let sharedDb: EngineDb | null = null;

export function getTestDb(): { db: EngineDb; client: postgres.Sql } {
  if (!sharedClient || !sharedDb) {
    sharedClient = postgres(TEST_URL);
    sharedDb = drizzle(sharedClient, { schema });
  }
  return { db: sharedDb, client: sharedClient };
}

export async function cleanAllTables(db: EngineDb): Promise<void> {
  // Delete in reverse FK order
  const tables = [
    schema.skillScores,
    schema.agentScores,
    schema.toolScores,
    schema.patterns,
    schema.events,
    schema.agents,
    schema.sessions,
    schema.projects,
  ];

  for (const table of tables) {
    await db.delete(table);
  }
}

export async function closeTestDb(client: postgres.Sql): Promise<void> {
  await client.end();
  sharedClient = null;
  sharedDb = null;
}
