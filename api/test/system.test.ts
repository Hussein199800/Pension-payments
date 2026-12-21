import { execFileSync } from "node:child_process";
import assert from "node:assert/strict"; import { after, before, test } from "node:test"; import ExcelJS from "exceljs";
import { app, cleanup, form, login, PDF, sup, user, type Client } from "./helper.ts";
after(cleanup);
let admin: Client, calc: Client, appr: Client, pay: Client, b1: Client, b2: Client, l1: Client, l2: Client, lawyer = 0, other = 0, appId = 0, pension = 0, docType = 0, docId = 0, reason = 0;
const ok = async (p: Promise<any>, s = 200) => { const r = await p; assert.equal(r.status, s, JSON.stringify(r.body)); return r.body; };
const upload = async (c: Client, id: number, f = PDF, name?: string) => c("POST", `/lawyers/${id}/documents`, ...form({ type_id: String(docType) }, f, name));
const today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus" }).format(new Date());

before(async () => {
  await user("admin", "admin"); await user("calc", "central", { permissions: ["apps.calculate", "apps.approve"] }); await user("appr", "central", { permissions: ["apps.approve", "pensions.suspend", "pensions.reactivate", "pensions.adjust", "pensions.cancel"] });
  await user("pay", "central", { permissions: ["payroll.approve", "payroll.list", "payroll.confirm"] }); await user("b1", "branch", { branch: 1 }); await user("b2", "branch", { branch: 2 });
  [admin, calc, appr, pay, b1, b2] = await Promise.all(["admin", "calc", "appr", "pay", "b1", "b2"].map((u) => login(u)));
});

