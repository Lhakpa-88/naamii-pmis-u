// Shared helpers for the database scripts (Node 20+, pg).
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { randomBytes, scryptSync } from "node:crypto";
import pg from "pg";

const here = dirname(fileURLToPath(import.meta.url));
export const DB_DIR = resolve(here, "..");
export const REPO_ROOT = resolve(DB_DIR, "..");

// Load .env from the repo root if present (never commit real values).
export function loadEnv() {
  const envPath = resolve(REPO_ROOT, ".env");
  if (!existsSync(envPath)) return;
  for (const raw of readFileSync(envPath, "utf8").split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export const DEFAULT_PORT = process.env.PMIS_PGPORT || "5433";
export const DEFAULT_DB = "naamii_pmis";

/**
 * Admin connection string. With no argument it is exactly DATABASE_ADMIN_URL —
 * including the database it names — so pointing that variable at another
 * database really does target that database. Pass a name only to reach a
 * different database on the same server (e.g. "postgres" for maintenance).
 */
export function adminUrl(database) {
  const base = process.env.DATABASE_ADMIN_URL || `postgres://postgres@127.0.0.1:${DEFAULT_PORT}/${DEFAULT_DB}`;
  const u = new URL(base);
  if (database) u.pathname = `/${database}`;
  return u.toString();
}

/** Name of the database the admin connection targets. */
export function targetDatabase() {
  return decodeURIComponent(new URL(adminUrl()).pathname.slice(1)) || DEFAULT_DB;
}

/**
 * Has anyone entered data through the application in this database?
 * (The seed and migrations write no audit rows with a user; people do.)
 * False when the database or its tables do not exist yet.
 */
export async function hasEnteredData() {
  const target = targetDatabase();
  const exists = await withClient(adminUrl("postgres"), async (c) =>
    (await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [target])).rowCount > 0);
  if (!exists) return false;
  return withClient(adminUrl(), async (c) => {
    const table = await c.query("SELECT to_regclass('public.audit_log') AS t");
    if (!table.rows[0].t) return false;
    return (await c.query("SELECT 1 FROM audit_log WHERE actor_user_id IS NOT NULL LIMIT 1")).rowCount > 0;
  });
}

export function appUrl() {
  return process.env.DATABASE_URL || `postgres://pmis_app@127.0.0.1:${DEFAULT_PORT}/${DEFAULT_DB}`;
}

export async function withClient(connectionString, fn) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    return await fn(client);
  } finally {
    await client.end();
  }
}

export async function ensureDatabase() {
  const target = targetDatabase();
  // A hosted database (Neon, Azure) already exists and may not expose the "postgres" maintenance database.
  try {
    await withClient(adminUrl(), (c) => c.query("SELECT 1"));
    return;
  } catch (err) {
    if (err.code !== "3D000") throw err; // 3D000 = the database does not exist yet
  }
  await withClient(adminUrl("postgres"), async (c) => {
    const { rowCount } = await c.query("SELECT 1 FROM pg_database WHERE datname = $1", [target]);
    if (!rowCount) {
      await c.query(`CREATE DATABASE ${quoteIdent(target)} ENCODING 'UTF8' TEMPLATE template0`);
      console.log(`Created database ${target}`);
    }
  });
}

export async function dropDatabase() {
  const target = targetDatabase();
  await withClient(adminUrl("postgres"), async (c) => {
    await c.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [target]
    );
    await c.query(`DROP DATABASE IF EXISTS ${quoteIdent(target)}`);
    console.log(`Dropped database ${target}`);
  });
}

export function listMigrations() {
  const dir = resolve(DB_DIR, "migrations");
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => ({ name: f, sql: readFileSync(resolve(dir, f), "utf8") }));
}

export async function migrate() {
  await ensureDatabase();
  await withClient(adminUrl(), async (c) => {
    await c.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
      name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())`);
    const applied = new Set((await c.query("SELECT name FROM schema_migrations")).rows.map((r) => r.name));
    for (const m of listMigrations()) {
      if (applied.has(m.name)) continue;
      process.stdout.write(`Applying ${m.name} ... `);
      await c.query("BEGIN");
      try {
        await c.query(m.sql);
        await c.query("INSERT INTO schema_migrations(name) VALUES ($1)", [m.name]);
        await c.query("COMMIT");
        console.log("ok");
      } catch (err) {
        await c.query("ROLLBACK");
        console.log("FAILED");
        throw err;
      }
    }
    // Optional passwords for the service roles (used on Azure; local dev uses trust auth).
    if (process.env.PMIS_APP_PASSWORD) {
      await c.query(`ALTER ROLE pmis_app WITH PASSWORD '${process.env.PMIS_APP_PASSWORD.replace(/'/g, "''")}'`);
    }
    if (process.env.PMIS_ETL_PASSWORD) {
      await c.query(`ALTER ROLE pmis_etl WITH PASSWORD '${process.env.PMIS_ETL_PASSWORD.replace(/'/g, "''")}'`);
    }
  });
}

export async function seed() {
  // The demo seed TRUNCATEs every table first.
  if (process.env.PMIS_CONFIRM_RESET !== targetDatabase() && (await hasEnteredData())) {
    throw new Error(`Refusing to seed "${targetDatabase()}": people have entered data into it and the demo seed replaces everything. Set PMIS_CONFIRM_RESET=${targetDatabase()} to confirm.`);
  }
  const sql = readFileSync(resolve(DB_DIR, "seed", "demo.sql"), "utf8");
  await withClient(adminUrl(), async (c) => {
    await c.query("BEGIN");
    try {
      await c.query(sql);
      await c.query("COMMIT");
      console.log("Demo data seeded (clearly labelled DEMO — not real NAAMII figures).");
    } catch (err) {
      await c.query("ROLLBACK");
      throw err;
    }
  });
}

function quoteIdent(s) {
  return '"' + String(s).replace(/"/g, '""') + '"';
}

/** scrypt password hash in the format the web application verifies (app/src/lib/auth/passwords.ts). */
export function hashPassword(password) {
  const N = 16384, r = 8, p = 1;
  const salt = randomBytes(16);
  const key = scryptSync(String(password).normalize("NFKC"), salt, 32, { N, r, p });
  return ["scrypt", N, r, p, salt.toString("base64"), key.toString("base64")].join("$");
}
