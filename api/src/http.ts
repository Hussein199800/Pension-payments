import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { z } from "zod";
import { HttpError, tx, type Ctx, type Q, type Role } from "./db.ts";
import type { Permission } from "./permissions.ts";

export type User = { id: number; username: string; full_name: string; role: Role; branch_id: number | null; lawyer_id: number | null; must_change_password: boolean; permissions: Permission[]; csrf: string; sessionHash: string };
declare module "fastify" { interface FastifyRequest { user: User | null } }

export const ctxOf = (r: FastifyRequest): Ctx => ({ userId: r.user!.id, role: r.user!.role, branchId: r.user!.branch_id, lawyerId: r.user!.lawyer_id, ip: r.ip });
export const can = (u: User, p: Permission) => u.permissions.includes(p);
export function must(u: User, p: Permission) { if (!can(u, p)) throw new HttpError(403, "لا تملك صلاحية تنفيذ هذا الإجراء"); }

type H = (a: { q: Q; u: User; req: FastifyRequest; reply: FastifyReply; id: number; body: any; query: any }) => Promise<unknown>;
type Guard = Permission | "staff" | "lawyer" | "any";
/** تسجيل مسار: الحارس إلزامي، فلا يمكن إضافة مسار دون تحديد من يحق له استخدامه. */
export function route(app: FastifyInstance, method: "GET" | "POST" | "PATCH", url: string, guard: Guard, h: H, schema?: z.ZodType) {
  app.route({
    method, url,
    handler: async (req, reply) => {
      const u = req.user;
      if (!u) throw new HttpError(401, "يجب تسجيل الدخول");
      if (u.must_change_password && !url.startsWith("/auth/")) throw new HttpError(403, "يجب تغيير كلمة المرور المؤقتة أولاً");
      if (guard === "staff" ? u.role === "lawyer" : guard === "lawyer" ? u.role !== "lawyer" : guard !== "any" && !can(u, guard)) throw new HttpError(403, "لا تملك صلاحية تنفيذ هذا الإجراء");
      const body = schema ? schema.parse(req.body ?? {}) : undefined;
      const raw = (req.params as any)?.id;
      const id = raw === undefined ? 0 : z.coerce.number().int().positive().parse(raw);
      const out = await tx(ctxOf(req), (q) => h({ q, u, req, reply, id, body, query: req.query }));
      return reply.sent ? reply : out ?? { ok: true };
    },
  });
}
export const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "تاريخ غير صالح").refine((s) => { const d = new Date(s + "T00:00:00Z"); return !isNaN(+d) && d.toISOString().startsWith(s); }, "تاريخ غير صالح");
export const zOptDate = z.preprocess((v) => (v === "" ? null : v), zDate.nullable().optional());
export const zText = (n = 500) => z.string().trim().min(1, "حقل مطلوب").max(n);
export const zOpt = (n = 500) => z.preprocess((v) => (typeof v === "string" && !v.trim() ? null : v), z.string().trim().max(n).nullable().optional());
export const zMoney = z.coerce.string().regex(/^\d{1,13}(\.\d{1,2})?$/, "مبلغ غير صالح").refine((s) => Number(s) > 0, "المبلغ يجب أن يكون أكبر من صفر");
export const zMonth = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])-01$/, "شهر غير صالح");
export const zId = z.coerce.number().int().positive();
export const zIds = z.array(zId).min(1, "لم يتم اختيار أي سجل").max(20000);

export class Where {
  args: unknown[] = []; parts: string[] = [];
  add(sql: string, v: unknown) { if (v === undefined || v === "" || v === null) return this; this.args.push(v); this.parts.push(sql.replaceAll("?", `$${this.args.length}`)); return this; }
  raw(sql: string) { this.parts.push(sql); return this; }
  get sql() { return this.parts.length ? "WHERE " + this.parts.join(" AND ") : ""; }
}
export function paging(query: any) {
  const size = Math.min(100, Math.max(10, Number(query.size) || 25)), page = Math.max(1, Math.floor(Number(query.page) || 1));
  return { page, size, sql: `LIMIT ${Math.floor(size)} OFFSET ${(page - 1) * Math.floor(size)}` };
}
export const notify = (q: Q, lawyerId: number, targets: ("lawyer" | "branch" | "central")[], event: string, title: string, body: string, link: string) =>
  q("SELECT notify_users($1,$2,$3,$4,$5,$6)", [lawyerId, targets, event, title, body, link]);
