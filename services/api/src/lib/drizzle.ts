/**
 * Drizzle client — typed query layer over the SAME pg pool the rest of the
 * API uses (lib/db.ts). No second connection pool, no behavior change for
 * existing raw query() call sites; onboarded modules just get compile-time
 * schema checking.
 *
 * Onboarded tables live in src/db/schema.ts (introspected baseline from the
 * live DB). See drizzle.config.ts for the adoption/migration flow.
 */
import { drizzle } from "drizzle-orm/node-postgres";
import pool from "./db.js";
import * as schema from "../db/schema.js";

export const db = drizzle(pool, { schema });
export { schema };
