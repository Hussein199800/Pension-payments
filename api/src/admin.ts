import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bad, notFound } from "./db.ts";
import { paging, route, Where, notify, zId, zMoney, zMonth, zOpt, zText } from "./http.ts";
import { amountFor, loadAidValues, loadValues, type Value } from "./calc.ts";
import { AID_KIND, AID_RELATION, AID_STATUS, APP_STATUS, HEIR_STOP, PAY_STATUS, PAYOUT, PENSION_STATUS, RELATION } from "./labels.ts";
import { GRANTABLE, PERMISSIONS } from "./permissions.ts";
import { hashPassword, tempPassword } from "./security.ts";

const SETTINGS = {
  report_letterhead: z.array(zText(120)).max(5), report_signatures: z.array(z.object({ title: zText(80), name: z.string().trim().max(120) })).max(6),
  late_application_days: z.coerce.number().int().min(1).max(365), external_channels: z.array(z.enum(["sms", "whatsapp"])).max(2),
};
const zUser = z.object({ full_name: zText(150), role: z.enum(["admin", "central", "branch"]), branch_id: zId.nullish(), permissions: z.array(z.enum(GRANTABLE as [string, ...string[]])).default([]) });

export async function admin(app: FastifyInstance) {
  route(app, "GET", "/meta", "any", async ({ q }) => ({
    branches: await q("SELECT id, code, name, active FROM branches ORDER BY id"), document_types: await q("SELECT * FROM document_types ORDER BY active DESC, id"), reasons: await q("SELECT * FROM suspension_reasons ORDER BY active DESC, id"),
    app_status: APP_STATUS, pay_status: PAY_STATUS, pension_status: PENSION_STATUS, relation: RELATION, heir_stop: HEIR_STOP, payout: PAYOUT, aid_kind: AID_KIND, aid_status: AID_STATUS, aid_relation: AID_RELATION, permissions: PERMISSIONS, grantable: GRANTABLE,
  }));
  route(app, "GET", "/dashboard", "staff", async ({ q, u, query }) => {
    const b = u.role === "branch" ? u.branch_id : Number(query.branch) || null, L = "l.branch_id = coalesce($1::int, l.branch_id)";
    const [month] = await q("SELECT max(month) m FROM pay_periods");
    return {
      month: month.m,
      pensions: await q(`SELECT p.status, p.kind, p.currency, count(*)::int n, sum(p.amount) total FROM pensions_v p JOIN lawyers l ON l.id=p.lawyer_id WHERE p.status <> 'ended' AND ${L} GROUP BY 1,2,3`, [b]),
      apps: await q(`SELECT a.status, count(*)::int n FROM applications a JOIN lawyers l ON l.id=a.lawyer_id WHERE ${L} GROUP BY 1`, [b]),
      payments: await q(`SELECT p.display_status status, p.currency, count(*)::int n, sum(p.amount) total FROM payments_v p JOIN lawyers l ON l.id=p.lawyer_id WHERE p.month=$2 AND ${L} GROUP BY 1,2`, [b, month.m]),
      unpaid: (await q(`SELECT count(*)::int n FROM payments_v p JOIN lawyers l ON l.id=p.lawyer_id WHERE p.display_status='late' AND ${L}`, [b]))[0].n,
      requests: (await q(`SELECT count(DISTINCT r.lawyer_id)::int n FROM document_requests r JOIN lawyers l ON l.id=r.lawyer_id WHERE r.fulfilled_at IS NULL AND ${L}`, [b]))[0].n,
      deaths: (await q(`SELECT count(*) FILTER (WHERE d.status='reported')::int reported, count(*) FILTER (WHERE d.status='confirmed' AND c.status IS DISTINCT FROM 'approved')::int open FROM deaths d JOIN lawyers l ON l.id=d.lawyer_id LEFT JOIN heir_cases c ON c.lawyer_id=d.lawyer_id WHERE ${L}`, [b]))[0],
      aids: (await q(`SELECT count(*)::int n FROM aid_payees x JOIN aid_grants g ON g.id=x.grant_id JOIN lawyers l ON l.id=g.lawyer_id WHERE x.status='due' AND ${L}`, [b]))[0].n,
      branches: await q(`SELECT b.id, b.name, count(p.id)::int n, coalesce(sum(p.amount),0) total, p.currency FROM branches b LEFT JOIN lawyers l ON l.branch_id=b.id LEFT JOIN pensions_v p ON p.lawyer_id=l.id AND p.status NOT IN ('cancelled','ended') WHERE b.id = coalesce($1::int, b.id) GROUP BY b.id, p.currency ORDER BY b.id`, [b]),
      months: await q(`SELECT p.month, p.currency, sum(p.amount) FILTER (WHERE p.status<>'cancelled') total, coalesce(sum(p.amount) FILTER (WHERE p.status='paid'),0) paid FROM payments p JOIN lawyers l ON l.id=p.lawyer_id WHERE ${L} AND p.month > current_date - interval '13 months' GROUP BY 1,2 ORDER BY 1`, [b]),
      recent: await q(`SELECT e.id, e.at, e.action, u.full_name actor, l.full_name lawyer, a.id application_id, a.number, b.name branch FROM application_events e JOIN applications a ON a.id=e.application_id JOIN lawyers l ON l.id=a.lawyer_id JOIN branches b ON b.id=l.branch_id LEFT JOIN users u ON u.id=e.actor_id WHERE ${L} ORDER BY e.id DESC LIMIT 8`, [b]),
    };
  });

  route(app, "GET", "/users", "users.manage", async ({ q, query }) => {
    const w = new Where().add("u.role::text = ?", query.role); if (!query.role) w.raw("u.role <> 'lawyer'");
    if (query.q) w.add("(ar_norm(u.full_name) LIKE '%'||ar_norm(?)||'%' OR u.username LIKE '%'||lower(?)||'%')", String(query.q).replace(/[%_\\]/g, "\\$&"));
    const pg = paging(query), [{ n }] = await q(`SELECT count(*)::int n FROM users u ${w.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT u.id, u.username, u.full_name, u.role, u.branch_id, b.name branch, u.permissions, u.active, u.last_login_at, u.locked_until > now() locked FROM users u LEFT JOIN branches b ON b.id=u.branch_id ${w.sql} ORDER BY u.active DESC, u.role, u.id ${pg.sql}`, w.args) };
  });
  const clean = (b: any) => { if (b.role === "branch" && !b.branch_id) bad("اختر الفرع"); return [b.full_name, b.role, b.role === "branch" ? b.branch_id : null, b.role === "central" ? b.permissions : []]; };
  route(app, "POST", "/users", "users.manage", async ({ q, body }) => {
    const password = tempPassword();
    await q("INSERT INTO users(full_name,role,branch_id,permissions,username,password_hash) VALUES ($1,$2,$3,$4,$5,$6)", [...clean(body), body.username, await hashPassword(password)]);
    return { username: body.username, password };
  }, zUser.extend({ username: z.string().trim().toLowerCase().regex(/^[a-z0-9._-]{3,40}$/, "اسم المستخدم: أحرف لاتينية وأرقام فقط") }));
  route(app, "PATCH", "/users/:id", "users.manage", async ({ q, u, id, body }) => {
    const [t] = await q("SELECT * FROM users WHERE id=$1 FOR UPDATE", [id]); if (!t) return notFound();
    if (id === u.id) bad("لا يمكنك تعديل صلاحيات حسابك أو تعطيله");
    if (t.role === "lawyer") await q("UPDATE users SET active=$2 WHERE id=$1", [id, body.active]);
    else await q("UPDATE users SET full_name=$2, role=$3, branch_id=$4, permissions=$5, active=$6 WHERE id=$1", [id, ...clean(body), body.active]);
    await q("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [id]);
  }, zUser.partial({ role: true, full_name: true }).extend({ active: z.boolean() }).refine((b) => true));
  route(app, "POST", "/users/:id/reset", "users.manage", async ({ q, id }) => {
    const password = tempPassword(), [t] = await q("UPDATE users SET password_hash=$2, must_change_password=true, failed_attempts=0, locked_until=NULL WHERE id=$1 RETURNING username", [id, await hashPassword(password)]);
    if (!t) return notFound(); await q("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [id]);
    return { username: t.username, password };
  });

  route(app, "PATCH", "/branches/:id", "settings.manage", async ({ q, id, body }) => { const r = await q("UPDATE branches SET name=$2, active=$3 WHERE id=$1 RETURNING id", [id, body.name, body.active]); if (!r.length) notFound(); }, z.object({ name: zText(60), active: z.boolean() }));
  route(app, "GET", "/settings", "staff", async ({ q }) => ({ settings: Object.fromEntries((await q("SELECT key, value FROM settings")).map((s) => [s.key, s.value])), values: await q("SELECT r.*, u.full_name created_by_name FROM pension_values r JOIN users u ON u.id=r.created_by ORDER BY effective_from DESC, id DESC"),
    aid_values: await q("SELECT r.*, u.full_name created_by_name FROM aid_values r JOIN users u ON u.id=r.created_by ORDER BY effective_from DESC, id DESC") }));
  // القيم المعلنة وحدها، لصفحة التقدير
  route(app, "GET", "/values", "any", async ({ q }) => { const pub = (r: Value[]) => r.map(({ from, value, currency }) => ({ from, value, currency })); return { pension: pub(await loadValues(q)), aid: pub(await loadAidValues(q)) }; });
  route(app, "POST", "/settings", "settings.manage", async ({ q, u, body }) => {
    for (const [k, v] of Object.entries(body)) if (v !== undefined) await q("INSERT INTO settings(key,value,updated_by) VALUES ($1,$2,$3) ON CONFLICT (key) DO UPDATE SET value=excluded.value, updated_by=excluded.updated_by, updated_at=now()", [k, JSON.stringify(v), u.id]);
  }, z.object(SETTINGS).partial().strict());
  const opt = z.object({ name: zText(150), active: z.boolean().default(true), required_for_application: z.boolean().default(false), default_steps: zOpt(1000) });
  for (const [url, table, extra] of [["/document-types", "document_types", "required_for_application"], ["/suspension-reasons", "suspension_reasons", "default_steps"]] as const) {
    route(app, "POST", url, "reference.manage", ({ q, body }) => q(`INSERT INTO ${table}(name,active,${extra}) VALUES ($1,$2,$3) RETURNING id`, [body.name, body.active, body[extra] ?? null]).then((r) => r[0]), opt);
    route(app, "PATCH", url + "/:id", "reference.manage", async ({ q, id, body }) => { if (!(await q(`UPDATE ${table} SET name=$2, active=$3, ${extra}=$4 WHERE id=$1 RETURNING id`, [id, body.name, body.active, body[extra] ?? null])).length) notFound(); }, opt);
  }
  for (const table of ["pension_values", "aid_values"]) route(app, "POST", "/" + table.replace("_", "-"), "reference.manage", ({ q, u, body: b }) => q(`INSERT INTO ${table}(effective_from,full_value,currency,decision_ref,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id`, [b.effective_from, b.full_value, b.currency, b.decision_ref, u.id]).then((r) => r[0]),
    z.object({ effective_from: zMonth, full_value: zMoney, currency: zText(20), decision_ref: zText(150) }));
  // تطبيق زيادة عامة: يعيد الاحتساب بالمحرّك لكل راتب معروف الأساس، ويذكر ما لم يمكن احتسابه
  route(app, "POST", "/pension-values/:id/apply", "pensions.adjust", async ({ q, u, id }) => {
    const v = (await loadValues(q)).find((x) => x.id === id); if (!v) return notFound();
    const rows = await q("SELECT p.id, p.lawyer_id, p.basis FROM pensions p WHERE p.status <> 'cancelled' AND p.start_on < $1 AND (p.kind='heir' OR p.end_on IS NULL OR p.end_on >= $1) AND NOT EXISTS (SELECT 1 FROM pension_amounts a WHERE a.pension_id=p.id AND a.effective_from >= $1)", [v.from]);
    let applied = 0; const skipped: number[] = [];
    for (const p of rows) {
      if (!p.basis) { skipped.push(p.lawyer_id); continue; }
      await q("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,decision_ref,created_by) VALUES ($1,$2,$3,$4,'تعديل قيمة المعاش الكامل',$5,$6)", [p.id, amountFor(p.basis, v.value, v.from), v.currency, v.from, v.ref, u.id]);
      await notify(q, p.lawyer_id, ["lawyer"], "amount_changed", "عُدّلت قيمة الراتب", `بموجب ${v.ref}، نافذ من ${v.from}.`, "/portal"); applied++;
    }
    return { applied, skipped: skipped.length };
  });

  route(app, "GET", "/audit", "audit.view", async ({ q, query }) => {
    const w = new Where().add("a.table_name = ?", query.table).add("a.record_id = ?", query.record).add("a.at >= ?::date", query.from).add("a.at < ?::date + 1", query.to);
    if (query.q) w.add("ar_norm(u.full_name) LIKE '%'||ar_norm(?)||'%'", String(query.q).replace(/[%_\\]/g, "\\$&"));
    const pg = paging(query), from = "FROM audit_log a LEFT JOIN users u ON u.id=a.actor_id", [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT a.*, u.full_name actor ${from} ${w.sql} ORDER BY a.id DESC ${pg.sql}`, w.args) };
  });
  route(app, "GET", "/login-attempts", "audit.view", async ({ q, query }) => { const pg = paging(query), [{ n }] = await q("SELECT count(*)::int n FROM login_attempts"); return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT * FROM login_attempts ORDER BY id DESC ${pg.sql}`) }; });
}
