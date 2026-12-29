import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bad, HttpError, notFound, type Q } from "./db.ts";
import { can, must, notify, paging, route, Where, zDate, zId, zOpt, zOptDate, zText, type User } from "./http.ts";
import { amountFor, amountsFrom, computeCase, heirCaseOf, heirTerm, loadValues, nextDay, type Basis, type HeirBasis } from "./calc.ts";
import { HEIR_STOP, PAYOUT, RELATION } from "./labels.ts";
import { LUMP_DEATH } from "./aids.ts";
import { rerate, today } from "./payroll.ts";
import { blindIndex, decText, encText } from "./security.ts";

const zFlag = z.boolean().default(false), keys = <T extends object>(o: T) => Object.keys(o) as [string, ...string[]];
const zNid = z.preprocess((v) => (v === "" ? null : v), z.string().regex(/^\d{8,14}$/, "الرقم الوطني يجب أن يكون أرقاماً فقط").nullable().optional());
const zHeir = z.object({
  full_name: zText(150), relation: z.enum(keys(RELATION)), national_id: zNid, birth_date: zOptDate, phone: zOpt(30), notes: zOpt(1000),
  student: zFlag, disabled: zFlag, married: zFlag, has_income: zFlag, remarried: zFlag, dependent: zFlag,
  stop_on: zOptDate, stop_reason: z.preprocess((v) => (v === "" ? null : v), z.enum(keys(HEIR_STOP)).nullable().optional()),
  half_to: z.array(zId).max(50).nullish(), // أولادها من المتوفى الذين يأخذون نصف معاشها (المادة 30/أ)
});
const CONTACT = ["full_name", "phone", "notes"], ELIGIBLE = ["birth_date", "student", "disabled", "married", "has_income", "remarried", "dependent", "stop_on", "stop_reason", "half_to"], HALF = ["remarried", "died"];
const FLAG: Record<string, string> = { married: "married", hasIncome: "has_income", remarried: "remarried" };
const ageOn = (birth: string, on: string) => Number(on.slice(0, 4)) - Number(birth.slice(0, 4)) - (on.slice(5) < birth.slice(5) ? 1 : 0);

function check(h: any) {
  if (h.birth_date && h.birth_date > today()) bad("تاريخ الميلاد في المستقبل");
  if (["son", "daughter"].includes(h.relation) && !h.birth_date) bad("تاريخ الميلاد مطلوب للأولاد");
  if (!h.stop_on !== !h.stop_reason) bad("تاريخ التوقف وسببه يُدخلان معاً");
  if (h.relation !== "spouse" || !HALF.includes(h.stop_reason)) h.half_to = null; else if (h.half_to) h.half_to = [...new Set<number>(h.half_to)].sort((a, b) => a - b);
  if (!h.stop_reason) return;
  if (h.stop_on > today()) bad("تاريخ التغيّر لا يمكن أن يكون في المستقبل");
  const fits: Record<string, string[]> = { married: ["daughter", "sister"], hasIncome: ["daughter"], remarried: ["spouse"], study: ["son"] };
  if (fits[h.stop_reason] && !fits[h.stop_reason].includes(h.relation)) bad(`سبب «${HEIR_STOP[h.stop_reason]}» لا ينطبق على صلة «${RELATION[h.relation]}»`);
  if (h.stop_reason === "study" && ageOn(h.birth_date, h.stop_on) < 18) bad("انتهاء الدراسة لا يؤثر قبل إتمام 18 سنة؛ ألغِ علامة «يتابع دراسته» بدلاً من ذلك");
  if (FLAG[h.stop_reason]) h[FLAG[h.stop_reason]] = true;
}
const lawyerOf = async (q: Q, id: number) => (await q("SELECT * FROM lawyers WHERE id=$1", [id]))[0] ?? notFound();
const deathOf = async (q: Q, lawyer: number) => (await q("SELECT * FROM deaths WHERE lawyer_id=$1 AND status <> 'rejected'", [lawyer]))[0];
const log = (q: Q, heir: number, u: User, action: string, note: string | null) => q("INSERT INTO heir_events(heir_id,actor_id,action,note) VALUES ($1,$2,$3,$4)", [heir, u.id, action, note]);

const NO_CHILDREN = "حدّد أولادها أو أولاده من المتوفى الذين يتقاضون معاشاً: يُوزّع عليهم نصف المعاش المقطوع (المادة 30/أ). وإن لم يكن له منهم أحد فأكّد ذلك";
const isChild = (r: any) => ["son", "daughter"].includes(r.relation), still = (r: any, on: string) => r.start_on <= on && (!r.end_on || r.end_on >= on);
/**
 * أثر توقف وارث في حصص غيره، يُشتق كل مرة من التواريخ المسجلة فيرجع عنه التصحيح تلقائياً:
 * نصف معاش الزوج أو الزوجة لأولاده الذين يتقاضون معاشاً (المادة 30/أ)، وجزء أحد الوالدين أو الأخوات لشركائه في الحصة (المادة 34).
 * سجل القيم إضافة فقط: يُضاف الفرق إلى كل قيمة سارية منذ يوم التغيّر، فتبقى التعديلات اللاحقة عليها.
 */
