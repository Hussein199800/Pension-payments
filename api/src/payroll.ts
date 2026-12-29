import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bad, HttpError, notFound, type Q } from "./db.ts";
import { requestDocs } from "./files.ts";
import { notify, paging, route, Where, zDate, zId, zIds, zMoney, zMonth, zOpt, zText } from "./http.ts";

export const event = (q: Q, ids: number[], actor: number, from: string | null, to: string, note: string | null) =>
  q("INSERT INTO payment_events(payment_id,actor_id,from_status,to_status,note) SELECT unnest($1::bigint[]),$2,$3,$4,$5", [ids, actor, from, to, note]);
export const today = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus" }).format(new Date());
const ym = (m: string) => m.slice(0, 7);

/** ينقل مجموعة رواتب بين حالتين؛ يفشل كلياً إذا كان أحدها ليس في الحالة المتوقعة. */
async function lockAll(q: Q, ids: number[], status: string, what: string) {
  const uniq = [...new Set(ids)];
  const rows = await q("SELECT p.*, l.branch_id FROM payments p JOIN lawyers l ON l.id=p.lawyer_id WHERE p.id = ANY($1::bigint[]) ORDER BY p.id FOR UPDATE OF p", [uniq]);
  if (rows.length !== uniq.length) notFound();
  if (rows.some((r) => r.status !== status)) throw new HttpError(409, `بعض الرواتب المختارة ليست في حالة «${what}»؛ حدّث الصفحة وأعد المحاولة`);
  return rows;
}

/** بلاغ وفاة لم يُبت فيه: لا يُعتمد راتب شهر الوفاة وما بعده ولا يُدرج. */
async function noHold(q: Q, ids: number[], tail: string) {
  const rows = await q("SELECT DISTINCT l.full_name FROM payments_v p JOIN lawyers l ON l.id=p.lawyer_id WHERE p.id=ANY($1::bigint[]) AND p.death_hold", [ids]);
  if (rows.length) throw new HttpError(409, `بلاغ وفاة بانتظار التوثيق: ${rows.slice(0, 5).map((r) => r.full_name).join("، ")}${rows.length > 5 ? ` و${rows.length - 5} غيرهم` : ""}. ${tail}`);
}
/** ينشئ رواتب الشهر الناقصة فقط، فيمكن تكراره بأمان بعد إضافة متقاعدين جدد. المستحق عن كل شهر من month_due وحدها. */
async function fill(q: Q, month: string, actor: number, lawyer: number | null = null) {
  const rows = await q(`INSERT INTO payments(pension_id,lawyer_id,month,amount,currency,status)
    SELECT p.id, p.lawyer_id, $1::date, a.amount, a.currency, CASE WHEN p.status='suspended' THEN 'suspended' ELSE 'due' END
    FROM pensions p JOIN LATERAL month_due(p.id, $1::date) a ON true
    WHERE p.status <> 'cancelled' AND p.start_on < ($1::date + interval '1 month') AND (p.end_on IS NULL OR p.end_on >= $1::date) AND p.lawyer_id = coalesce($2::bigint, p.lawyer_id)
    ON CONFLICT (pension_id, month) WHERE status <> 'cancelled' AND NOT diff DO NOTHING RETURNING id, status`, [month, lawyer]);
  for (const st of ["due", "suspended"]) { const ids = rows.filter((r) => r.status === st).map((r) => r.id); if (ids.length) await event(q, ids, actor, null, st, "إنشاء راتب الشهر"); }
  return rows.length;
}
/**
 * يطابق الرواتب المنشأة مع المستحق فعلاً منذ شهر «from» بعد تغيّر آخر يوم استحقاق أو القيمة.
 * القيمة لا تُعدَّل بعد إنشائها: يُلغى غير المصروف بسببه ويُنشأ بدله، والمصروف يبقى كما هو ويُستكمل ناقصه بسطر «فرق».
 * ما صُرف زيادةً لا يُحسم من شيء تلقائياً، بل يظهر للموظف.
 */
