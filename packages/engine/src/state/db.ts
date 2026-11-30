import postgres from "postgres";
import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import * as schema from "./schema.js";

export type EngineDb = PostgresJsDatabase<typeof schema>;

/**
 * Create a Drizzle ORM instance backed by a PostgreSQL database.
 * Returns both the db instance and the raw client for cleanup.
 */
export function createDb(connectionString: string): {
  db: EngineDb;
  client: postgres.Sql;
} {
  const client = postgres(connectionString);
  const db = drizzle(client, { schema });
  return { db, client };
}

/**
 * Close the database connection.
 */
export async function closeDb(client: postgres.Sql): Promise<void> {
  await client.end();
}
