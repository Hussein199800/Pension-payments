import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bad, HttpError, notFound, type Q } from "./db.ts";
import { notify, paging, route, Where, zDate, zId, zOpt, zOptDate, zText } from "./http.ts";
import { deathAid, loadAidValues, netOf, retirementAid } from "./calc.ts";
import { AID_RELATION, PAYOUT } from "./labels.ts";
import { today } from "./payroll.ts";

const PRIMARY = ["spouse", "son", "daughter", "father", "mother"], keys = (o: object) => Object.keys(o) as [string, ...string[]];
// حالة العرض: قرار معتمد صُرف كله أو بعضه أو لم يُصرف منه شيء
const STATUS = "CASE WHEN g.status <> 'approved' THEN g.status WHEN NOT EXISTS (SELECT 1 FROM aid_payees p WHERE p.grant_id=g.id AND p.status='due') THEN 'paid' WHEN EXISTS (SELECT 1 FROM aid_payees p WHERE p.grant_id=g.id AND p.status='paid') THEN 'part' ELSE 'approved' END";
const zCalc = z.object({
  requested: z.boolean().default(false), join_date: zDate, retired_on: zOptDate, type: z.enum(["ordinary", "health"]).nullish(),
  registration_date: zOptDate, re_registration: z.boolean().default(false), prior_years: z.coerce.number().int().min(0).max(60).default(0),
  received_half: z.boolean().nullish(), received_ref: zOpt(200), designated: z.array(zId).default([]),
  service: z.object({ service_start: zDate, service_end: zDate, master_date: zOptDate, still_trainee: z.boolean().default(false), exclusions: z.array(z.object({ from: zDate, to: zDate, reason: zText(200) })).max(30).default([]) }).nullish(),
});

export const LUMP_DEATH = "أُحيل على التقاعد بتعويض لمرة واحدة (المادة 19). لا قاعدة معتمدة بعد لحقوق أسرته بعد وفاته؛ راجع المختص";

/** ما يعرفه النظام عن الملف: يُعرض للموظف ويُستعمل نفسه عند الاحتساب. */
async function context(q: Q, id: number) {
  const [l] = await q("SELECT id, full_name, birth_date, enrolled_on, master_on, retired_on FROM lawyers WHERE id=$1", [id]); if (!l) return notFound();
  const [own] = await q("SELECT basis, start_on, status FROM pensions WHERE lawyer_id=$1 AND kind='own'", [id]);
  const [a] = await q("SELECT calc_type, calc_details FROM applications WHERE lawyer_id=$1 AND status IN ('calculated','approved','completed') ORDER BY id DESC LIMIT 1", [id]);
  const [c] = await q("SELECT details FROM heir_cases WHERE lawyer_id=$1 AND status <> 'draft'", [id]);
  const [death] = await q("SELECT died_on, status FROM deaths WHERE lawyer_id=$1 AND status <> 'rejected'", [id]);
  const grants = await q(`SELECT g.*, ${STATUS} display_status, c.full_name calculated_by_name, a.full_name approved_by_name, x.full_name cancelled_by_name FROM aid_grants g JOIN users c ON c.id=g.calculated_by LEFT JOIN users a ON a.id=g.approved_by LEFT JOIN users x ON x.id=g.cancelled_by WHERE g.lawyer_id=$1 ORDER BY g.id DESC`, [id]);
  const payees = await q("SELECT p.*, u.full_name paid_by_name FROM aid_payees p JOIN aid_grants g ON g.id=p.grant_id LEFT JOIN users u ON u.id=p.paid_by WHERE g.lawyer_id=$1 ORDER BY p.id", [id]);
  const base = own?.basis ?? (a ? { type: a.calc_type === "lump" ? "ordinary" : a.calc_type, net: a.calc_details.net } : c?.details.base ?? null);
  return {
    lawyer: l, death: death ?? null, retired: !!own && own.status !== "cancelled", base: base ? { type: base.type as string, net: base.net } : null, original_type: (own?.basis ?? (a && { type: a.calc_type === "lump" ? "ordinary" : a.calc_type }))?.type ?? null,
    grants: grants.map((g) => ({ ...g, payees: payees.filter((p) => p.grant_id === g.id) })),
    designations: await q("SELECT d.*, u.full_name created_by_name, r.full_name revoked_by_name FROM aid_designations d JOIN users u ON u.id=d.created_by LEFT JOIN users r ON r.id=d.revoked_by WHERE d.lawyer_id=$1 ORDER BY d.id", [id]),
    heirs: await q("SELECT id, full_name, relation FROM heirs WHERE lawyer_id=$1 AND removed_at IS NULL ORDER BY id", [id]),
  };
}