export async function rerate(q: Q, actor: number, pension: number, from: string, why: string) {
  const [p] = await q("SELECT id, lawyer_id, status FROM pensions WHERE id=$1 FOR UPDATE", [pension]), out = { cancelled: 0, adjusted: 0, overpaid: 0 }; if (p.status === "cancelled") return out;
  const rows = await q("SELECT x.id, x.month, x.amount::float8 amount, x.status, coalesce((SELECT d.amount::float8 FROM month_due($1, x.month) d), 0) want, (SELECT d.currency FROM month_due($1, x.month) d) currency FROM payments x WHERE x.pension_id=$1 AND x.month >= date_trunc('month',$2::date) AND x.status <> 'cancelled' ORDER BY x.month, x.id FOR UPDATE", [pension, from]);
  for (const month of new Set(rows.map((r) => r.month))) {
    const all = rows.filter((r) => r.month === month), open = all.filter((r) => r.status !== "paid"), paid = all.some((r) => r.status === "paid"), rest = Math.round((all[0].want - all.reduce((a, r) => a + (r.status === "paid" ? r.amount : 0), 0)) * 100) / 100;
    if (paid && rest < 0) out.overpaid++;
    if (rest > 0 && open.length === 1 && open[0].amount === rest) continue;
    for (const r of open) { await q("UPDATE payments SET status='cancelled', cancel_decision=$2 WHERE id=$1", [r.id, why]); await event(q, [r.id], actor, r.status, "cancelled", why); if (rest <= 0) out.cancelled++; }
    if (rest <= 0) continue;
    const st = (open.length ? open.every((r) => r.status === "suspended") : p.status === "suspended") ? "suspended" : "due", note = paid ? "فرق عن راتب صُرف" : "أُعيد حسابه";
    const [n] = await q("INSERT INTO payments(pension_id,lawyer_id,month,amount,currency,status,diff,notes) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id", [pension, p.lawyer_id, month, rest, all[0].currency, st, paid, `${note}: ${why}`]);
    await event(q, [n.id], actor, null, st, `${note}: ${why}`); out.adjusted++;
  }
  return out;
}

