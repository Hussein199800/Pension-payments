import { readdirSync, readFileSync } from "node:fs";
import pg from "pg";

// يعمل بحساب المالك (MIGRATE_DATABASE_URL)، بينما يعمل الخادم بحساب sba_app
const url = process.env.MIGRATE_DATABASE_URL;
if (!url) throw new Error("MIGRATE_DATABASE_URL مطلوب");
const c = new pg.Client(url);
await c.connect();
await c.query("SELECT pg_advisory_lock(7411)");
await c.query("CREATE TABLE IF NOT EXISTS schema_migrations(name text PRIMARY KEY, at timestamptz DEFAULT now())");
const dir = new URL("../migrations/", import.meta.url);
for (const f of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
  if ((await c.query("SELECT 1 FROM schema_migrations WHERE name=$1", [f])).rowCount) continue;
  await c.query("BEGIN");
  try {
    await c.query(readFileSync(new URL(f, dir), "utf8"));
    await c.query("INSERT INTO schema_migrations(name) VALUES ($1)", [f]);
    await c.query("COMMIT");
    console.log("migrated", f);
  } catch (e) { await c.query("ROLLBACK"); throw e; }
}
await c.end();
