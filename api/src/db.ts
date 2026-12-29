import pg from "pg";
import { config } from "./config.ts";

pg.types.setTypeParser(1082, (v) => v);          // date كنص دون انزياح المنطقة الزمنية
pg.types.setTypeParser(20, (v) => Number(v));    // المعرّفات
pg.types.setTypeParser(1016 as any, (v: string) => v.slice(1, -1).split(",").filter(Boolean).map(Number)); // bigint[]
export const pool = new pg.Pool({ connectionString: config.databaseUrl, max: 20 });

export type Role = "admin" | "central" | "branch" | "lawyer";
export type Ctx = { userId: number | null; role: Role | "system"; branchId: number | null; lawyerId: number | null; ip: string };
export type Q = <T = any>(sql: string, args?: unknown[]) => Promise<T[]>;

/** كل استعلام يمر بمعاملة تحمل هوية المستخدم، وعليها تعتمد سياسات العزل وسجل التدقيق. */
export async function tx<T>(ctx: Ctx, fn: (q: Q) => Promise<T>): Promise<T> {
  const c = await pool.connect();
  try {
    await c.query("BEGIN");
    await c.query("SELECT set_config('app.user_id',$1,true), set_config('app.role',$2,true), set_config('app.branch_id',$3,true), set_config('app.lawyer_id',$4,true), set_config('app.ip',$5,true)",
      [String(ctx.userId ?? ""), ctx.role, String(ctx.branchId ?? ""), String(ctx.lawyerId ?? ""), ctx.ip]);
    const r = await fn(async (sql, args) => (await c.query(sql, args as any[])).rows);
    await c.query("COMMIT");
    return r;
  } catch (e) { await c.query("ROLLBACK").catch(() => {}); throw e; } finally { c.release(); }
}
export class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }
export const bad = (m: string): never => { throw new HttpError(400, m); };
export const notFound = (): never => { throw new HttpError(404, "السجل غير موجود أو لا تملك صلاحية الاطلاع عليه"); };