export async function payroll(app: FastifyInstance) {
  route(app, "GET", "/payroll/periods", "staff", ({ q }) => q(`SELECT pp.month, pp.pay_by, p.currency, count(p.id)::int n, coalesce(sum(p.amount),0) total,
      count(*) FILTER (WHERE p.status='paid')::int paid, coalesce(sum(p.amount) FILTER (WHERE p.status='paid'),0) paid_total
      FROM pay_periods pp LEFT JOIN payments p USING (month) GROUP BY pp.month, pp.pay_by, p.currency ORDER BY pp.month DESC LIMIT 120`));
  route(app, "POST", "/payroll/periods", "payroll.approve", async ({ q, u, body }) => {
    await q("INSERT INTO pay_periods(month,pay_by,opened_by) VALUES ($1,$2,$3)", [body.month, body.pay_by, u.id]);
    return { created: await fill(q, body.month, u.id) };
  }, z.object({ month: zMonth, pay_by: zDate }));
  route(app, "POST", "/payroll/fill", "payroll.approve", async ({ q, u, body }) => {
    const months = await q("SELECT month FROM pay_periods WHERE month = coalesce($1::date, month) ORDER BY month", [body.month ?? null]);
    if (!months.length || (!body.month && !body.lawyer_id)) notFound();
    let created = 0; for (const m of months) created += await fill(q, m.month, u.id, body.lawyer_id ?? null); // لملف واحد: كل الأشهر المفتوحة، كما في ورثة تأخر قرارهم
    return { created };
  }, z.object({ month: zMonth.optional(), lawyer_id: zId.optional() }));
  route(app, "GET", "/payroll/payments", "staff", async ({ q, query }) => {
    const w = new Where();
    for (const word of String(query.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("(ar_norm(l.full_name) LIKE '%'||ar_norm(?)||'%' OR ar_norm(p.heir_name) LIKE '%'||ar_norm(?)||'%' OR l.bar_number LIKE '%'||ar_norm(?)||'%')", word.replace(/[%_\\]/g, "\\$&"));
    if (query.ids) w.raw("NOT p.death_hold");
    w.add("p.month = ?::date", query.month).add("l.branch_id = ?::int", query.branch).add("p.display_status = ?", query.status).add("p.status = ?", query.stage).add("p.list_id = ?::bigint", query.list);
    const pg = paging(query), from = "FROM payments_v p JOIN lawyers l ON l.id=p.lawyer_id JOIN branches b ON b.id=l.branch_id LEFT JOIN pay_lists pl ON pl.id=p.list_id LEFT JOIN payout_methods m ON m.id = coalesce(p.payout_id, (SELECT max(x.id) FROM payout_methods x WHERE x.pension_id=p.pension_id AND p.status IN ('due','approved')))";
    const [{ n, ids }] = await q(`SELECT count(*)::int n${query.ids ? ", coalesce(json_agg(p.id),'[]') ids" : ""} ${from} ${w.sql}`, w.args);
    if (query.ids) return { ids };
    return { total: n, page: pg.page, size: pg.size, sums: await q(`SELECT p.currency, sum(p.amount) total ${from} ${w.sql} GROUP BY 1`, w.args),
      rows: await q(`SELECT p.*, l.full_name, l.bar_number, b.name branch, pl.number list_number, m.method, m.provider, m.account_last4 ${from} ${w.sql} ORDER BY l.full_name, p.id ${pg.sql}`, w.args) };
  });
  route(app, "POST", "/payroll/approve", "payroll.approve", async ({ q, u, body }) => {
    const rows = await lockAll(q, body.ids, "due", "مستحق"), ids = rows.map((r) => r.id);
    await noHold(q, ids, "أزلهم من الاختيار أو وثّق الوفاة أولاً");
    await q("UPDATE payments SET status='approved', approved_by=$2, approved_at=now() WHERE id=ANY($1::bigint[])", [ids, u.id]);
    await event(q, ids, u.id, "due", "approved", null);
    for (const r of rows) await notify(q, r.lawyer_id, ["lawyer"], "payment_approved", `اعتُمد راتب ${ym(r.month)}`, "الراتب معتمد للصرف، ولم يُصرف بعد.", "/portal");
    return { count: ids.length };
  }, z.object({ ids: zIds }));
  route(app, "GET", "/payroll/lists", "staff", ({ q, query }) => { const w = new Where().add("pl.month = ?::date", query.month);
    return q(`SELECT pl.*, b.name branch, u.full_name created_by_name, p.currency, count(p.id)::int n, sum(p.amount) total, count(*) FILTER (WHERE p.status='paid')::int paid, count(*) FILTER (WHERE p.status='listed')::int waiting
      FROM pay_lists pl JOIN payments p ON p.list_id=pl.id LEFT JOIN branches b ON b.id=pl.branch_id JOIN users u ON u.id=pl.created_by ${w.sql} GROUP BY pl.id, b.name, u.full_name, p.currency ORDER BY pl.id DESC LIMIT 300`, w.args); });
  route(app, "POST", "/payroll/lists", "payroll.list", async ({ q, u, body }) => {
    const rows = await lockAll(q, body.ids, "approved", "معتمد للصرف"), ids = rows.map((r) => r.id);
    await noHold(q, ids, "أزلهم من الاختيار أو وثّق الوفاة أولاً");
    if (rows.some((r) => r.month !== rows[0].month)) bad("قائمة الصرف يجب أن تخص شهراً واحداً");
    if (rows.some((r) => r.currency !== rows[0].currency)) bad("لا يمكن جمع عملتين في قائمة صرف واحدة");
    const branch = rows.every((r) => r.branch_id === rows[0].branch_id) ? rows[0].branch_id : null;
    const [l] = await q("INSERT INTO pay_lists(month,branch_id,financial_ref,notes,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id, number", [rows[0].month, branch, body.financial_ref ?? null, body.notes ?? null, u.id]);
    await q("UPDATE payments p SET status='listed', list_id=$2, listed_at=now(), payout_id=(SELECT max(m.id) FROM payout_methods m WHERE m.pension_id=p.pension_id) WHERE id=ANY($1::bigint[]) RETURNING payout_id", [ids, l.id]).then((r) => { l.missing = r.filter((x) => !x.payout_id).length; });
    await event(q, ids, u.id, "approved", "listed", l.number);
    for (const r of rows) await notify(q, r.lawyer_id, ["lawyer"], "payment_listed", `أُدرج راتب ${ym(r.month)} في قائمة الصرف`, `رقم القائمة ${l.number}. سيصلك إشعار عند تأكيد الصرف الفعلي.`, "/portal");
    return l;
  }, z.object({ ids: zIds, financial_ref: zOpt(80), notes: zOpt() }));
  // الموضع الوحيد في النظام الذي يجعل الراتب «مصروفاً»
  route(app, "POST", "/payroll/confirm", "payroll.confirm", async ({ q, u, body }) => {
    if (body.paid_on > today()) bad("تاريخ الصرف لا يمكن أن يكون في المستقبل");
    const rows = await lockAll(q, body.ids, "listed", "مدرج في قائمة الصرف"), ids = rows.map((r) => r.id);
    if (!body.despite_death) await noHold(q, ids, "إن كانت رواتبهم صُرفت فعلاً قبل العلم بالوفاة فأكّد ذلك صراحة");
    const [{ d }] = await q("SELECT max((listed_at AT TIME ZONE 'Asia/Damascus')::date) d FROM payments WHERE id=ANY($1::bigint[])", [ids]);
    if (body.paid_on < d) bad(`تاريخ الصرف يسبق تاريخ الإدراج في القائمة (${d})`);
    await q("UPDATE payments SET status='paid', paid_on=$2, paid_ref=$3, paid_by=$4, paid_recorded_at=now(), notes=coalesce($5,notes) WHERE id=ANY($1::bigint[])", [ids, body.paid_on, body.paid_ref, u.id, body.notes ?? null]);
    await event(q, ids, u.id, "listed", "paid", `تاريخ الصرف ${body.paid_on} — المرجع ${body.paid_ref}`);
    for (const r of rows) await notify(q, r.lawyer_id, ["lawyer"], "payment_paid", `صُرف راتب ${ym(r.month)}`, `تم الصرف بتاريخ ${body.paid_on}. المرجع: ${body.paid_ref}.`, "/portal");
    return { count: ids.length };
  }, z.object({ ids: zIds, paid_on: zDate, paid_ref: zText(80), notes: zOpt(), despite_death: z.boolean().default(false) }));
  route(app, "GET", "/payroll/payments/:id/events", "staff", ({ q, id }) => q("SELECT e.*, u.full_name actor FROM payment_events e LEFT JOIN users u ON u.id=e.actor_id WHERE payment_id=$1 ORDER BY e.id", [id]));

  // ===== الراتب التقاعدي: التعديل والإيقاف وإعادة التفعيل والإلغاء =====
  const pension = async (q: Q, id: number) => (await q("SELECT p.*, (SELECT ' — الوارث '||h.full_name FROM heirs h WHERE h.id=p.heir_id) heir FROM pensions p WHERE id=$1 FOR UPDATE", [id]))[0] ?? notFound();
  const alive = (p: any) => { if (p.kind === "own" && p.end_on) throw new HttpError(409, "انتهى هذا المعاش بوفاة صاحبه"); };
  route(app, "POST", "/pensions/:id/amounts", "pensions.adjust", async ({ q, u, id, body }) => {
    const p = await pension(q, id); if (p.status === "cancelled") bad("الراتب ملغى"); alive(p);
    if (body.effective_from < p.start_on) bad("تاريخ النفاذ يسبق بدء الاستحقاق");
    const [cur] = await q("SELECT currency FROM pension_amounts WHERE pension_id=$1 ORDER BY effective_from DESC, id DESC LIMIT 1", [id]);
    await q("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,decision_ref,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)", [id, body.amount, body.currency ?? cur.currency, body.effective_from, body.reason, body.decision_ref, u.id]);
    await notify(q, p.lawyer_id, ["lawyer", "branch"], "amount_changed", "عُدّلت قيمة الراتب", `${body.reason} — نافذ من ${body.effective_from}.`, `/lawyers/${p.lawyer_id}`);
    const [{ n }] = await q("SELECT count(*)::int n FROM payments WHERE pension_id=$1 AND month >= $2", [id, body.effective_from]);
    return { existing_months: n }; // الأشهر المنشأة سابقاً لا تتغير قيمتها
  }, z.object({ amount: zMoney, currency: zOpt(20), effective_from: zDate, reason: zText(), decision_ref: zText(80) }));
  route(app, "POST", "/pensions/:id/suspend", "pensions.suspend", async ({ q, u, id, body }) => {
    const p = await pension(q, id); if (p.status !== "active") throw new HttpError(409, "الراتب ليس في حالة فعّالة"); alive(p);
    if (body.suspended_on > today()) bad("تاريخ الإيقاف لا يمكن أن يكون في المستقبل");
    if (body.suspended_on < p.start_on) bad("تاريخ الإيقاف يسبق بدء الاستحقاق");
    const [s] = await q("INSERT INTO suspensions(pension_id,lawyer_id,reason_id,details,suspended_on,requested_by_party,reactivation_steps,executed_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id",
      [id, p.lawyer_id, body.reason_id, body.details ?? null, body.suspended_on, body.requested_by_party, body.reactivation_steps, u.id]);
    await q("UPDATE pensions SET status='suspended' WHERE id=$1", [id]);
    // تتوقف رواتب شهر الإيقاف وما بعده؛ وتبقى الأشهر الأسبق مستحقة
    const rows = await q("SELECT id, status FROM payments WHERE pension_id=$1 AND month >= date_trunc('month',$2::date) AND status IN ('due','approved','listed') FOR UPDATE", [id, body.suspended_on]);
    for (const r of rows) { await q("UPDATE payments SET status='suspended' WHERE id=$1", [r.id]); await event(q, [r.id], u.id, r.status, "suspended", "إيقاف الراتب"); }
    await requestDocs(q, u, p.lawyer_id, body.types, body.reactivation_steps, null, s.id, p.heir_id);
    const [r] = await q("SELECT name FROM suspension_reasons WHERE id=$1", [body.reason_id]);
    await notify(q, p.lawyer_id, ["lawyer", "branch"], "pension_suspended", "أُوقف الراتب التقاعدي" + (p.heir ?? ""), `السبب: ${r.name}. المطلوب: ${body.reactivation_steps}`, `/lawyers/${p.lawyer_id}?tab=suspensions`);
    return s;
  }, z.object({ reason_id: zId, details: zOpt(2000), suspended_on: zDate, requested_by_party: zText(150), reactivation_steps: zText(2000), types: z.array(zId).default([]) }));
  route(app, "POST", "/pensions/:id/reactivate", "pensions.reactivate", async ({ q, u, id, body }) => {
    const p = await pension(q, id); if (p.status !== "suspended") throw new HttpError(409, "الراتب ليس موقوفاً"); alive(p);
    const [s] = await q("SELECT * FROM suspensions WHERE pension_id=$1 AND lifted_at IS NULL FOR UPDATE", [id]);
    if (body.lifted_on > today() || body.lifted_on < s.suspended_on) bad("تاريخ إعادة التفعيل يجب أن يقع بين تاريخ الإيقاف واليوم");
    const open = await q(`SELECT t.name FROM document_requests r JOIN document_types t ON t.id=r.type_id LEFT JOIN documents d ON d.id=r.fulfilled_by_document WHERE r.suspension_id=$1 AND (d.id IS NULL OR d.status <> 'accepted')
      AND NOT EXISTS (SELECT 1 FROM documents x WHERE x.lawyer_id=r.lawyer_id AND x.type_id=r.type_id AND x.heir_id IS NOT DISTINCT FROM r.heir_id AND x.status='accepted' AND x.uploaded_at >= r.requested_at)`, [s.id]);
    if (open.length) bad("وثائق الإيقاف لم تُستكمل أو لم تُقبل بعد: " + open.map((o) => o.name).join("، "));
    await q("UPDATE suspensions SET lifted_on=$2, lift_note=$3, lifted_by=$4, lifted_at=now() WHERE id=$1", [s.id, body.lifted_on, body.note, u.id]);
    await q("UPDATE pensions SET status='active' WHERE id=$1", [id]);
    const rows = await q("UPDATE payments SET status='due', list_id=NULL, listed_at=NULL, payout_id=NULL, approved_by=NULL, approved_at=NULL WHERE pension_id=$1 AND status='suspended' RETURNING id", [id]); // قرار المالك: تُصرف كل أشهر الإيقاف
    if (rows.length) await event(q, rows.map((r) => r.id), u.id, "suspended", "due", "إعادة تفعيل: تُصرف كل أشهر الإيقاف");
    await notify(q, p.lawyer_id, ["lawyer", "branch"], "pension_reactivated", "أُعيد تفعيل الراتب" + (p.heir ?? ""), `اعتباراً من ${body.lifted_on}. أصبحت رواتب أشهر الإيقاف مستحقة.`, `/lawyers/${p.lawyer_id}`);
    return { released: rows.length };
  }, z.object({ lifted_on: zDate, note: zText(2000) }));
  route(app, "POST", "/pensions/:id/cancel", "pensions.cancel", async ({ q, u, id, body }) => {
    const p = await pension(q, id); if (p.status === "cancelled") throw new HttpError(409, "الراتب ملغى مسبقاً");
    await q("UPDATE pensions SET status='cancelled', cancel_decision=$2, cancelled_at=now(), cancelled_by=$3 WHERE id=$1", [id, body.decision, u.id]);
    const rows = await q("SELECT id, status FROM payments WHERE pension_id=$1 AND month >= $2 AND status NOT IN ('paid','cancelled') FOR UPDATE", [id, body.from_month]);
    for (const r of rows) { await q("UPDATE payments SET status='cancelled', cancel_decision=$2 WHERE id=$1", [r.id, body.decision]); await event(q, [r.id], u.id, r.status, "cancelled", body.decision); }
    await notify(q, p.lawyer_id, ["lawyer", "branch"], "pension_cancelled", "أُلغي الراتب التقاعدي بقرار" + (p.heir ?? ""), body.decision, `/lawyers/${p.lawyer_id}`);
  }, z.object({ decision: zText(500), from_month: zMonth }));
  route(app, "GET", "/suspensions", "staff", async ({ q, query }) => {
    const w = new Where(); if (query.state !== "all") w.raw(query.state === "lifted" ? "s.lifted_at IS NOT NULL" : "s.lifted_at IS NULL");
    w.add("l.branch_id = ?::int", query.branch).add("s.reason_id = ?::int", query.reason);
    for (const word of String(query.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("(ar_norm(l.full_name) LIKE '%'||ar_norm(?)||'%' OR l.bar_number LIKE '%'||ar_norm(?)||'%')", word.replace(/[%_\\]/g, "\\$&"));
    const pg = paging(query), from = "FROM suspensions s JOIN lawyers l ON l.id=s.lawyer_id JOIN branches b ON b.id=l.branch_id JOIN suspension_reasons r ON r.id=s.reason_id JOIN users u ON u.id=s.executed_by LEFT JOIN pensions n ON n.id=s.pension_id LEFT JOIN heirs h ON h.id=n.heir_id";
    const [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT s.*, h.full_name heir_name, l.full_name, l.bar_number, b.name branch, r.name reason, u.full_name executed_by_name,
      (SELECT count(*)::int FROM document_requests d WHERE d.suspension_id=s.id AND d.fulfilled_at IS NULL) open_docs ${from} ${w.sql} ORDER BY s.id DESC ${pg.sql}`, w.args) };
  });
}
