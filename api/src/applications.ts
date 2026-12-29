import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bad, HttpError, notFound, type Q } from "./db.ts";
import { requestDocs } from "./files.ts";
import { can, must, notify, paging, route, Where, zDate, zId, zOpt, zOptDate, zText, type User } from "./http.ts";
import { ageAt, amountsFrom, computeCase, loadValues, lumpSum, type Basis } from "./calc.ts";
import { legalChecks } from "./legal.ts";
import { today } from "./payroll.ts";
import { esc, sendPdf, sheet } from "./reports.ts";
import { APP_STATUS, HOLDER } from "./labels.ts";
import type { Permission } from "./permissions.ts";

type Action = { from: string[]; to: string; perm: Permission; label: string };
export const ACTIONS: Record<string, Action> = {
  review: { from: ["registered"], to: "initial_review", perm: "apps.create", label: "بدء التدقيق الأولي" },
  send: { from: ["initial_review", "returned"], to: "sent", perm: "apps.create", label: "إرسال إلى المركزية" },
  receive: { from: ["sent"], to: "received", perm: "apps.process", label: "تسجيل الاستلام" },
  study: { from: ["received"], to: "under_study", perm: "apps.process", label: "بدء الدراسة" },
  return: { from: ["received", "under_study", "calculated"], to: "returned", perm: "apps.process", label: "إعادة لاستكمال النواقص" },
  calculate: { from: ["under_study", "calculated"], to: "calculated", perm: "apps.calculate", label: "احتساب الراتب" },
  approve: { from: ["calculated"], to: "approved", perm: "apps.approve", label: "اعتماد القرار" },
  entitle: { from: ["approved"], to: "completed", perm: "apps.approve", label: "تسجيل بدء الاستحقاق" },
  reject: { from: ["received", "under_study", "calculated"], to: "rejected", perm: "apps.approve", label: "رفض الطلب" },
};
const zAction = z.object({
  action: z.enum(Object.keys(ACTIONS) as [string, ...string[]]), note: zOpt(2000), types: z.array(zId).default([]),
  calc: z.object({
    type: z.enum(["ordinary", "health", "lump"]), service_start: zDate, service_end: zDate, master_date: zOptDate, still_trainee: z.boolean().default(false),
    exclusions: z.array(z.object({ from: zDate, to: zDate, reason: zText(200) })).max(30).default([]),
    review_date: zOptDate, appeal_waived: z.boolean().default(false), medical_date: zOptDate, occupational: z.boolean().default(false),
  }).nullish(),
  decision_number: zOpt(60), decision_date: zOptDate, entitlement_start: zOptDate, due_on: zOptDate,
});

export const missingDocs = (q: Q, lawyerId: number, accepted: boolean) => q<{ id: number; name: string }>(
  `SELECT id, name FROM document_types t WHERE active AND required_for_application AND NOT EXISTS (SELECT 1 FROM documents d WHERE d.lawyer_id=$1 AND d.heir_id IS NULL AND d.type_id=t.id AND d.status ${accepted ? "= 'accepted'" : "<> 'rejected'"}) ORDER BY id`, [lawyerId]);