async function recast(q: Q, u: User, lawyer: number, ref: string) {
  const all = await q("SELECT p.id, p.basis, p.status, p.start_on, p.end_on, h.id heir, h.full_name, h.relation, h.stop_reason, h.half_to FROM pensions p JOIN heirs h ON h.id=p.heir_id WHERE p.lawyer_id=$1 AND p.kind='heir' ORDER BY p.id FOR UPDATE OF p", [lawyer]), rows = all.filter((r) => r.basis?.type === "heirs"), values = await loadValues(q);
  const plus = new Map<number, HeirBasis["plus"]>(), split = new Map<number, HeirBasis["split"]>(), push = (m: Map<number, any>, r: any, x: any) => m.set(r.id, [...(m.get(r.id) ?? []), x]);
  for (const x of rows.filter((r) => r.end_on)) {
    const on = nextDay(x.end_on);
    if (x.relation === "spouse" && HALF.includes(x.stop_reason)) { const kids = rows.filter((r) => isChild(r) && x.half_to?.includes(r.heir) && still(r, on)); for (const k of kids) push(plus, k, { on, of: x.basis.idx, n: kids.length }); }
  }
  for (const key of ["parents", "sisters"]) {
    const g = rows.filter((r) => r.basis.shares.groups.some((z: any) => z.key === key && z.members.some((m: any) => m.idx === r.basis.idx)));
    for (const on of [...new Set(g.filter((r) => r.end_on).map((r) => nextDay(r.end_on)))].sort()) { const rest = g.filter((r) => still(r, on)); for (const r of rest) push(split, r, { on, n: rest.length }); }
  }
  const out = { moved: [] as string[], cancelled: 0, adjusted: 0, overpaid: 0 };
  for (const r of rows.filter((r) => r.status !== "cancelled")) {
    const old: HeirBasis = r.basis, now: HeirBasis = { type: "heirs", base: old.base, shares: old.shares, idx: old.idx, ...(plus.has(r.id) && { plus: plus.get(r.id)!.sort((a, b) => (a.on < b.on ? -1 : 1)) }), ...(split.has(r.id) && { split: split.get(r.id) }) };
    const sig = (b: HeirBasis) => JSON.stringify([(b.plus ?? []).map((x) => [x.on, x.of, x.n]), (b.split ?? []).map((x) => [x.on, x.n])]); if (sig(old) === sig(now)) continue;
    const have = await q("SELECT DISTINCT ON (effective_from) effective_from d, amount::float8 a, currency c FROM pension_amounts WHERE pension_id=$1 ORDER BY effective_from, id DESC", [r.id]), last = values.at(-1)!;
    const changes = [...(old.plus ?? []), ...(old.split ?? []), ...(now.plus ?? []), ...(now.split ?? [])].map((x) => x.on), days = [...new Set([...have.map((x) => x.d as string), ...changes])].sort();
    if (last.from > r.start_on && last.from <= changes.sort().at(-1)! && have.at(-1)!.d < last.from) bad(`طبّق قيمة المعاش الكامل النافذة من ${last.from} من الإعدادات أولاً، ثم سجّل هذا التغيّر`);
    await q("UPDATE pensions SET basis=$2 WHERE id=$1", [r.id, JSON.stringify(now)]); let from: string | null = null, up = false;
    for (const d of days) {
      const v = values.filter((x) => x.from <= d).at(-1)!.value, delta = amountFor(now, v, d) - amountFor(old, v, d); if (!delta) continue;
      const cur = have.filter((x) => x.d <= d).at(-1)!, amount = Math.round((cur.a + delta) * 100) / 100; from ??= d; up = delta > 0;
      if (amount <= 0) bad(`ناتج حصة ${r.full_name} بعد التصحيح ليس موجباً. راجع التعديلات اليدوية على قيمتها أولاً`);
      await q("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,decision_ref,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)", [r.id, amount, cur.c, d, up ? (now.plus?.length && isChild(r) ? "نصف معاش الزوج أو الزوجة المقطوع (المادة 30)" : "جزء الشريك المقطوع من الحصة نفسها (المادة 34)") : "تصحيح جزء منقول من وارث آخر", ref, u.id]);
    }
    if (!from) continue;
    await log(q, r.heir, u, up ? "زيادة حصته بجزء منقول" : "تصحيح جزء منقول", ref); out.moved.push(r.full_name);
    const x = await rerate(q, u.id, r.id, from, up ? `تغيّرت حصته اعتباراً من ${from}` : `تصحيح حصته اعتباراً من ${from}`); out.cancelled += x.cancelled; out.adjusted += x.adjusted; out.overpaid += x.overpaid;
  }
  return out;
}

