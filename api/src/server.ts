import { build } from "./app.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { closeBrowser } from "./reports.ts";
const app = await build();
await app.listen({ port: config.port, host: process.env.HOST ?? "127.0.0.1" });
for (const s of ["SIGINT", "SIGTERM"] as const) process.on(s, async () => { await app.close(); await closeBrowser(); await pool.end(); process.exit(0); });