/** المدخلات تمر إلى محرّك الحساب نفسه المستخدم في «حاسبة المحامي»؛ لا معادلات هنا. */
async function calculate(q: Q, a: any, b: z.infer<typeof zAction>) {
  const c = b.calc ?? bad("أدخل بيانات الاحتساب");
  const [l] = await q("SELECT birth_date FROM lawyers WHERE id=$1", [a.lawyer_id]);
  if (c.type === "lump") {
    const X = lumpSum(c, l.birth_date, c.service_end, await loadValues(q));
    return { years: X.years, amount: X.amount, currency: X.currency, start: null,
      details: { input: c, label: "تعويض لمرة واحدة", net: X.net, service_steps: X.steps, years_text: X.text, steps: [], legal: legalChecks("lump", X.net, ageAt(l.birth_date, c.service_end)), warnings: X.warnings, full_value: X.full, suggested_start: null } };
  }
  const R = computeCase({ type: c.type, birthDate: l.birth_date, retirementDate: c.service_end, medicalDate: c.medical_date, occupational: c.occupational, reviewDate: c.review_date, appealWaived: c.appeal_waived,
    service: { mode: "dates", start: c.service_start, end: c.service_end, masterDate: c.master_date, stillTrainee: c.still_trainee, exclusions: c.exclusions } }, await loadValues(q));
  if (c.type === "ordinary" && R.service.net.y < 15 && (ageAt(l.birth_date, c.service_end) ?? 0) >= 60) bad("أتم الستين ولم يكمل 15 سنة ممارسة، فيستحق تعويضاً لمرة واحدة لا معاشاً شهرياً (المادة 19). اختر نوع «تعويض لمرة واحدة»");
  const amount = Number(R.baseStart.amount); if (!(amount > 0)) bad("ناتج الاحتساب صفر؛ راجع المدد المدخلة");
  return { years: R.years.years, amount, currency: R.currency, start: R.startDate,
    details: { input: c, label: R.label, net: R.service.net, service_steps: R.service.steps, years_text: R.years.text, category: R.baseStart.category, steps: R.baseStart.steps, basis: R.basis, legal: legalChecks(c.type, R.service.net, ageAt(l.birth_date, c.service_end)), warnings: R.warnings, full_value: R.Pstart, suggested_start: R.startDate } };
}