export async function heirs(app: FastifyInstance) {
  // ===== الوفاة =====
  route(app, "POST", "/lawyers/:id/death", "lawyers.edit", async ({ q, u, id, body }) => {
    const l = await lawyerOf(q, id);
    if (body.died_on > today()) bad("تاريخ الوفاة لا يمكن أن يكون في المستقبل");
    if (l.birth_date && body.died_on < l.birth_date) bad("تاريخ الوفاة يسبق تاريخ الميلاد");
    if (await deathOf(q, id)) throw new HttpError(409, "على هذا الملف بلاغ وفاة سابق");
    const [d] = await q("INSERT INTO deaths(lawyer_id,died_on,during_work,certificate_ref,notes,reported_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [id, body.died_on, body.during_work, body.certificate_ref ?? null, body.notes ?? null, u.id]);
    await notify(q, id, u.role === "branch" ? ["central"] : ["branch", "central"], "death_reported", "بلاغ وفاة", `${l.full_name} — ${body.died_on}. بانتظار التوثيق.`, `/lawyers/${id}?tab=heirs`);
    return d;
  }, z.object({ died_on: zDate, during_work: zFlag, certificate_ref: zOpt(80), notes: zOpt(1000) }));
  const pending = async (q: Q, id: number) => { const [d] = await q("SELECT * FROM deaths WHERE id=$1 FOR UPDATE", [id]); if (!d) return notFound(); if (d.status !== "reported") throw new HttpError(409, "سبق البت في هذا البلاغ"); return d; };
  route(app, "POST", "/deaths/:id/reject", "deaths.confirm", async ({ q, u, id, body }) => {
    const d = await pending(q, id);
    await q("UPDATE deaths SET status='rejected', decided_by=$2, decided_at=now(), decision_note=$3 WHERE id=$1", [id, u.id, body.note]);
    await notify(q, d.lawyer_id, ["branch"], "death_rejected", "رُفض بلاغ الوفاة", body.note, `/lawyers/${d.lawyer_id}?tab=heirs`);
  }, z.object({ note: zText(1000) }));
  route(app, "POST", "/deaths/:id/confirm", "deaths.confirm", async ({ q, u, id, body }) => {
    const d = await pending(q, id), why = `وفاة صاحب المعاش بتاريخ ${d.died_on}`;
    if ((await q("SELECT 1 FROM applications WHERE lawyer_id=$1 AND status='approved'", [d.lawyer_id])).length) bad("قرار تقاعده معتمد ولم يُسجّل بدء استحقاقه. سجّله من الطلب أولاً، ثم وثّق الوفاة");
    const [p] = await q("SELECT * FROM pensions WHERE lawyer_id=$1 AND kind='own' FOR UPDATE", [d.lawyer_id]); let out = { cancelled: 0, adjusted: 0, overpaid: 0 };
    await q("UPDATE deaths SET status='confirmed', certificate_ref=$2, decided_by=$3, decided_at=now() WHERE id=$1", [id, body.certificate_ref, u.id]);
    if (p && p.status !== "cancelled") {
      if (d.died_on < p.start_on) bad(`تاريخ الوفاة يسبق بدء استحقاق المعاش (${p.start_on})؛ راجع البيانات أولاً`);
      const listed = await q("SELECT 1 FROM payments WHERE pension_id=$1 AND status='listed' AND month >= date_trunc('month',$2::date)", [p.id, d.died_on]);
      if (listed.length && !body.listed_unpaid) throw new HttpError(409, "له راتب مدرج في قائمة صرف عن شهر الوفاة أو بعده. إن صُرف فعلاً فأكّد صرفه أولاً، وإلا فأكّد أنه لم يُصرف");
      await q("UPDATE pensions SET end_on=$2, end_reason=$3 WHERE id=$1", [p.id, d.died_on, why]);
      // شهر الوفاة يُستحق حتى يومها، والورثة من اليوم التالي (جواب المختص 2026-12-29)
      out = await rerate(q, u.id, p.id, d.died_on, why);
    }
    await q("UPDATE users SET active=false WHERE lawyer_id=$1", [d.lawyer_id]);
    await q("UPDATE sessions SET revoked_at=now() WHERE revoked_at IS NULL AND user_id IN (SELECT id FROM users WHERE lawyer_id=$1)", [d.lawyer_id]);
    await notify(q, d.lawyer_id, ["branch"], "death_confirmed", "وُثّقت الوفاة", "أكمل بيانات الورثة ووثائقهم لدراسة معاشهم.", `/lawyers/${d.lawyer_id}?tab=heirs`);
    return out;
  }, z.object({ certificate_ref: zText(80), listed_unpaid: zFlag }));
  route(app, "GET", "/deaths", "staff", async ({ q, query }) => {
    const w = new Where().add("l.branch_id = ?::int", query.branch), stage = "CASE WHEN d.status <> 'confirmed' THEN d.status WHEN c.status = 'approved' THEN 'approved' WHEN c.status = 'calculated' THEN 'calculated' ELSE 'confirmed' END";
    if (query.status) w.add(`${stage} = ?`, query.status); else w.raw("d.status <> 'rejected'");
    for (const word of String(query.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("(ar_norm(l.full_name) LIKE '%'||ar_norm(?)||'%' OR l.bar_number LIKE '%'||ar_norm(?)||'%')", word.replace(/[%_\\]/g, "\\$&"));
    const pg = paging(query), from = "FROM deaths d JOIN lawyers l ON l.id=d.lawyer_id JOIN branches b ON b.id=l.branch_id LEFT JOIN heir_cases c ON c.lawyer_id=d.lawyer_id";
    const [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT d.id, d.lawyer_id, l.full_name, l.bar_number, b.name branch, d.died_on, d.reported_at, ${stage} status, (SELECT count(*)::int FROM heirs h WHERE h.lawyer_id=d.lawyer_id AND h.removed_at IS NULL) heirs ${from} ${w.sql} ORDER BY d.id DESC ${pg.sql}`, w.args) };
  });

  // ===== ملف الورثة =====
  route(app, "GET", "/lawyers/:id/heirs", "staff", async ({ q, id }) => {
    await lawyerOf(q, id);
    const deaths = await q("SELECT d.*, r.full_name reported_by_name, c.full_name decided_by_name FROM deaths d JOIN users r ON r.id=d.reported_by LEFT JOIN users c ON c.id=d.decided_by WHERE d.lawyer_id=$1 ORDER BY d.id DESC", [id]), death = deaths.find((d) => d.status !== "rejected") ?? null;
    const [c] = await q("SELECT c.*, a.full_name calculated_by_name, b.full_name approved_by_name FROM heir_cases c JOIN users a ON a.id=c.calculated_by LEFT JOIN users b ON b.id=c.approved_by WHERE c.lawyer_id=$1", [id]);
    const [own] = await q("SELECT id, basis, start_on, status, amount, currency FROM pensions_v WHERE lawyer_id=$1 AND kind='own'", [id]);
    const list = await q("SELECT * FROM heirs WHERE lawyer_id=$1 ORDER BY id", [id]);
    const pensions = await q(`SELECT p.*, (SELECT row_to_json(m) FROM (SELECT method, provider, recipient, account_last4, created_at FROM payout_methods m WHERE m.pension_id=p.id ORDER BY id DESC LIMIT 1) m) payout FROM pensions_v p WHERE lawyer_id=$1 AND kind='heir' ORDER BY id`, [id]);
    const payments = await q("SELECT id, pension_id, month, amount, currency, diff, status, display_status, pay_by, approved_at, listed_at, paid_on, paid_ref, notes, cancel_decision FROM payments_v WHERE lawyer_id=$1 AND kind='heir' ORDER BY month DESC, id", [id]);
    const events = await q("SELECT e.*, h.full_name heir, u.full_name actor FROM heir_events e JOIN heirs h ON h.id=e.heir_id LEFT JOIN users u ON u.id=e.actor_id WHERE h.lawyer_id=$1 ORDER BY e.id", [id]);
    const review = await q("SELECT r.heir_id, r.year, r.note, r.reviewed_at FROM heir_reviews r JOIN heirs h ON h.id=r.heir_id WHERE h.lawyer_id=$1 ORDER BY r.year DESC", [id]);
    return {
      death, rejected: deaths.filter((d) => d.status === "rejected"), case: c ?? null, own: own ?? null, events,
      heirs: list.map(({ national_id_enc, national_id_hash, ...h }) => ({ ...h, national_id: national_id_enc ? decText(national_id_enc) : null, reviews: review.filter((r) => r.heir_id === h.id) })),
      pensions: pensions.map((p) => ({ ...p, basis: undefined, payments: payments.filter((x) => x.pension_id === p.id) })),
      unpaid_before: death && own ? await q("SELECT month, amount, currency, display_status FROM payments_v WHERE lawyer_id=$1 AND kind='own' AND month <= $2::date AND status NOT IN ('paid','cancelled') ORDER BY month", [id, death.died_on]) : [],
      // الزيادة المصروفة: كامل الشهر بعد انتهاء الاستحقاق، وفرق الأيام في شهر انتهائه
      overpaid: await q(`SELECT z.* FROM (SELECT x.month, x.currency, x.heir_name, sum(x.amount) paid, sum(x.amount) - coalesce((SELECT d.amount FROM month_due(x.pension_id, x.month, (SELECT d.died_on FROM deaths d WHERE d.lawyer_id=$1 AND d.status='reported' AND x.kind='own')) d), 0) amount
        FROM payments_v x JOIN pensions p ON p.id=x.pension_id WHERE x.lawyer_id=$1 AND x.status='paid' AND (x.kind='heir' OR x.month >= date_trunc('month', coalesce(p.end_on, (SELECT d.died_on FROM deaths d WHERE d.lawyer_id=$1 AND d.status='reported')))) GROUP BY x.pension_id, x.month, x.currency, x.heir_name, x.kind) z WHERE z.amount > 0 ORDER BY z.month`, [id]),
    };
  });
  route(app, "POST", "/lawyers/:id/heirs", "lawyers.edit", async ({ q, u, id, body: b }) => {
    await lawyerOf(q, id); if (!(await deathOf(q, id))) bad("سجّل الوفاة أولاً");
    if ((await q("SELECT 1 FROM heir_cases WHERE lawyer_id=$1 AND status='approved'", [id])).length) throw new HttpError(409, "قرار الورثة معتمد. إضافة وارث بعد الاعتماد تغيّر حصص الباقين، ولا قاعدة معتمدة لها بعد");
    check(b); const cols = ["relation", ...CONTACT, ...ELIGIBLE];
    const [h] = await q(`INSERT INTO heirs(lawyer_id,created_by,national_id_enc,national_id_hash,${cols.join()}) VALUES ($1,$2,$3,$4,${cols.map((_, i) => "$" + (i + 5)).join()}) RETURNING id`, [id, u.id, b.national_id ? encText(b.national_id) : null, b.national_id ? blindIndex(b.national_id) : null, ...cols.map((c) => b[c] ?? null)]);
    await log(q, h.id, u, "إضافة وارث", RELATION[b.relation]); return h;
  }, zHeir);
  route(app, "PATCH", "/heirs/:id", "lawyers.edit", async ({ q, u, id, body: b }) => {
    const [h] = await q("SELECT * FROM heirs WHERE id=$1 FOR UPDATE", [id]); if (!h) return notFound(); if (h.removed_at) bad("هذا الوارث مستبعد من الملف");
    const n = { ...h, ...b }, old = FLAG[h.stop_reason];
    if (old && n.stop_reason !== h.stop_reason && !(old in b)) n[old] = false; // تصحيح: يُلغى أثر السبب السابق
    check(n);
    const changed = ["relation", ...ELIGIBLE].filter((k) => JSON.stringify(n[k] ?? null) !== JSON.stringify(h[k]));
    const [p] = await q("SELECT * FROM pensions WHERE heir_id=$1 FOR UPDATE", [id]), [c] = await q("SELECT status FROM heir_cases WHERE lawyer_id=$1", [h.lawyer_id]);
    if (c?.status === "approved" && changed.length) {
      must(u, "heirs.review"); if (!b.note) bad("اذكر سبب التعديل وسنده");
      if (changed.includes("relation")) bad("لا تتغير صلة وارث بعد اعتماد القرار");
      if (!p) bad("هذا الوارث لم يكن مستحقاً عند اعتماد القرار، ولا قاعدة معتمدة لإدخاله بعده");
    }
    const set = ["relation", ...CONTACT, ...ELIGIBLE].filter((k) => k in n), args: unknown[] = [id, ...set.map((k) => n[k] ?? null)], sql = set.map((k, i) => `${k}=$${i + 2}`);
    if ("national_id" in b) { args.push(b.national_id ? encText(b.national_id) : null, b.national_id ? blindIndex(b.national_id) : null); sql.push(`national_id_enc=$${args.length - 1}`, `national_id_hash=$${args.length}`); }
    await q(`UPDATE heirs SET ${sql.join()} WHERE id=$1`, args);
    if (changed.length || b.note) await log(q, id, u, n.stop_on !== h.stop_on && n.stop_on ? `تغيّر: ${HEIR_STOP[n.stop_reason]} بتاريخ ${n.stop_on}` : "تعديل البيانات", b.note ?? null);
    if (!p || !changed.length || p.status === "cancelled") return { ok: true };
    // آخر استحقاق يعيد المحرّك تحديده، ثم أثره في رواتبه وفي حصص شركائه وأولاده
    const t = heirTerm(n, p.start_on); if (!t.eligible) bad(`بهذه البيانات لا يستحق منذ البداية (${t.reason}) وهذا يخالف القرار المعتمد. سجّل تاريخ التغيّر بدلاً من ذلك`);
    if (t.end_on && n.relation === "spouse" && HALF.includes(n.stop_reason)) {
      const on = nextDay(t.end_on), kids = (await q("SELECT p.heir_id, p.start_on, p.end_on, h.relation FROM pensions p JOIN heirs h ON h.id=p.heir_id WHERE p.lawyer_id=$1 AND p.status <> 'cancelled'", [h.lawyer_id])).filter((r) => isChild(r) && still(r, on)).map((r) => r.heir_id);
      if (kids.length && !n.half_to) bad(NO_CHILDREN); if (n.half_to?.some((k: number) => !kids.includes(k))) bad("بعض من اخترتهم لم يكونوا أولاداً يتقاضون معاشاً بتاريخ القطع");
    }
    let out = { cancelled: 0, adjusted: 0, overpaid: 0 };
    if (t.end_on !== p.end_on) {
      await q("UPDATE pensions SET end_on=$2, end_reason=$3 WHERE id=$1", [p.id, t.end_on, t.end_reason]);
      await notify(q, h.lawyer_id, ["branch"], "heir_term", `استحقاق الوارث ${n.full_name}`, t.end_on ? `آخر يوم استحقاق ${t.end_on}. ${t.end_reason}` : "الاستحقاق مستمر.", `/lawyers/${h.lawyer_id}?tab=heirs`);
      out = await rerate(q, u.id, p.id, [t.end_on, p.end_on].filter(Boolean).sort()[0], t.end_on ? `انتهى استحقاق الوارث: ${t.end_reason}` : "تصحيح آخر يوم استحقاق");
    }
    const m = await recast(q, u, h.lawyer_id, `${n.full_name}: ${b.note}`);
    return { end_on: t.end_on, moved: m.moved, cancelled: out.cancelled + m.cancelled, adjusted: out.adjusted + m.adjusted, overpaid: out.overpaid + m.overpaid };
  }, zHeir.partial().extend({ note: zOpt(1000), ...Object.fromEntries(["student", "disabled", "married", "has_income", "remarried", "dependent"].map((k) => [k, z.boolean().optional()])) }));
  route(app, "POST", "/heirs/:id/remove", "lawyers.edit", async ({ q, u, id, body }) => {
    const [h] = await q("SELECT h.*, c.status c FROM heirs h LEFT JOIN heir_cases c ON c.lawyer_id=h.lawyer_id WHERE h.id=$1", [id]); if (!h) return notFound();
    if (h.c === "approved") throw new HttpError(409, "قرار الورثة معتمد ولا يُستبعد منه وارث"); if (h.removed_at) throw new HttpError(409, "مستبعد مسبقاً");
    await q("UPDATE heirs SET removed_at=now(), removed_note=$2 WHERE id=$1", [id, body.note]); await log(q, id, u, "استبعاد: أُدخل خطأً", body.note);
  }, z.object({ note: zText(500) }));

  // ===== احتساب معاش الورثة واعتماده =====
  route(app, "POST", "/lawyers/:id/heir-case/calculate", "apps.calculate", async ({ q, u, id, body }) => {
    await lawyerOf(q, id); const d = await deathOf(q, id), values = await loadValues(q), warnings: string[] = [], steps: string[] = [];
    if (d?.status !== "confirmed") bad("وثّق الوفاة أولاً");
    const list = await q("SELECT * FROM heirs WHERE lawyer_id=$1 AND removed_at IS NULL ORDER BY id", [id]); if (!list.length) bad("أضف الورثة أولاً");
    if (list.some((h) => h.relation === "spouse" && HALF.includes(h.stop_reason) && !h.half_to) && list.some(isChild)) bad(NO_CHILDREN);
    if ((await q("SELECT 1 FROM aid_grants WHERE lawyer_id=$1 AND kind='lump' AND status <> 'cancelled'", [id])).length) bad(LUMP_DEATH);
    const [own] = await q("SELECT * FROM pensions_v WHERE lawyer_id=$1 AND kind='own' AND status <> 'cancelled'", [id]);
    let base: Basis, label = "معاش ورثة محامٍ متقاعد", input: any = null;
    if (own?.basis) { base = own.basis; steps.push(`يوزَّع معاش المحامي المتقاعد نفسه: ${base.type === "health" ? "تقاعد صحي" : `تقاعد عادي عن ${base.years} سنة`}.`); }
    else {
      input = body.service ?? bad("أدخل مدة ممارسة المورث؛ لا أساس احتساب محفوظاً في ملفه");
      const retired = !!own, original = input.original_type;
      if (retired && !input.service_end) bad("أدخل تاريخ الإحالة على التقاعد"); if (retired && !original) bad("اختر نوع تقاعد المورث");
      const R = computeCase({ type: "heirs", status: retired ? "retired" : "inService", originalType: original, deathDate: d.died_on, deathDuringWork: d.during_work, occupational: input.occupational, heirs: [],
        service: { mode: "dates", start: input.service_start, end: retired ? input.service_end : d.died_on, masterDate: input.master_date, stillTrainee: input.still_trainee, exclusions: input.exclusions } }, values);
      base = { type: retired && original === "ordinary" ? "ordinary" : "health", years: R.years.years, net: R.service.net, occupational: retired ? input.occupational : d.during_work };
      label = R.label; steps.push(...R.service.steps, R.years.text, ...R.baseStart.steps); warnings.push(...R.warnings.filter((w: string) => !w.startsWith("لا يوجد ورثة")));
    }
    const X = heirCaseOf(base, list, d.died_on, values); if (!X.shares.totalShares || !X.rows.some((r) => r.eligible && r.amount > 0)) bad("لا وارث مستحق بالبيانات المدخلة: " + X.rows.map((r) => `${r.name}: ${r.reason}`).join(" "));
    if (own) { const [cur] = await q("SELECT amount::float8 amount FROM pension_amounts WHERE pension_id=$1 AND effective_from <= $2 ORDER BY effective_from DESC, id DESC LIMIT 1", [own.id, X.start]);
      if (cur && cur.amount !== X.monthly) warnings.push(`معاش المورث المحسوب ${X.monthly} يختلف عن راتبه المسجّل ${cur.amount}. تحقق من السبب قبل الاعتماد`); }
    steps.push(`المعاش الشهري الموزَّع: ${X.monthly} ${X.currency} على ${X.shares.totalShares} حصص، منها حصة لخزانة التقاعد. قيمة الحصة ${X.unit}.`);
    const details = { ...X, base, label, input, steps, warnings };
    await q("INSERT INTO heir_cases(lawyer_id,death_id,details,calculated_by) VALUES ($1,$2,$3,$4) ON CONFLICT (lawyer_id) DO UPDATE SET death_id=excluded.death_id, details=excluded.details, calculated_by=excluded.calculated_by, calculated_at=now(), status='calculated'", [id, d.id, JSON.stringify(details), u.id]);
  }, z.object({ service: z.object({ service_start: zDate, service_end: zOptDate, original_type: z.enum(["ordinary", "health"]).nullish(), master_date: zOptDate, still_trainee: zFlag, occupational: zFlag, exclusions: z.array(z.object({ from: zDate, to: zDate, reason: zText(200) })).max(30).default([]) }).nullish() }));
  route(app, "POST", "/lawyers/:id/heir-case/approve", "apps.approve", async ({ q, u, id, body }) => {
    const [c] = await q("SELECT * FROM heir_cases WHERE lawyer_id=$1 FOR UPDATE", [id]); if (!c) return notFound();
    if (c.status === "approved") throw new HttpError(409, "القرار معتمد مسبقاً"); if (c.status === "draft") bad("تغيّرت بيانات الورثة بعد الاحتساب؛ أعد الاحتساب أولاً");
    if (c.calculated_by === u.id) throw new HttpError(403, "لا يجوز أن يعتمد القرار الموظف الذي احتسبه");
    const X = c.details, values = await loadValues(q), ok = X.rows.map((r: any, idx: number) => ({ ...r, idx })).filter((r: any) => r.eligible && r.amount > 0);
    for (const r of ok) {
      const basis: HeirBasis = { type: "heirs", base: X.base, shares: X.shares, idx: r.idx }, amounts = amountsFrom(values, basis, X.start);
      if (amounts[0].amount !== r.amount || amounts[0].currency !== X.currency) throw new HttpError(409, "تغيّرت قيمة المعاش الكامل بعد الاحتساب؛ أعد الاحتساب");
      const [p] = await q("INSERT INTO pensions(lawyer_id,kind,heir_id,start_on,end_on,end_reason,basis) VALUES ($1,'heir',$2,$3,$4,$5,$6) RETURNING id", [id, r.heir_id, X.start, r.end_on, r.end_reason, JSON.stringify(basis)]);
      for (const x of amounts) await q("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,decision_ref,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)", [p.id, x.amount, x.currency, x.from, x.first ? "حصة الوارث المعتمدة" : "تعديل قيمة المعاش الكامل", x.first ? body.decision_number : x.ref, u.id]);
      await log(q, r.heir_id, u, "اعتماد معاش الوارث", `القرار ${body.decision_number}`);
    }
    await recast(q, u, id, `القرار ${body.decision_number}`); // من توقف بين الوفاة والاعتماد
    await q("UPDATE heir_cases SET status='approved', approved_by=$2, approved_at=now(), decision_number=$3, decision_date=$4 WHERE id=$1", [c.id, u.id, body.decision_number, body.decision_date]);
    await notify(q, id, ["branch"], "heirs_approved", "اعتُمد معاش الورثة", `القرار ${body.decision_number}. الاعتماد لا يعني الصرف.`, `/lawyers/${id}?tab=heirs`);
    return { heirs: ok.length };
  }, z.object({ decision_number: zText(60), decision_date: zDate }));

  // ===== المراجعة السنوية للأهلية =====
  route(app, "GET", "/heir-reviews", "staff", async ({ q, query }) => {
    const year = Number(query.year) || Number(today().slice(0, 4)), w = new Where().add("p.kind = ?", "heir").add("p.start_on < make_date(?::int,1,1)", year).add("(p.end_on IS NULL OR p.end_on >= make_date(?::int,1,1))", year).add("l.branch_id = ?::int", query.branch).raw("p.status <> 'cancelled'");
    if (query.state !== "all") w.raw(`${query.state === "done" ? "" : "NOT "}EXISTS (SELECT 1 FROM heir_reviews r WHERE r.heir_id=h.id AND r.year=${Math.trunc(year)})`);
    const pg = paging(query), from = "FROM pensions_v p JOIN heirs h ON h.id=p.heir_id JOIN lawyers l ON l.id=p.lawyer_id JOIN branches b ON b.id=l.branch_id", [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { year, total: n, page: pg.page, size: pg.size, rows: await q(`SELECT h.id, h.full_name, h.relation, h.birth_date, h.student, p.lawyer_id, l.full_name lawyer, l.bar_number, b.name branch, p.status, p.end_on, (SELECT r.reviewed_at FROM heir_reviews r WHERE r.heir_id=h.id AND r.year=${Math.trunc(year)}) reviewed_at ${from} ${w.sql} ORDER BY b.id, l.full_name, h.id ${pg.sql}`, w.args) };
  });
  route(app, "POST", "/heirs/:id/review", "heirs.review", async ({ q, u, id, body }) => {
    const [p] = await q("SELECT * FROM pensions WHERE heir_id=$1", [id]); if (!p) return notFound();
    if (`${body.year}-01-01` <= p.start_on || (p.end_on && p.end_on < `${body.year}-01-01`) || body.year > Number(today().slice(0, 4)) + 1) bad("هذه السنة خارج مدة المراجعة لهذا الوارث");
    await q("INSERT INTO heir_reviews(heir_id,year,note,reviewed_by) VALUES ($1,$2,$3,$4)", [id, body.year, body.note, u.id]); await log(q, id, u, `ثبتت الأهلية لعام ${body.year}`, body.note);
  }, z.object({ year: z.coerce.number().int().min(2000).max(2200), note: zText(500) }));

  // ===== طريقة الصرف =====
  route(app, "GET", "/pensions/:id/payout", "staff", async ({ q, u, id }) => {
    if (!(await q("SELECT 1 FROM pensions WHERE id=$1", [id])).length) notFound(); const full = can(u, "payout.edit") || can(u, "payroll.list");
    return (await q("SELECT m.*, u.full_name created_by_name FROM payout_methods m JOIN users u ON u.id=m.created_by WHERE pension_id=$1 ORDER BY m.id DESC", [id])).map(({ account_enc, ...m }) => ({ ...m, account: full && account_enc ? decText(account_enc) : null }));
  });
  route(app, "POST", "/pensions/:id/payout", "payout.edit", async ({ q, u, id, body: b }) => {
    const [p] = await q("SELECT * FROM pensions WHERE id=$1", [id]); if (!p) return notFound(); if (p.status === "cancelled") bad("الراتب ملغى");
    if (b.method === "bank" && !b.provider) bad("اسم المصرف مطلوب"); if (b.method === "bank" && !b.account) bad("رقم الحساب مطلوب"); if (["post", "other"].includes(b.method) && !b.provider) bad("اسم الجهة مطلوب");
    const account = b.account ?? null;
    const [m] = await q("INSERT INTO payout_methods(pension_id,method,provider,recipient,account_enc,account_last4,note,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id", [id, b.method, b.provider ?? null, b.recipient ?? null, account ? encText(account) : null, account ? account.slice(-4) : null, b.note ?? null, u.id]);
    // المدرج في قائمة يبقى على الطريقة التي أُدرج بها
    const [{ n }] = await q("SELECT count(*)::int n FROM payments WHERE pension_id=$1 AND status='listed'", [id]);
    await notify(q, p.lawyer_id, ["lawyer", "branch"], "payout_changed", "تغيّرت طريقة صرف الراتب", `${PAYOUT[b.method]}${b.provider ? ` — ${b.provider}` : ""}. إن لم تطلب ذلك فراجع الفرع فوراً.`, `/lawyers/${p.lawyer_id}`);
    return { ...m, listed: n };
  }, z.object({ method: z.enum(keys(PAYOUT)), provider: zOpt(100), recipient: zOpt(150), account: z.preprocess((v) => (typeof v === "string" ? v.replace(/[\s-]/g, "") || null : v), z.string().regex(/^[A-Za-z0-9]{4,40}$/, "رقم الحساب: أرقام وأحرف لاتينية فقط").nullish()), note: zOpt(500) }));
}