test("الإعداد: وثائق وأسباب وقيمة المعاش من المركزية فقط", async () => {
  await ok(b1("POST", "/document-types", { name: "x" }), 403);
  docType = (await ok(admin("POST", "/document-types", { name: "طلب التقاعد", required_for_application: true }))).id;
  reason = (await ok(admin("POST", "/suspension-reasons", { name: "عدم تجديد الوثائق السنوية" }))).id;
});
test("الفرع ينشئ في فرعه فقط، ولا يرى فرعاً آخر", async () => {
  lawyer = (await ok(b1("POST", "/lawyers", { bar_number: "100", branch_id: 2, full_name: "أحمد الاختبار", national_id: "12345678901", birth_date: "1960-01-01", enrolled_on: "1995-02-10", retired_on: "2026-02-10" }))).id;
  other = (await ok(b2("POST", "/lawyers", { bar_number: "100", branch_id: 2, full_name: "سارة الاختبار" }))).id;
  assert.equal((await sup.query("SELECT branch_id FROM lawyers WHERE id=$1", [lawyer])).rows[0].branch_id, 1);
  await ok(b2("GET", `/lawyers/${lawyer}`), 404); await ok(b2("PATCH", `/lawyers/${lawyer}`, { phone: "1" }), 404);
  assert.equal((await ok(b2("GET", "/lawyers"))).total, 1); assert.equal((await ok(calc("GET", "/lawyers?q=" + encodeURIComponent("احمد")))).total, 1);
  await ok(b1("POST", "/lawyers", { bar_number: "101", branch_id: 1, full_name: "مكرر وطني", national_id: "12345678901" }), 409);
  const raw = (await sup.query("SELECT national_id_enc e FROM lawyers WHERE id=$1", [lawyer])).rows[0].e; assert.ok(!raw.includes("12345678901"));
  assert.equal((await ok(b1("GET", `/lawyers/${lawyer}`))).lawyer.national_id, "12345678901");
});
test("دورة الطلب كاملة مع الوثائق وفصل المهام", async () => {
  appId = (await ok(b1("POST", "/applications", { lawyer_id: lawyer, submitted_on: "2026-02-15" }))).id;
  await ok(b1("POST", "/applications", { lawyer_id: lawyer, submitted_on: "2026-02-15" }), 409);
  const act = (c: Client, action: string, x: any = {}) => c("POST", `/applications/${appId}/act`, { action, ...x });
  await ok(act(b1, "review")); await ok(act(b1, "send"), 400);
  await ok(upload(b1, lawyer, Buffer.from("<html>")), 400); docId = (await ok(upload(b1, lawyer))).id;
  await ok(upload(b2, lawyer), 404); await ok(b2("GET", `/documents/${docId}/file`), 404);
  const f = await b1("GET", `/documents/${docId}/file`); assert.deepEqual(f.raw, PDF);
  await ok(act(b1, "send")); await ok(act(b1, "receive"), 403); await ok(b1("PATCH", `/lawyers/${lawyer}`, { full_name: "تغيير" }), 403); await ok(b1("PATCH", `/lawyers/${lawyer}`, { phone: "0999" }));
  await ok(act(calc, "study"), 409); await ok(act(calc, "receive")); await ok(act(calc, "study"));
  await ok(act(calc, "return", { note: "الوثيقة غير واضحة", types: [docType] })); assert.equal((await ok(b1("GET", `/lawyers/${lawyer}`))).requests.length, 1);
  docId = (await ok(upload(b1, lawyer))).id; assert.equal((await ok(b1("GET", `/lawyers/${lawyer}`))).requests.length, 0);
  await ok(act(b1, "send")); await ok(act(calc, "receive")); await ok(act(calc, "study"));
  const c = { type: "ordinary", service_start: "1995-02-10", service_end: "2026-02-10", review_date: "2026-03-01", appeal_waived: true };
  await ok(act(calc, "calculate", { calc: c }), 400); await ok(b1("POST", `/documents/${docId}/review`, { status: "accepted" }), 403); await ok(calc("POST", `/documents/${docId}/review`, { status: "accepted" }));
  await ok(act(calc, "calculate", { calc: c }), 400); // لا قيمة معتمدة بعد
  for (const [d, v] of [["2020-01-01", "4000"], ["2026-07-01", "16000"]]) await ok(admin("POST", "/pension-values", { effective_from: d, full_value: v, currency: "ل.س", decision_ref: "تعميم اختبار" }));
  await ok(act(calc, "calculate", { calc: c })); const a = await ok(calc("GET", `/applications/${appId}`)); assert.equal(a.calc_amount, "4133.00"); assert.equal(a.calc_details.suggested_start, "2026-03-01");
  const dec = { decision_number: "77", decision_date: "2026-03-05" }; await ok(act(calc, "approve", dec), 403); await ok(act(pay, "approve", dec), 403); await ok(act(appr, "approve", dec));
  assert.equal((await sup.query("SELECT count(*)::int n FROM pensions")).rows[0].n, 0);
  await ok(act(appr, "entitle", { entitlement_start: "2026-03-11" })); const full = await ok(calc("GET", `/lawyers/${lawyer}`)); pension = full.pension.id;
  assert.deepEqual(full.amounts.map((x: any) => x.amount), ["16533.00", "4133.00"]); assert.equal(full.payments.length, 0);
});
test("الاعتماد ليس صرفاً: لا صرف إلا بعد الإدراج والتأكيد", async () => {
  await ok(b1("POST", "/payroll/periods", { month: "2026-03-01", pay_by: "2026-03-31" }), 403);
  for (const m of ["2026-03", "2026-07", "2026-08"]) await ok(pay("POST", "/payroll/periods", { month: m + "-01", pay_by: m + "-28" }));
  assert.equal((await ok(pay("POST", "/payroll/fill", { month: "2026-03-01" }))).created, 0);
  const rows = (await ok(pay("GET", "/payroll/payments"))).rows; const p3 = rows.find((r: any) => r.month === "2026-03-01"), p7 = rows.find((r: any) => r.month === "2026-07-01");
  assert.equal(p3.amount, "2893.00"); assert.equal(p7.amount, "16533.00"); assert.equal(p3.display_status, "late"); // 4133×21÷30
  const ids = [p3.id]; await ok(pay("POST", "/payroll/confirm", { ids, paid_on: today, paid_ref: "R1" }), 409); await ok(pay("POST", "/payroll/lists", { ids }), 409);
  await ok(calc("POST", "/payroll/approve", { ids }), 403); await ok(pay("POST", "/payroll/approve", { ids })); await ok(pay("POST", "/payroll/approve", { ids }), 409);
  await ok(pay("POST", "/payroll/lists", { ids })); await ok(pay("POST", "/payroll/confirm", { ids, paid_on: "2999-01-01", paid_ref: "R1" }), 400); await ok(pay("POST", "/payroll/confirm", { ids, paid_on: today, paid_ref: "" }), 400);
  await ok(pay("POST", "/payroll/confirm", { ids, paid_on: today, paid_ref: "R1" }));
  await assert.rejects(sup.query("UPDATE payments SET status='due', paid_on=NULL, paid_by=NULL WHERE id=$1", [p3.id])); await assert.rejects(sup.query("UPDATE payments SET status='paid' WHERE id=$1", [p7.id]));
});
test("بوابة المحامي: ملفه فقط، وبلا أسماء الموظفين", async () => {
  const mk = async (c: Client, id: number) => { const a = await ok(c("POST", `/lawyers/${id}/account`)); const x = await login(a.username, a.password); await ok(x("GET", "/portal"), 403); await ok(x("POST", "/auth/password", { current: a.password, next: "short1" }), 400); await ok(x("POST", "/auth/password", { current: a.password, next: "NewPassword99" })); return login(a.username, "NewPassword99"); };
  l1 = await mk(b1, lawyer); l2 = await mk(b2, other); await ok(b2("POST", `/lawyers/${lawyer}/account`), 404);
  const p = await ok(l1("GET", "/portal")); assert.equal(p.lawyer.id, lawyer); assert.equal(p.payments.filter((x: any) => x.status === "paid").length, 1); assert.ok(!JSON.stringify(p).includes("اختبار calc")); assert.ok(p.timeline.length > 8);
  assert.equal((await ok(l2("GET", "/portal"))).payments.length, 0); await ok(l2("GET", `/documents/${docId}/file`), 404); await ok(l1("GET", `/documents/${docId}/file`));
  for (const u of [`/lawyers/${lawyer}`, "/lawyers", "/applications", "/payroll/payments", "/reports/retirees", "/dashboard", "/audit", "/users", "/settings", "/messages"]) await ok(l2("GET", u), 403);
  const h = await l1("GET", "/portal/reports/history?format=json&lawyer=" + other); assert.ok(h.body.sub.includes("أحمد"));
});
test("الإيقاف: محفوظ، ويوقف غير المصروف، ولا يُرفع قبل قبول الوثائق", async () => {
  const s = { reason_id: reason, suspended_on: "2026-08-05", requested_by_party: "خزانة التقاعد", reactivation_steps: "تقديم الوثيقة السنوية", types: [docType] };
  await ok(pay("POST", `/pensions/${pension}/suspend`, s), 403); await ok(appr("POST", `/pensions/${pension}/suspend`, s)); await ok(appr("POST", `/pensions/${pension}/suspend`, s), 409);
  const st = (await ok(calc("GET", `/lawyers/${lawyer}`))).payments.map((x: any) => [x.month.slice(5, 7), x.status]); assert.deepEqual(st, [["08", "suspended"], ["07", "due"], ["03", "paid"]]);
  const seen = await ok(l1("GET", "/portal")); assert.equal(seen.suspensions[0].reason, "عدم تجديد الوثائق السنوية"); assert.equal(seen.requests.length, 1);
  await assert.rejects(sup.query("UPDATE suspensions SET suspended_on='2026-01-01'")); await assert.rejects(sup.query("DELETE FROM suspensions"));
  const r = { lifted_on: today, note: "اكتملت الوثائق", release_arrears: true }; await ok(appr("POST", `/pensions/${pension}/reactivate`, r), 400);
  const d = (await ok(upload(b1, lawyer))).id; await ok(appr("POST", `/pensions/${pension}/reactivate`, r), 400); await ok(calc("POST", `/documents/${d}/review`, { status: "accepted" }));
  assert.equal((await ok(appr("POST", `/pensions/${pension}/reactivate`, r))).released, 1);
});
test("زيادة عامة: تُحتسب بالمحرّك ولا تغيّر الأشهر المنشأة", async () => {
  const { id } = await ok(admin("POST", "/pension-values", { effective_from: "2027-01-01", full_value: "20000", currency: "ل.س", decision_ref: "زيادة" })); await ok(calc("POST", `/pension-values/${id}/apply`), 403);
  assert.deepEqual(await ok(appr("POST", `/pension-values/${id}/apply`)), { applied: 1, skipped: 0 }); assert.deepEqual(await ok(appr("POST", `/pension-values/${id}/apply`)), { applied: 0, skipped: 0 });
  const f = await ok(calc("GET", `/lawyers/${lawyer}`)); assert.equal(f.amounts[0].amount, "20666.00"); assert.equal(f.payments.find((p: any) => p.month === "2026-08-01").amount, "16533.00");
});
test("المراسلات والإشعارات معزولة", async () => {
  await ok(calc("POST", `/lawyers/${lawyer}/messages`, { kind: "note", body: "ملاحظة داخلية" })); await ok(b2("POST", `/lawyers/${lawyer}/messages`, { kind: "note", body: "x" }), 404); await ok(b1("POST", `/lawyers/${lawyer}/messages`, { kind: "reply", body: "تم" }));
  const ids = (await ok(pay("GET", "/payroll/payments?month=2026-07-01"))).rows.map((r: any) => r.id); for (const [u, x] of [["approve", {}], ["lists", {}], ["confirm", { paid_on: today, paid_ref: "R2" }]] as const) await ok(pay("POST", "/payroll/" + u, { ids, ...x }));
  assert.equal((await ok(b2("GET", "/messages"))).total, 0); const n = await ok(l1("GET", "/notifications")); assert.ok(!JSON.stringify(n).includes("ملاحظة داخلية"));
  for (const e of ["app_registered", "app_returned", "pension_approved", "payment_listed", "payment_paid", "pension_suspended", "pension_reactivated"]) assert.ok((await sup.query("SELECT 1 FROM notifications WHERE event=$1", [e])).rowCount, e);
});
test("سجل التدقيق كامل ومحمي، والحسابات الحساسة محجوبة منه", async () => {
  for (const t of ["audit_log", "payments", "applications", "lawyers", "pension_amounts", "application_events"]) await assert.rejects(sup.query(`DELETE FROM ${t}`), t);
  await assert.rejects(sup.query("UPDATE audit_log SET op='x'")); await assert.rejects(sup.query("UPDATE pension_amounts SET amount=1"));
  const a = await ok(admin("GET", "/audit?table=payments")); assert.ok(a.total >= 5); assert.ok(a.rows[0].actor); assert.equal((await sup.query("SELECT count(*)::int n FROM audit_log WHERE coalesce(after::text,'') ~ 'password_hash|national_id'")).rows[0].n, 0); await ok(calc("GET", "/audit"), 403);
});
test("التقارير: كل تقرير يعمل بكل صيغة ويلتزم بالعزل", async () => {
  await ok(admin("POST", "/settings", { late_application_days: 30, report_signatures: [{ title: "أمين الخزانة", name: "" }] }));
  for (const r of await ok(admin("GET", "/reports"))) for (const c of [admin, b2]) if (!(r.key === "history" && c === b2)) await ok(c("GET", `/reports/${r.key}?lawyer=${lawyer}`));
  await ok(b2("GET", `/reports/history?lawyer=${lawyer}`), 404); assert.equal((await ok(b2("GET", "/reports/payroll"))).total, 0); assert.equal((await ok(admin("GET", "/reports/payroll?month=2026-03-01"))).totals[0].sums.amount, 2893); await ok(admin("GET", "/reports/liabilities?branch=1"));
  const x = await admin("GET", "/reports/payroll?format=xlsx"), wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.raw as any); assert.equal(wb.worksheets[0].rowCount, 7);
  const pdf = await admin("GET", "/reports/payroll?format=pdf"); assert.equal(pdf.status, 200, JSON.stringify(pdf.body)); assert.equal(pdf.raw.subarray(0, 4).toString(), "%PDF");
  // توقف Chromium لا يعطّل التقارير: يُشغَّل من جديد
  execFileSync("pkill", ["-KILL", "-P", String(process.pid), "-f", "chrom"]); await new Promise((r) => setTimeout(r, 500)); assert.equal((await admin("GET", "/reports/payroll?format=pdf")).status, 200);
});
test("استيراد Excel: معاينة، أخطاء واضحة، ثم تنفيذ مرة واحدة", async () => {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet("فرع حمص"); ws.addRow(["كشف المتقاعدين"]);
  ws.addRow(["الرقم النقابي", "الاسم", "تاريخ الانتساب", "بدء الاستحقاق", "الراتب التقاعدي", "العملة", "الرقم الوطني"]);
  ws.addRow(["٥٥", "محمد الاختبار", "1/2/1990", new Date("2020-05-01T00:00:00Z"), "٤٬٠٠٠", "ل.س", "99999999999"]); ws.addRow(["56", "بلا راتب", "1990"]); ws.addRow(["55", "مكرر", ""]); ws.addRow(["57", "دون راتب", null]);
  const [b, h] = form({}, Buffer.from(await wb.xlsx.writeBuffer()), "a.xlsx"); await ok(b1("POST", "/import/preview", b, h), 403); const p = await ok(admin("POST", "/import/preview", b, h));
  assert.deepEqual([p.summary.total, p.summary.valid, p.summary.invalid, p.summary.with_pension], [4, 2, 2, 1]); assert.ok(!(await sup.query("SELECT rows::text t FROM import_batches")).rows[0].t.includes("99999999999"));
  assert.deepEqual(await ok(admin("POST", `/import/${p.id}/commit`)), { lawyers: 2, pensions: 1 }); await ok(admin("POST", `/import/${p.id}/commit`), 409);
  const l = (await sup.query("SELECT l.*, b.name FROM lawyers l JOIN branches b ON b.id=branch_id WHERE bar_number='55'")).rows[0]; assert.equal(l.enrolled_on, "1990-02-01"); assert.equal(l.name, "حمص");
});
test("الدخول: قفل بعد المحاولات، وCSRF، وإلغاء الجلسة عند التعطيل", async () => {
  const id = await user("lock", "central"); const s = await login("lock"); const raw = await app.inject({ method: "POST", url: "/api/notifications/read" }); assert.equal(raw.statusCode, 401);
  assert.equal((await s("POST", "/notifications/read", {}, { "x-csrf-token": "bad" })).status, 403);
  await ok(admin("PATCH", `/users/${id}`, { full_name: "م م", role: "central", permissions: [], active: true })); await ok(s("GET", "/auth/me"), 401);
  for (let i = 0; i < 5; i++) await assert.rejects(login("lock", "wrong")); await assert.rejects(login("lock")); assert.ok((await ok(admin("GET", "/login-attempts"))).total > 5);
});
test("إلغاء الراتب بقرار يلغي غير المصروف فقط", async () => {
  await ok(appr("POST", `/pensions/${pension}/cancel`, { decision: "قرار 9", from_month: "2026-03-01" })); assert.deepEqual((await ok(calc("GET", `/lawyers/${lawyer}`))).payments.map((x: any) => x.status), ["cancelled", "paid", "paid"]);
});
test("RLS: حساب التطبيق وحده لا يتجاوز العزل حتى باستعلام مباشر", async () => {
  const { pool, tx } = await import("../src/db.ts"); assert.equal((await pool.query("SELECT count(*)::int n FROM lawyers")).rows[0].n, 0); await assert.rejects(pool.query("DELETE FROM lawyers"));
  const br = { userId: 1, role: "branch" as const, branchId: 1, lawyerId: null, ip: "" }; assert.ok((await tx(br, (q) => q("SELECT DISTINCT branch_id b FROM lawyers"))).every((r) => r.b === 1));
  await assert.rejects(tx(br, (q) => q("UPDATE applications SET calc_amount=1"))); assert.equal((await tx(br, (q) => q("UPDATE payments SET notes='x' RETURNING id"))).length, 0);
});