async function act(q: Q, u: User, id: number, b: z.infer<typeof zAction>) {
  const [a] = await q("SELECT * FROM applications WHERE id=$1 FOR UPDATE", [id]);
  if (!a) return notFound();
  const d = ACTIONS[b.action]; must(u, d.perm);
  if (!d.from.includes(a.status)) throw new HttpError(409, `لا يمكن تنفيذ «${d.label}» والطلب في حالة «${APP_STATUS[a.status]}»`);
  if (b.action !== "reject" && (await q("SELECT 1 FROM deaths WHERE lawyer_id=$1 AND status='confirmed'", [a.lawyer_id])).length) throw new HttpError(409, "سُجّلت وفاة المحامي؛ يُتابع الملف من قسم الورثة");
  const set: Record<string, unknown> = {}; let note = b.note ?? null;
  const link = `/applications/${id}`;
  const tell = (to: any[], ev: string, t: string, m: string) => notify(q, a.lawyer_id, to, ev, t, m, link);

  if (b.action === "send") {
    const m = await missingDocs(q, a.lawyer_id, false);
    if (m.length) bad("وثائق إلزامية ناقصة: " + m.map((x) => x.name).join("، "));
    await tell(["lawyer", "central"], "app_sent", "أُرسل الطلب إلى المركزية", `الطلب ${a.number} في طريقه إلى المراجعة لدى النقابة المركزية.`);
  }
  if (b.action === "return") {
    if (!note) bad("اذكر النواقص المطلوبة");
    const week = new Date(Date.parse(today() + "T00:00:00Z") + 7 * 864e5).toISOString().slice(0, 10);
    if (b.due_on && b.due_on < week) bad("مهلة الاستكمال لا تقل عن أسبوع (المادة 37 من القانون 31 لعام 2010)");
    await requestDocs(q, u, a.lawyer_id, b.types, note, id, null, null, b.due_on ?? null);
    if (b.due_on) note += ` — المهلة حتى ${b.due_on}`;
    await q("INSERT INTO messages(lawyer_id,application_id,from_side,kind,body,sender_id) VALUES ($1,$2,'central','completion_request',$3,$4)", [a.lawyer_id, id, note, u.id]);
    await tell(["lawyer", "branch"], "app_returned", "الطلب يحتاج إلى استكمال وثائق", note!);
  }
  if (b.action === "calculate") {
    const m = await missingDocs(q, a.lawyer_id, true);
    if (m.length) bad("لا يمكن الاحتساب قبل قبول الوثائق الإلزامية: " + m.map((x) => x.name).join("، "));
    const c = await calculate(q, a, b);
    Object.assign(set, { calc_type: b.calc!.type, calc_years: c.years, calc_amount: c.amount, calc_currency: c.currency, calc_details: JSON.stringify(c.details), calculated_by: u.id });
    note = `القيمة المحتسبة: ${c.amount} ${c.currency}` + (note ? ` — ${note}` : "");
  }
  if (b.action === "approve") {
    if (a.calculated_by === u.id) throw new HttpError(403, "لا يجوز أن يعتمد القرار الموظف الذي احتسب الراتب");
    if (!b.decision_number || !b.decision_date) bad("رقم القرار وتاريخه مطلوبان");
    Object.assign(set, { approved_by: u.id, decision_number: b.decision_number, decision_date: b.decision_date });
    await tell(["lawyer", "branch"], "pension_approved", "اعتُمد قرار التقاعد", `صدر القرار رقم ${b.decision_number}. الاعتماد لا يعني الصرف؛ سيصلك إشعار مستقل عند كل صرف فعلي.`);
  }
  if (b.action === "entitle") {
    if (!b.entitlement_start) bad("تاريخ بدء الاستحقاق مطلوب");
    set.entitlement_start = b.entitlement_start;
    const i = a.calc_details.input;
    await q("UPDATE lawyers SET decision_number=$2, decision_date=$3, enrolled_on=$4, master_on=coalesce($5,master_on), retired_on=$6, updated_at=now() WHERE id=$1", [a.lawyer_id, a.decision_number, a.decision_date, i.service_start, i.master_date ?? null, i.service_end]);
    if (a.calc_type === "lump") {
      // دفعة واحدة بلا معاش شهري: القرار معتمد أصلاً، ويبقى تأكيد الصرف وحده
      const [g] = await q("INSERT INTO aid_grants(lawyer_id,kind,status,amount,currency,details,calculated_by,approved_by,approved_at,decision_number,decision_date) VALUES ($1,'lump','approved',$2,$3,$4,$5,$6,now(),$7,$8) RETURNING id",
        [a.lawyer_id, a.calc_amount, a.calc_currency, JSON.stringify({ steps: [...a.calc_details.service_steps, a.calc_details.years_text], warnings: a.calc_details.warnings, full_value: a.calc_details.full_value, net: a.calc_details.net }), a.calculated_by, a.approved_by, a.decision_number, a.decision_date]);
      await q("INSERT INTO aid_payees(grant_id,full_name,amount) SELECT $1, full_name, $3 FROM lawyers WHERE id=$2", [g.id, a.lawyer_id, a.calc_amount]);
      await tell(["lawyer", "branch"], "entitlement", "سُجّل استحقاق التعويض", "تعويض يُصرف مرة واحدة. سيصلك إشعار عند الصرف الفعلي.");
    } else {
    const basis: Basis = { type: a.calc_type, years: a.calc_years, net: a.calc_details.net, occupational: a.calc_details.input.occupational };
    const [p] = await q("INSERT INTO pensions(lawyer_id,application_id,start_on,basis) VALUES ($1,$2,$3,$4) RETURNING id", [a.lawyer_id, id, b.entitlement_start, JSON.stringify(basis)]);
    // قيمة البدء ثم كل زيادة عامة لاحقة، كما يفعل جدول الاستحقاق في الحاسبة
    for (const x of amountsFrom(await loadValues(q), basis, b.entitlement_start!))
      await q("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,decision_ref,created_by) VALUES ($1,$2,$3,$4,$5,$6,$7)", [p.id, x.amount, x.currency, x.from, x.first ? "القيمة المعتمدة عند التقاعد" : "تعديل قيمة المعاش الكامل", x.first ? a.decision_number : x.ref, u.id]);
    await tell(["lawyer", "branch"], "entitlement", "سُجّل بدء استحقاق الراتب", `يبدأ استحقاق راتبك التقاعدي بتاريخ ${b.entitlement_start}.`);
    }
  }
  if (b.action === "reject") {
    if (!note) bad("سبب الرفض مطلوب");
    await tell(["lawyer", "branch"], "app_rejected", "رُفض طلب التقاعد", note!);
  }
  if (b.action === "receive") await tell(["lawyer", "branch"], "app_received", "استلمت المركزية الطلب", `الطلب ${a.number} مسجّل لدى النقابة المركزية.`);
  const k = Object.keys(set);
  await q(`UPDATE applications SET status=$2, status_since=now()${k.map((c, i) => `, ${c}=$${i + 3}`).join("")} WHERE id=$1`, [id, d.to, ...Object.values(set)]);
  await q("INSERT INTO application_events(application_id,actor_id,action,from_status,to_status,note) VALUES ($1,$2,$3,$4,$5,$6)", [id, u.id, d.label, a.status, d.to, note]);
}