export async function aids(app: FastifyInstance) {
  route(app, "GET", "/aids", "staff", async ({ q, query }) => {
    const w = new Where().add("g.kind = ?", query.kind).add("l.branch_id = ?::int", query.branch).add(`${STATUS} = ?`, query.status); if (!query.status) w.raw("g.status <> 'cancelled'");
    for (const word of String(query.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("(ar_norm(l.full_name) LIKE '%'||ar_norm(?)||'%' OR l.bar_number LIKE '%'||ar_norm(?)||'%')", word.replace(/[%_\\]/g, "\\$&"));
    const pg = paging(query), from = "FROM aid_grants g JOIN lawyers l ON l.id=g.lawyer_id JOIN branches b ON b.id=l.branch_id", [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT g.id, g.lawyer_id, g.kind, g.amount, g.currency, g.decision_number, g.calculated_at, ${STATUS} status, l.full_name, l.bar_number, b.name branch, (SELECT count(*)::int FROM aid_payees p WHERE p.grant_id=g.id) payees, (SELECT count(*)::int FROM aid_payees p WHERE p.grant_id=g.id AND p.status='paid') paid ${from} ${w.sql} ORDER BY g.id DESC ${pg.sql}`, w.args) };
  });
  route(app, "GET", "/lawyers/:id/aids", "staff", ({ q, id }) => context(q, id));

  // ===== كتاب التخصيص =====
  route(app, "POST", "/lawyers/:id/designations", "lawyers.edit", async ({ q, u, id, body: b }) => {
    const x = await context(q, id); if (b.letter_date > today()) bad("تاريخ الكتاب في المستقبل");
    if (x.death && b.letter_date > x.death.died_on) bad("الكتاب مؤرخ بعد الوفاة");
    return (await q("INSERT INTO aid_designations(lawyer_id,full_name,relation,letter_ref,letter_date,created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [id, b.full_name, b.relation, b.letter_ref, b.letter_date, u.id]))[0];
  }, z.object({ full_name: zText(150), relation: z.enum(keys(AID_RELATION)), letter_ref: zText(120), letter_date: zDate }));
  route(app, "POST", "/designations/:id/revoke", "lawyers.edit", async ({ q, u, id, body }) => {
    const [d] = await q("SELECT * FROM aid_designations WHERE id=$1 FOR UPDATE", [id]); if (!d) return notFound(); if (d.revoked_at) throw new HttpError(409, "ملغى مسبقاً");
    await q("UPDATE aid_designations SET revoked_note=$2, revoked_by=$3, revoked_at=now() WHERE id=$1", [id, body.note, u.id]);
  }, z.object({ note: zText(500) }));

  // ===== الاحتساب ثم الاعتماد ثم الصرف =====
  const calculate = (kind: "retirement" | "death") => route(app, "POST", `/lawyers/:id/aids/${kind}`, "apps.calculate", async ({ q, u, id, body: b }) => {
    const x = await context(q, id), values = await loadAidValues(q), live = x.grants.find((g) => g.kind === kind && g.status !== "cancelled"), prev = x.grants.find((g) => g.kind === "retirement" && g.status !== "cancelled"), warnings: string[] = [];
    if (!values.length) bad("لم تُدخل قيمة المعونة بعد. أضفها مع سندها من الإعدادات أولاً");
    if (live?.status === "approved") throw new HttpError(409, "المعونة معتمدة مسبقاً");
    const s = b.service ? netOf(b.service) : null, net = s?.net ?? x.base?.net ?? bad("أدخل مدة ممارسة المحامي؛ لا أساس احتساب محفوظاً في ملفه");
    const c = { joinDate: b.join_date, birthDate: x.lawyer.birth_date, registrationDecisionDate: b.registration_date, reRegistration: b.re_registration, priorPracticeYears: b.prior_years };
    if (!c.birthDate) { if (kind === "retirement") bad("تاريخ الميلاد مطلوب في الملف: سن المحامي شرط في المعونة"); warnings.push("لا تاريخ ميلاد في الملف، فلم يُتحقق من عمره عند القيد (الحد 45 سنة)."); }
    let r: { amount: number; steps: string[]; currency: string; full_value: number }, payees: { heir_id: number | null; full_name: string; relation: string | null; amount: number }[];
    if (kind === "retirement") {
      if (x.death) bad("على الملف وفاة؛ تُحتسب معونة الوفاة لأسرته");
      if (!b.requested) bad("لا تُصرف معونة التقاعد إلا إذا أبدى المحامي رغبته بها في طلب الإحالة");
      const type = b.type ?? x.original_type ?? bad("اختر نوع التقاعد"), on = b.retired_on ?? x.lawyer.retired_on ?? bad("أدخل تاريخ الإحالة على التقاعد");
      const R = retirementAid({ ...c, type, retirementDate: on }, net, values); r = R; if (!(r.amount > 0)) bad("لا معونة مستحقة: " + r.steps.at(-1));
      if (R.post) warnings.push("لمن انتسب بعد 2014-02-04 يصرف النظام نصف المعونة عند التقاعد ونصفها للأسرة عند الوفاة، وفق جواب المختص في 2026-11-19. ملف شرح المعونة يذكر الاستفادة من كاملها عند التقاعد.");
      payees = [{ heir_id: null, full_name: x.lawyer.full_name, relation: null, amount: r.amount }];
    } else {
      if (x.death?.status !== "confirmed") bad("وثّق الوفاة أولاً");
      if (x.grants.some((g) => g.kind === "lump" && g.status !== "cancelled")) bad(LUMP_DEATH);
      if (prev && prev.display_status !== "paid") bad("لمعونة تقاعده قرار لم يُصرف. إن قبضها قبل وفاته فأكّد الصرف، وإلا فألغِ القرار");
      const status = x.retired ? "retired" as const : "inService" as const, received = prev ? true : x.retired ? b.received_half ?? bad("حدّد هل قبض نصف المعونة عند تقاعده") : false;
      if (received && !prev && !b.received_ref) bad("اذكر سند قبضه نصف المعونة");
      const letters = x.designations.filter((d) => !d.revoked_at), main = letters.filter((d) => PRIMARY.includes(d.relation)), rest = letters.filter((d) => !PRIMARY.includes(d.relation));
      for (const h of b.designated) { const k = x.heirs.find((y) => y.id === h) ?? bad("المخصَّص له ليس من ورثة هذا الملف"); if (!main.some((d) => d.relation === k.relation)) bad(`لا كتاب تخصيص مسجّلاً باسم ${k.full_name}`); }
      if (main.length && !b.designated.length) bad(`في الملف كتاب تخصيص لـ${main.map((d) => d.full_name).join("، ")}. اختره من قائمة الورثة، أو ألغِ الكتاب إن لم يعد نافذاً`);
      const list = [...x.heirs.filter((h) => PRIMARY.includes(h.relation)).map((h) => ({ heir_id: h.id as number, name: h.full_name as string, relation: h.relation as string, designated: b.designated.includes(h.id) })), ...rest.map((d) => ({ heir_id: null, name: d.full_name as string, relation: d.relation as string, designated: true }))];
      const D = deathAid({ ...c, deathDate: x.death!.died_on, status, originalType: x.original_type ?? b.type ?? "ordinary", receivedHalf: received }, net, list, values); r = D;
      if (!D.payees.length || !(r.amount > 0)) bad("لا معونة مستحقة: " + r.steps.at(-1));
      payees = D.payees.map((p) => ({ heir_id: list[p.idx].heir_id, full_name: list[p.idx].name, relation: list[p.idx].relation, amount: p.amount }));
      const left = Math.round((r.amount - payees.reduce((a, p) => a + p.amount, 0)) * 100) / 100; if (left > 0) warnings.push(`يبقى ${left} ${r.currency} من إهمال الكسور عند القسمة.`);
    }
    const details = { input: b, steps: [...(s?.steps ?? []), ...r.steps], warnings: [...warnings, ...(s?.warnings ?? [])], full_value: r.full_value, net, payees };
    if (live) await q("UPDATE aid_grants SET amount=$2, currency=$3, details=$4, calculated_by=$5, calculated_at=now() WHERE id=$1", [live.id, r.amount, r.currency, JSON.stringify(details), u.id]);
    else await q("INSERT INTO aid_grants(lawyer_id,kind,amount,currency,details,calculated_by) VALUES ($1,$2,$3,$4,$5,$6)", [id, kind, r.amount, r.currency, JSON.stringify(details), u.id]);
    return { amount: r.amount };
  }, zCalc);
  calculate("retirement"); calculate("death");
  const lock = async (q: Q, id: number) => (await q("SELECT * FROM aid_grants WHERE id=$1 FOR UPDATE", [id]))[0] ?? notFound();
  route(app, "POST", "/aids/:id/approve", "apps.approve", async ({ q, u, id, body }) => {
    const g = await lock(q, id); if (g.status !== "calculated") throw new HttpError(409, "المعونة ليست بانتظار الاعتماد"); if (g.calculated_by === u.id) throw new HttpError(403, "لا يجوز أن يعتمد المعونة الموظف الذي احتسبها");
    // قد يتغيّر الملف بين الاحتساب والاعتماد: وفاة، أو وارث أُضيف، أو كتاب تخصيص
    const x = await context(q, g.lawyer_id), stale = g.kind === "retirement" ? !!x.death : (await q("SELECT 1 FROM heir_events e JOIN heirs h ON h.id=e.heir_id WHERE h.lawyer_id=$1 AND e.at > $2 AND e.action NOT LIKE 'اعتماد%' UNION ALL SELECT 1 FROM aid_designations WHERE lawyer_id=$1 AND (created_at > $2 OR revoked_at > $2) LIMIT 1", [g.lawyer_id, g.calculated_at])).length > 0;
    if (stale) throw new HttpError(409, g.kind === "retirement" ? "على الملف وفاة؛ ألغِ هذه المعونة" : "تغيّرت بيانات الورثة أو كتاب التخصيص بعد الاحتساب؛ أعد الاحتساب");
    await q("UPDATE aid_grants SET status='approved', approved_by=$2, approved_at=now(), decision_number=$3, decision_date=$4 WHERE id=$1", [id, u.id, body.decision_number, body.decision_date]);
    for (const p of g.details.payees) await q("INSERT INTO aid_payees(grant_id,heir_id,full_name,relation,amount) VALUES ($1,$2,$3,$4,$5)", [id, p.heir_id, p.full_name, p.relation, p.amount]);
    await notify(q, g.lawyer_id, g.kind !== "death" ? ["lawyer", "branch"] : ["branch"], "aid_approved", g.kind === "retirement" ? "اعتُمدت معونة التقاعد" : "اعتُمدت معونة الوفاة", `القرار ${body.decision_number}. الاعتماد لا يعني الصرف.`, `/lawyers/${g.lawyer_id}?tab=aids`);
  }, z.object({ decision_number: zText(60), decision_date: zDate }));
  route(app, "POST", "/aids/:id/cancel", "apps.approve", async ({ q, u, id, body }) => {
    const g = await lock(q, id); if (g.status === "cancelled") throw new HttpError(409, "ملغاة مسبقاً"); if ((await q("SELECT 1 FROM aid_payees WHERE grant_id=$1 AND status='paid'", [id])).length) throw new HttpError(409, "صُرف من هذه المعونة، فلا تُلغى");
    await q("UPDATE aid_grants SET status='cancelled', cancelled_by=$2, cancelled_at=now(), cancel_note=$3 WHERE id=$1", [id, u.id, body.note]); await q("UPDATE aid_payees SET status='cancelled' WHERE grant_id=$1", [id]);
    if (g.status === "approved") await notify(q, g.lawyer_id, g.kind !== "death" ? ["lawyer", "branch"] : ["branch"], "aid_cancelled", g.kind === "lump" ? "أُلغي قرار التعويض" : "أُلغي قرار المعونة", body.note, `/lawyers/${g.lawyer_id}?tab=aids`);
  }, z.object({ note: zText(500) }));
  route(app, "POST", "/aid-payees/:id/pay", "payroll.confirm", async ({ q, u, id, body: b }) => {
    const [p] = await q("SELECT p.*, g.kind, g.lawyer_id, g.status g_status, g.decision_date, g.currency, d.died_on FROM aid_payees p JOIN aid_grants g ON g.id=p.grant_id LEFT JOIN deaths d ON d.lawyer_id=g.lawyer_id AND d.status <> 'rejected' WHERE p.id=$1 FOR UPDATE OF p", [id]); if (!p) return notFound();
    if (p.status !== "due" || p.g_status !== "approved") throw new HttpError(409, "هذا المبلغ ليس بانتظار الصرف");
    if (b.paid_on > today()) bad("تاريخ الصرف لا يمكن أن يكون في المستقبل"); if (b.paid_on < p.decision_date) bad("تاريخ الصرف يسبق تاريخ القرار");
    if (p.kind === "lump" && p.died_on && b.paid_on > p.died_on) throw new HttpError(409, "توفي صاحب التعويض قبل هذا التاريخ، ولا قاعدة معتمدة بعد لمن يُصرف؛ راجع المختص");
    if (p.kind === "retirement" && p.died_on && b.paid_on > p.died_on) throw new HttpError(409, "توفي صاحب المعونة قبل هذا التاريخ. ألغِ القرار واحتسب معونة الوفاة لأسرته");
    await q("UPDATE aid_payees SET status='paid', method=$2, paid_on=$3, paid_ref=$4, paid_by=$5, paid_recorded_at=now() WHERE id=$1", [id, b.method, b.paid_on, b.paid_ref, u.id]);
    await notify(q, p.lawyer_id, p.kind !== "death" ? ["lawyer", "branch"] : ["branch"], "aid_paid", p.kind === "lump" ? "صُرف التعويض" : p.kind === "retirement" ? "صُرفت معونة التقاعد" : `صُرفت معونة الوفاة: ${p.full_name}`, `تم الصرف بتاريخ ${b.paid_on}. المرجع: ${b.paid_ref}.`, `/lawyers/${p.lawyer_id}?tab=aids`);
  }, z.object({ method: z.enum(keys(PAYOUT)), paid_on: zDate, paid_ref: zText(120) }));
}
