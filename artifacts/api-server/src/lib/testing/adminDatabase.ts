import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// A real Postgres running the real admin migrations, in place of the shop's
// pool. In memory by default; set TEST_DATABASE_URL to an empty local database
// to run the same tests with truly parallel connections.

type Rows = Promise<{ rows: any[] }>;
type Database = { query(sql: string, values?: unknown[]): Rows; exec(sql: string): Promise<unknown>; close(): Promise<void> };

const migrations = ["20270101200000_admin_passkeys", "20270101230000_admin_emailed_links"].map((name) =>
  fileURLToPath(new URL(`../../../../../lib/db/migrations/${name}.sql`, import.meta.url)));
const TABLES = ["passkeys", "sessions", "setup_links", "challenges", "log", "lockouts"].map((name) => `public.admin_${name}`);

async function connect(): Promise<Database> {
  const url = process.env.TEST_DATABASE_URL;
  if (!url) {
    const { PGlite } = await import("@electric-sql/pglite");
    const db = new PGlite();
    return { query: (sql, values) => db.query(sql, values), exec: (sql) => db.exec(sql), close: () => db.close() };
  }
  if (!["localhost", "127.0.0.1"].includes(new URL(url).hostname)) throw new Error("TEST_DATABASE_URL must be local.");
  const { pool } = await import("@workspace/db");
  const Pool = pool.constructor as new (options: object) => typeof pool;
  const db = new Pool({ connectionString: url, max: 20 });
  await db.query("drop schema public cascade; create schema public; grant usage on schema public to public");
  return { query: (sql, values) => db.query(sql, values), exec: (sql) => db.query(sql), close: () => db.end() };
}

export async function adminDatabase() {
  process.env.DATABASE_URL ??= "postgres://unused.invalid/unused";
  const db = await connect();
  for (const role of ["anon", "authenticated", "service_role"]) {
    await db.exec(`do $$ begin create role ${role}; exception when duplicate_object then null; end $$`);
  }
  // Supabase hands these roles everything by default, so the migrations have to take it back.
  await db.exec("alter default privileges in schema public grant all on tables to anon, authenticated, service_role");
  await db.exec("alter default privileges in schema public grant all on functions to anon, authenticated, service_role");
  for (const migration of migrations) await db.exec(readFileSync(migration, "utf8"));
  const columns = (await db.query(
    "select table_name, column_name from information_schema.columns where table_schema = 'public' and data_type like 'timestamp%'",
  )).rows as { table_name: string; column_name: string }[];

  let hook: ((sql: string) => Promise<void> | void) | null = null;
  const { pool } = await import("@workspace/db");
  Object.assign(pool, {
    query: async (sql: unknown, values: unknown[]) => {
      // The shop's own queries arrive as objects, and its tables aren't here.
      if (typeof sql !== "string") throw new Error("This test database only has the admin tables.");
      await hook?.(sql);
      return db.query(sql, values);
    },
  });

  return {
    ...db,
    /** Runs before each query the API makes, to fail it or to act at the worst moment. */
    beforeQuery: (next: typeof hook) => { hook = next; },
    table: async (name: string) => (await db.query(`select * from public.admin_${name}`)).rows,
    /** Makes time pass, by moving everything already saved into the past. */
    passMinutes: async (minutes: number) => {
      for (const { table_name, column_name } of columns) {
        await db.query(`update public.${table_name} set ${column_name} = ${column_name} - make_interval(mins => $1)`, [minutes]);
      }
    },
    clear: async () => {
      hook = null;
      await db.exec(`truncate ${TABLES.join(", ")}`);
    },
  };
}