export async function applications(app: FastifyInstance) {
  route(app, "GET", "/applications", "staff", async ({ q, u, query }) => {
    const w = new Where();
    for (const word of String(query.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("(ar_norm(l.full_name) LIKE '%'||ar_norm(?)||'%' OR l.bar_number LIKE '%'||ar_norm(?)||'%' OR a.number ILIKE '%'||?||'%')", word.replace(/[%_\\]/g, "\\$&"));
    w.add("l.branch_id = ?::int", query.branch);
    if (query.status) w.add("a.status::text = ANY(?)", String(query.status).split(","));
    if (query.mine) w.add("a.status::text = ANY(?)", Object.keys(HOLDER).filter((s) => HOLDER[s] === (u.role === "branch" ? "branch" : "central")));
    const pg = paging(query), from = "FROM applications a JOIN lawyers l ON l.id=a.lawyer_id JOIN branches b ON b.id=l.branch_id";
    const [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    const rows = await q(`SELECT a.id, a.number, a.status, a.submitted_on, a.status_since, l.full_name, l.bar_number, l.id lawyer_id, b.name branch,
      (SELECT action FROM application_events e WHERE e.application_id=a.id ORDER BY e.id DESC LIMIT 1) last_action ${from} ${w.sql} ORDER BY a.status_since DESC, a.id DESC ${pg.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: rows.map((r) => ({ ...r, holder: HOLDER[r.status] })) };
  });
  route(app, "POST", "/applications", "apps.create", async ({ q, u, body }) => {
    if (!(await q("SELECT 1 FROM lawyers WHERE id=$1", [body.lawyer_id])).length) notFound();
    if ((await q("SELECT 1 FROM pensions WHERE lawyer_id=$1", [body.lawyer_id])).length) bad("لهذا المحامي راتب تقاعدي مسجّل مسبقاً");
    if ((await q("SELECT 1 FROM deaths WHERE lawyer_id=$1 AND status <> 'rejected'", [body.lawyer_id])).length) bad("على هذا الملف بلاغ وفاة؛ يُتابع من قسم الورثة");
    const [a] = await q("INSERT INTO applications(lawyer_id,submitted_on,notes,created_by) VALUES ($1,$2,$3,$4) RETURNING id, number", [body.lawyer_id, body.submitted_on, body.notes ?? null, u.id]);
    await q("INSERT INTO application_events(application_id,actor_id,action,to_status,note) VALUES ($1,$2,'تسجيل الطلب','registered',$3)", [a.id, u.id, body.notes ?? null]);
    await notify(q, body.lawyer_id, ["lawyer", "branch", "central"], "app_registered", "سُجّل طلب التقاعد", `رقم الطلب الإلكتروني: ${a.number}`, `/applications/${a.id}`);
    return a;
  }, z.object({ lawyer_id: zId, submitted_on: zDate, notes: zOpt(2000) }));
  route(app, "GET", "/applications/:id", "staff", async ({ q, u, id }) => {
    const [a] = await q(`SELECT a.*, l.full_name, l.bar_number, l.enrolled_on, l.master_on, l.retired_on, b.name branch, uc.full_name calculated_by_name, ua.full_name approved_by_name FROM applications a JOIN lawyers l ON l.id=a.lawyer_id JOIN branches b ON b.id=l.branch_id
      LEFT JOIN users uc ON uc.id=a.calculated_by LEFT JOIN users ua ON ua.id=a.approved_by WHERE a.id=$1`, [id]);
    if (!a) return notFound();
    return {
      ...a, holder: HOLDER[a.status],
      actions: Object.entries(ACTIONS).filter(([k, x]) => x.from.includes(a.status) && can(u, x.perm) && !(k === "approve" && a.calculated_by === u.id)).map(([key, x]) => ({ key, label: x.label })),
      timeline: await q("SELECT e.*, u.full_name actor FROM application_events e LEFT JOIN users u ON u.id=e.actor_id WHERE application_id=$1 ORDER BY e.id", [id]),
      documents: await q("SELECT d.id, t.name type, d.file_name, d.status, d.review_note, d.uploaded_at, d.size FROM documents d JOIN document_types t ON t.id=d.type_id WHERE d.lawyer_id=$1 ORDER BY d.id DESC", [a.lawyer_id]),
      missing: await missingDocs(q, a.lawyer_id, false),
      requests: await q("SELECT r.id, t.name type, r.note, r.requested_at, r.due_on FROM document_requests r JOIN document_types t ON t.id=r.type_id WHERE r.lawyer_id=$1 AND r.fulfilled_at IS NULL", [a.lawyer_id]),
    };
  });
  route(app, "POST", "/applications/:id/act", "staff", ({ q, u, id, body }) => act(q, u, id, body).then(() => ({ ok: true })), zAction);
  // إيصال تقديم الطلب: موضوعه وتاريخه والوثائق المبرزة (المادة 37)
  const receipt = async (q: Q, id: number, by: string, reply: any) => {
    const [a] = await q("SELECT a.*, l.full_name, l.bar_number, l.address, b.name branch FROM applications a JOIN lawyers l ON l.id=a.lawyer_id JOIN branches b ON b.id=l.branch_id WHERE a.id=$1", [id]); if (!a) return notFound();
    const docs = await q("SELECT t.name, d.uploaded_at::date::text at FROM documents d JOIN document_types t ON t.id=d.type_id WHERE d.lawyer_id=$1 AND d.heir_id IS NULL AND d.lawyer_visible AND d.status <> 'rejected' ORDER BY d.id", [a.lawyer_id]);
    const need = [...(await q("SELECT t.name, r.due_on::text due FROM document_requests r JOIN document_types t ON t.id=r.type_id WHERE r.application_id=$1 AND r.fulfilled_at IS NULL ORDER BY r.id", [id]))]; for (const m of await missingDocs(q, a.lawyer_id, false)) if (!need.some((x) => x.name === m.name)) need.push({ name: m.name, due: null });
    const row = (k: string, v: any) => `<tr><th>${k}</th><td>${esc(v || "—")}</td></tr>`, list = (x: string[], none: string) => x.length ? `<ol>${x.map((v) => `<li>${esc(v)}</li>`).join("")}</ol>` : `<p>${none}</p>`;
    return sendPdf(q, reply, "إيصال تقديم طلب " + a.number, (head) => sheet("إيصال تقديم طلب", `رقم الطلب ${a.number}`, by, head, `<table class="kv">${row("موضوع الطلب", "الإحالة على التقاعد")}${row("مقدّم الطلب", a.full_name)}${row("الرقم النقابي", a.bar_number)}${row("الفرع", a.branch)}${row("محل الإقامة", a.address)}${row("تاريخ تقديم الطلب", a.submitted_on)}</table>
      <h2>الوثائق المبرزة</h2>${list(docs.map((d) => `${d.name} — ${d.at}`), "لم تُرفق وثائق بعد.")}<h2>النواقص</h2>${list(need.map((d) => d.name + (d.due ? ` — المهلة حتى ${d.due}` : "")), "لا نواقص.")}<section class="signs"><div><b>مقدّم الطلب</b><p>................................</p></div><div><b>رئيس الفرع أو من ينوب عنه</b><p>................................</p></div></section>`), false);
  };
  route(app, "GET", "/applications/:id/receipt", "staff", ({ q, u, id, reply }) => receipt(q, id, u.full_name, reply));
  route(app, "GET", "/portal/receipt", "lawyer", async ({ q, u, reply }) => { const [a] = await q("SELECT id FROM applications WHERE lawyer_id=$1 ORDER BY id DESC LIMIT 1", [u.lawyer_id]); return a ? receipt(q, a.id, "بوابة المحامي", reply) : notFound(); });
}
