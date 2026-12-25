import pg from "pg";
import { config } from "./config/env.js";
import { childLogger } from "./observability/pino-logger.js";

const log = childLogger({ component: "db" });

const pool = new pg.Pool({
  connectionString: config.DATABASE_URL,
});

pool.on("error", (err: Error) => {
  log.error({ err }, "PostgreSQL pool error");
});

export async function query<T extends pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return pool.query<T>(text, params);
}

export async function testConnection(): Promise<void> {
  await pool.query("SELECT 1");
}

export default pool;
