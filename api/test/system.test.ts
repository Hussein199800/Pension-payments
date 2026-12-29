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
  const r = { lifted_on: today, note: "اكتملت الوثائق"}; await ok(appr("POST", `/pensions/${pension}/reactivate`, r), 400);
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
  await ok(admin("POST", "/settings", { late_application_days: 30, report_signatures: [{ title: "الخازن", name: "" }] }));
  for (const r of await ok(admin("GET", "/reports"))) for (const c of [admin, b2]) if (!(r.key === "history" && c === b2)) await ok(c("GET", `/reports/${r.key}?lawyer=${lawyer}`));
  await ok(b2("GET", `/reports/history?lawyer=${lawyer}`), 404); assert.equal((await ok(b2("GET", "/reports/payroll"))).total, 0); assert.equal((await ok(admin("GET", "/reports/payroll?month=2026-03-01"))).totals[0].sums.amount, 2893); await ok(admin("GET", "/reports/liabilities?branch=1"));
  const x = await admin("GET", "/reports/payroll?format=xlsx"), wb = new ExcelJS.Workbook(); await wb.xlsx.load(x.raw as any); assert.equal(wb.worksheets[0].rowCount, 7);
  const pdf = await admin("GET", "/reports/payroll?format=pdf"); assert.equal(pdf.status, 200, JSON.stringify(pdf.body)); assert.equal(pdf.raw.subarray(0, 4).toString(), "%PDF");
  // توقف Chromium لا يعطّل التقارير: يُشغَّل من جديد
  execFileSync("pkill", ["-KILL", "-P", String(process.pid), "-f", "chrom"]); await new Promise((r) => setTimeout(r, 500)); assert.equal((await admin("GET", "/reports/payroll?format=pdf")).status, 200);
});
test("استيراد Excel: معاينة، أخطاء واضحة، ثم تنفيذ مرة واحدة", async () => {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet("فرع حمص"); ws.addRow(["كشف المتقاعدين"]);
  ws.addRow(["الرقم النقابي", "الاسم", "تاريخ الانتساب", "بدء الاستحقاق", "الراتب التقاعدي", "العملة", "الرقم الوطني", "المصرف", "رقم الحساب"]);
  ws.addRow(["٥٥", "محمد الاختبار", "1/2/1990", new Date("2020-05-01T00:00:00Z"), "٤٬٠٠٠", "ل.س", "99999999999", "مصرف الاختبار", "٧٧٧٧-٨٨٨٨"]); ws.addRow(["56", "بلا راتب", "1990"]); ws.addRow(["55", "مكرر", ""]); ws.addRow(["57", "دون راتب", null]);
  const [b, h] = form({}, Buffer.from(await wb.xlsx.writeBuffer()), "a.xlsx"); await ok(b1("POST", "/import/preview", b, h), 403); const p = await ok(admin("POST", "/import/preview", b, h));
  assert.deepEqual([p.summary.total, p.summary.valid, p.summary.invalid, p.summary.with_pension], [4, 2, 2, 1]); assert.ok(!(await sup.query("SELECT rows::text t FROM import_batches")).rows[0].t.includes("99999999999")); assert.ok(!(await sup.query("SELECT rows::text t FROM import_batches")).rows[0].t.includes("77778888"));
  assert.deepEqual(await ok(admin("POST", `/import/${p.id}/commit`)), { lawyers: 2, pensions: 1 }); await ok(admin("POST", `/import/${p.id}/commit`), 409);
  const l = (await sup.query("SELECT l.*, b.name FROM lawyers l JOIN branches b ON b.id=branch_id WHERE bar_number='55'")).rows[0]; assert.equal(l.enrolled_on, "1990-02-01"); assert.equal(l.name, "حمص"); assert.equal((await sup.query("SELECT m.account_last4 a FROM payout_methods m JOIN pensions p ON p.id=m.pension_id WHERE p.lawyer_id=$1", [l.id])).rows[0].a, "8888");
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
test("الوفاة والورثة: من البلاغ إلى الصرف، بحصص المحرّك نفسه", async () => {
  const { createRequire } = await import("node:module"), C = createRequire(import.meta.url)("../engine/calc.cjs");
  await user("dea", "central", { permissions: ["deaths.confirm", "heirs.review", "payout.edit", "apps.calculate"] }); const dea = await login("dea");
  // متقاعد جديد برواتب ثلاثة أشهر مفتوحة: 2026-03 و07 و08
  const L = (await ok(b1("POST", "/lawyers", { bar_number: "300", branch_id: 1, full_name: "مورث الاختبار", birth_date: "1950-01-01", enrolled_on: "1986-01-01", retired_on: "2016-01-01" }))).id;
  const net = { y: 30, m: 0, d: 0 }, P = (await sup.query("INSERT INTO pensions(lawyer_id,start_on,basis) VALUES ($1,'2016-01-01',$2) RETURNING id", [L, JSON.stringify({ type: "ordinary", years: 30, net })])).rows[0].id;
  for (const [d, a] of [["2016-01-01", 4000], ["2026-07-01", 16000]]) await sup.query("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,created_by) VALUES ($1,$2,'ل.س',$3,'اختبار',1)", [P, a, d]);
  assert.deepEqual(await ok(pay("POST", "/payroll/fill", { lawyer_id: L })), { created: 3 }); const acc = await ok(b1("POST", `/lawyers/${L}/account`)), portal = await login(acc.username, acc.password);
  // طرق الصرف: رقم الحساب مشفّر ومحجوب عن الفرع وسجل التدقيق
  const bank = { method: "bank", provider: "مصرف الاختبار", account: "1234 5678-9012" }; await ok(b1("POST", `/pensions/${P}/payout`, bank), 403); await ok(dea("POST", `/pensions/${P}/payout`, { method: "bank", provider: "x" }), 400); await ok(dea("POST", `/pensions/${P}/payout`, bank));
  assert.equal((await ok(b1("GET", `/pensions/${P}/payout`)))[0].account, null); assert.equal((await ok(dea("GET", `/pensions/${P}/payout`)))[0].account, "123456789012"); await ok(b2("GET", `/pensions/${P}/payout`), 404);
  assert.equal((await sup.query("SELECT count(*)::int n FROM audit_log WHERE coalesce(after::text,'') ~ '123456789012|account_enc'")).rows[0].n, 0); await assert.rejects(sup.query("UPDATE payout_methods SET provider='x'"));
  const of = async (m: string) => (await ok(pay("GET", `/payroll/payments?month=${m}-01&q=300`))).rows, m3 = (await of("2026-03"))[0].id, m7 = (await of("2026-07"))[0].id, m8 = (await of("2026-08"))[0].id;
  await ok(pay("POST", "/payroll/approve", { ids: [m3, m7, m8] })); const li = await ok(pay("POST", "/payroll/lists", { ids: [m3] })); assert.equal(li.missing, 0); await ok(pay("POST", "/payroll/confirm", { ids: [m3], paid_on: today, paid_ref: "R3" }));
  const l7 = await ok(pay("POST", "/payroll/lists", { ids: [m7] })); assert.equal((await ok(pay("GET", `/reports/pay_list?list=${l7.id}`))).rows[0].account, "123456789012"); await ok(b1("GET", `/reports/pay_list?list=${l7.id}`), 403); await ok(calc("GET", `/reports/pay_list?list=${l7.id}`), 403);
  await assert.rejects(sup.query("UPDATE payments SET payout_id=NULL WHERE id=$1", [m7]));
  // البلاغ من الفرع يوقف الاعتماد والتأكيد حتى التوثيق
  const died = { died_on: "2026-07-20" }; await ok(b2("POST", `/lawyers/${L}/death`, died), 404); await ok(b1("POST", `/lawyers/${L}/death`, { died_on: "2999-01-01" }), 400); const D = (await ok(b1("POST", `/lawyers/${L}/death`, died))).id; await ok(b1("POST", `/lawyers/${L}/death`, died), 409);
  await ok(pay("POST", "/payroll/lists", { ids: [m8] }), 409); await ok(pay("POST", "/payroll/confirm", { ids: [m7], paid_on: today, paid_ref: "x" }), 409); assert.equal((await ok(pay("GET", "/payroll/payments?q=300&ids=1"))).ids.includes(m8), false);
  await ok(b1("POST", `/deaths/${D}/confirm`, { certificate_ref: "و1" }), 403); await ok(dea("POST", `/deaths/${D}/confirm`, { certificate_ref: "و1" }), 409); assert.deepEqual(await ok(dea("POST", `/deaths/${D}/confirm`, { certificate_ref: "و1", listed_unpaid: true })), { cancelled: 1, adjusted: 1, overpaid: 0 });
  const st = (await ok(calc("GET", `/lawyers/${L}`))); assert.equal(st.pension.status, "ended"); assert.deepEqual(st.payments.map((x: any) => x.status), ["cancelled", "cancelled", "due", "paid"]); assert.equal(Number(st.payments[2].amount), Math.floor(16000 * 20 / 30)); // حتى يوم الوفاة 20/7: عشرون يوماً
  assert.equal((await portal("GET", "/auth/me")).status, 401); await assert.rejects(login(acc.username, acc.password)); await ok(b1("POST", `/lawyers/${L}/account`), 400); await assert.rejects(sup.query("UPDATE deaths SET died_on='2026-07-01'"));
  await ok(appr("POST", `/pensions/${P}/suspend`, { reason_id: reason, suspended_on: "2026-07-05", requested_by_party: "x", reactivation_steps: "x" }), 409); assert.deepEqual(await ok(pay("POST", "/payroll/fill", { lawyer_id: L })), { created: 0 });
  // الورثة
  const H = [{ full_name: "زوجة الاختبار", relation: "spouse", national_id: "11111111111" }, { full_name: "ابن قاصر", relation: "son", birth_date: "2009-05-10" }, { full_name: "ابنة الاختبار", relation: "daughter", birth_date: "1995-01-01" }, { full_name: "ابن بالغ", relation: "son", birth_date: "1980-01-01" }], hid: number[] = [];
  await ok(b2("POST", `/lawyers/${L}/heirs`, H[0]), 404); await ok(b1("POST", `/lawyers/${L}/heirs`, { ...H[1], birth_date: null }), 400); for (const h of H) hid.push((await ok(b1("POST", `/lawyers/${L}/heirs`, h))).id); await ok(b1("POST", `/lawyers/${L}/heirs`, H[0]), 409);
  await ok(b1("POST", `/lawyers/${L}/heir-case/calculate`, {}), 403); await ok(dea("POST", `/lawyers/${L}/heir-case/calculate`, {})); await ok(b1("PATCH", `/heirs/${hid[1]}`, { student: true }));
  const dec = { decision_number: "و-5", decision_date: "2026-08-10" }; await ok(appr("POST", `/lawyers/${L}/heir-case/approve`, dec), 400); await ok(b1("PATCH", `/heirs/${hid[1]}`, { student: false })); await ok(calc("POST", `/lawyers/${L}/heir-case/calculate`, {})); await ok(calc("POST", `/lawyers/${L}/heir-case/approve`, dec), 403);
  assert.deepEqual(await ok(appr("POST", `/lawyers/${L}/heir-case/approve`, dec)), { heirs: 3 }); await ok(b1("POST", `/lawyers/${L}/heirs`, { full_name: "وارث متأخر", relation: "spouse" }), 409); await ok(b1("PATCH", `/heirs/${hid[2]}`, { married: true, note: "x" }), 403); await ok(b1("PATCH", `/heirs/${hid[2]}`, { phone: "0911" }));
  // مطابقة كل ما أنشأه النظام مع جدول المحرّك شهراً بشهر
  for (const m of ["2026-12", "2027-01", "2027-02", "2028-01"]) await ok(pay("POST", "/payroll/periods", { month: m + "-01", pay_by: m + "-28" })); await ok(pay("POST", "/payroll/fill", { lawyer_id: L }));
  const values = (await sup.query(`SELECT DISTINCT ON (effective_from) effective_from::text "from", full_value::float8 value FROM pension_values ORDER BY effective_from, id DESC`)).rows; await ok(appr("GET", `/lawyers/${L}/heirs`));
  const R = C.computeCase({ type: "heirs", status: "retired", originalType: "ordinary", deathDate: "2026-07-20", untilMonth: "2028-01", heirs: H.map((h) => ({ relation: h.relation, birth: h.birth_date })), service: { mode: "dates", start: "1986-01-01", end: "2016-01-01" } }, { pensionTable: values });
  const f = await ok(calc("GET", `/lawyers/${L}/heirs`)); assert.equal(f.pensions.length, 3); for (const p of f.pensions) { const i = hid.indexOf(p.heir_id); assert.equal(p.start_on, "2026-07-21"); assert.equal(p.payments.length, i === 1 ? 5 : 6);
    for (const m of ["2026-07", "2026-08", "2026-12", "2027-01", "2027-02", "2028-01"]) { const s = R.schedule.periods.find((x: any) => x.from.slice(0, 7) <= m && x.to.slice(0, 7) >= m), want = s.partial ? s.amountHeirs[i] : s.monthlyHeirs[i], got = p.payments.find((x: any) => x.month === m + "-01"); assert.equal(Number(got?.amount ?? 0), want, `${p.heir_name} ${m}`); } }
  assert.equal(f.pensions[1].end_on, "2027-05-09"); assert.equal(f.own.status, "ended"); // يتم 18 في 2027-05-10 فينتهي استحقاقه قبلها بيوم
  // زواج الابنة: تتوقف من يومه (المادتان 30 و32)، ويُلغى غير المصروف، ثم تصحيح يعيد إنشاء ما أُلغي
  await ok(dea("PATCH", `/heirs/${hid[2]}`, { stop_on: "2026-09-01", stop_reason: "married" }), 400); assert.deepEqual(await ok(dea("PATCH", `/heirs/${hid[2]}`, { stop_on: "2026-09-01", stop_reason: "married", note: "عقد زواج" })), { end_on: "2026-08-31", moved: [], cancelled: 4, adjusted: 0, overpaid: 0 });
  // في منتصف الشهر: يُصرف بأيامه، والتصحيح يعيده كاملاً
  const aug = async () => { const [x] = (await ok(calc("GET", `/lawyers/${L}/heirs`))).pensions.find((p: any) => p.heir_id === hid[2]).payments.filter((x: any) => x.month === "2026-08-01" && x.status !== "cancelled"); return [x.status, Number(x.amount)]; }, [, whole] = await aug(); assert.equal((await aug())[0], "due");
  assert.equal((await ok(dea("PATCH", `/heirs/${hid[2]}`, { stop_on: "2026-08-15", note: "تصحيح التاريخ" }))).end_on, "2026-08-14"); assert.deepEqual(await aug(), ["due", Math.floor(Number(whole) * 14 / 30)]);
  assert.equal((await ok(dea("PATCH", `/heirs/${hid[2]}`, { stop_on: null, stop_reason: null, note: "تصحيح" }))).end_on, null); assert.deepEqual(await aug(), ["due", whole]); assert.deepEqual(await ok(pay("POST", "/payroll/fill", { lawyer_id: L })), { created: 4 });
  // المراجعة السنوية والإيقاف لوارث واحد دون غيره
  assert.ok((await ok(b1("GET", "/heir-reviews?year=2027"))).rows.some((r: any) => r.id === hid[0])); assert.equal((await ok(b2("GET", "/heir-reviews?year=2027"))).total, 0); await ok(dea("POST", `/heirs/${hid[0]}/review`, { year: 2027, note: "وثائق كاملة" })); await ok(dea("POST", `/heirs/${hid[0]}/review`, { year: 2027, note: "x" }), 409); await ok(dea("POST", `/heirs/${hid[0]}/review`, { year: 2026, note: "x" }), 400);
  const [p0, , p2] = f.pensions, stop = { reason_id: reason, suspended_on: "2026-12-01", requested_by_party: "الخزانة", reactivation_steps: "وثيقة", types: [docType] }; for (const p of [p0, p2]) await ok(appr("POST", `/pensions/${p.id}/suspend`, stop));
  const up = async (heir: number) => { const d = (await ok(b1("POST", `/lawyers/${L}/documents`, ...form({ type_id: String(docType), heir_id: String(heir) }, PDF)))).id; await ok(calc("POST", `/documents/${d}/review`, { status: "accepted" })); }; await up(hid[0]);
  const lift = { lifted_on: today, note: "اكتملت" }; await ok(appr("POST", `/pensions/${p2.id}/reactivate`, lift), 400); assert.equal((await ok(appr("POST", `/pensions/${p0.id}/reactivate`, lift))).released, 4);
  const hp = (await of("2026-08")).find((r: any) => r.heir_id === hid[0]); for (const [x, o] of [["approve", {}], ["lists", {}], ["confirm", { paid_on: today, paid_ref: "R9" }]] as const) await ok(pay("POST", "/payroll/" + x, { ids: [hp.id], ...o })); assert.equal((await of("2026-08")).find((r: any) => r.id === hp.id).status, "paid");
  await ok(b2("GET", `/lawyers/${L}/heirs`), 404); await ok(l1("GET", `/lawyers/${L}/heirs`), 403); assert.equal((await ok(b2("GET", "/deaths"))).total, 0); assert.equal((await ok(b1("GET", "/deaths"))).rows[0].status, "approved"); assert.equal((await ok(calc("GET", "/lawyers?q=300"))).total, 1);
  for (const r of ["heirs", "payroll", "unpaid", "suspended", "liabilities", "missing_docs"]) await ok(admin("GET", "/reports/" + r)); await ok(admin("GET", `/reports/history?lawyer=${L}`)); assert.equal((await ok(b2("GET", "/reports/heirs"))).total, 0); await ok(admin("GET", "/dashboard"));
  for (const t of ["deaths", "heirs", "heir_cases", "heir_events", "heir_reviews", "payout_methods"]) await assert.rejects(sup.query(`DELETE FROM ${t}`), t);
});
test("ورثة المتوفى على رأس عمله: الشرائح من المحرّك، ورفض بلاغ خاطئ", async () => {
  const dea = await login("dea"), L = (await ok(b2("POST", "/lawyers", { bar_number: "301", branch_id: 2, full_name: "محامٍ ممارس", birth_date: "1980-01-01", enrolled_on: "2014-01-01" }))).id;
  const D = (await ok(b2("POST", `/lawyers/${L}/death`, { died_on: "2026-08-31" }))).id; await ok(dea("POST", `/deaths/${D}/reject`, { note: "تشابه أسماء" })); await ok(b2("POST", `/lawyers/${L}/death`, { died_on: "2026-08-31" })); const D2 = (await ok(b2("GET", `/lawyers/${L}/heirs`))).death.id; await ok(b2("POST", `/lawyers/${L}/heirs`, { full_name: "أم الاختبار", relation: "mother" }));
  await ok(calc("POST", `/lawyers/${L}/heir-case/calculate`, {}), 400); assert.deepEqual(await ok(dea("POST", `/deaths/${D2}/confirm`, { certificate_ref: "و2" })), { cancelled: 0, adjusted: 0, overpaid: 0 }); await ok(calc("POST", `/lawyers/${L}/heir-case/calculate`, {}), 400);
  const service = { service_start: "2014-01-01" }; await ok(calc("POST", `/lawyers/${L}/heir-case/calculate`, { service }), 400); /* الأم بلا إعالة لا تستحق */ await ok(b2("POST", `/lawyers/${L}/heirs`, { full_name: "أرملة الاختبار", relation: "spouse" })); await ok(calc("POST", `/lawyers/${L}/heir-case/calculate`, { service }));
  const c = (await ok(calc("GET", `/lawyers/${L}/heirs`))).case; assert.equal(c.details.monthly, 12000); assert.deepEqual(c.details.rows.map((r: any) => r.amount), [0, 9000]); assert.equal(c.details.start, "2026-09-01"); // 12 سنة = ثلاثة أرباع 16000؛ للزوجة 3 من 4 حصص
  await ok(b2("POST", "/applications", { lawyer_id: L, submitted_on: today }), 400);
});
test("وفاة وارث: تسقط حصته يومها، وشهرها بأيامه، والتصحيح يعيدها", async () => {
  const dea = await login("dea"), L = (await sup.query("SELECT id FROM lawyers WHERE bar_number='300'")).rows[0].id, f = await ok(calc("GET", `/lawyers/${L}/heirs`)), h = f.heirs.find((x: any) => x.relation === "daughter").id;
  const pay3 = async () => { const p = (await ok(calc("GET", `/lawyers/${L}/heirs`))).pensions.find((x: any) => x.heir_id === h); return [p.end_on, ...p.payments.filter((x: any) => x.status !== "cancelled").map((x: any) => [x.month.slice(0, 7), x.status, x.notes ? 1 : 0].join())]; }, was = await pay3();
  await ok(dea("PATCH", `/heirs/${h}`, { stop_on: "2026-08-15", stop_reason: "died", note: "شهادة وفاة" })); assert.deepEqual(await pay3(), ["2026-08-15", "2026-08,due,1", "2026-07,due,0"]);
  await ok(pay("POST", "/payroll/fill", { lawyer_id: L })); assert.equal((await pay3()).length, 3);
  await ok(dea("PATCH", `/heirs/${h}`, { stop_on: null, stop_reason: null, note: "تصحيح" })); await ok(pay("POST", "/payroll/fill", { lawyer_id: L })); assert.equal((await pay3()).length, was.length); assert.ok((await pay3()).includes("2026-08,due,1"));
});
test("أجوبة المختص: الفروقات بالأيام، ونصف معاش الزوجة، وجزء الشريك", async () => {
  const dea = await login("dea"), L = (await ok(b1("POST", "/lawyers", { bar_number: "310", branch_id: 1, full_name: "مورث الفروقات", birth_date: "1950-01-01" }))).id, P = (await sup.query("INSERT INTO pensions(lawyer_id,start_on,basis) VALUES ($1,'2026-07-01',$2) RETURNING id", [L, JSON.stringify({ type: "ordinary", years: 30, net: { y: 30, m: 0, d: 0 } })])).rows[0].id;
  await sup.query("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,created_by) VALUES ($1,16000,'ل.س','2026-07-01','اختبار',1)", [P]); await ok(pay("POST", "/payroll/fill", { lawyer_id: L }));
  const pays = async (ids: number[]) => { for (const [x, o] of [["approve", {}], ["lists", {}], ["confirm", { paid_on: today, paid_ref: "F1" }]] as const) await ok(pay("POST", "/payroll/" + x, { ids, ...o })); }, file = () => ok(calc("GET", `/lawyers/${L}/heirs`));
  const own = (await ok(calc("GET", `/lawyers/${L}`))).payments; await pays([own.find((x: any) => x.month === "2026-07-01").id]);
  // مثال المختص: الوفاة 21/7، فيستحق 21 يوماً، والورثة من 22/7. صُرف الشهر كاملاً فالفرق 9 أيام
  const { id: d } = await ok(b1("POST", `/lawyers/${L}/death`, { died_on: "2026-07-21" })); assert.equal(Number((await file()).overpaid.find((x: any) => x.month === "2026-07-01").amount), 4800); assert.equal((await ok(dea("POST", `/deaths/${d}/confirm`, { certificate_ref: "ش" }))).overpaid, 1); assert.deepEqual((await file()).overpaid.map((x: any) => [x.month, Number(x.amount)]), [["2026-07-01", 4800]]);
  const H: number[] = []; for (const [n, r, o] of [["زوجة", "spouse", {}], ["ابن أول", "son", { birth_date: "2015-01-01" }], ["ابن ثان", "son", { birth_date: "2016-01-01" }], ["أب المورث", "father", { dependent: true }], ["أم المورث", "mother", { dependent: true }]] as const) H.push((await ok(b1("POST", `/lawyers/${L}/heirs`, { full_name: "ف " + n, relation: r, ...o }))).id);
  await ok(calc("POST", `/lawyers/${L}/heir-case/calculate`, {})); await ok(appr("POST", `/lawyers/${L}/heir-case/approve`, { decision_number: "ف-1", decision_date: today })); await ok(pay("POST", "/payroll/fill", { lawyer_id: L }));
  const of = async (i: number, m: string) => { const p = (await file()).pensions.find((x: any) => x.heir_id === H[i]); return p.payments.filter((x: any) => x.month === m + "-01" && x.status !== "cancelled").map((x: any) => [x.id, Number(x.amount), x.status, x.diff]).sort((a: any, b: any) => a[0] - b[0]); }, amt = async (i: number, m: string) => (await of(i, m)).map((x: any) => x[1]);
  // 7 حصص: الزوجة 6855، وكل ولد 2285، وكل والد 1142
  assert.deepEqual([await amt(0, "2026-08"), await amt(1, "2026-08"), await amt(3, "2026-08"), await amt(1, "2026-07")], [[6855], [2285], [1142], [761]]); await pays([(await of(1, "2026-08"))[0][0]]);
  const wed = { stop_on: "2026-08-11", stop_reason: "remarried", note: "عقد زواج" }; await ok(dea("PATCH", `/heirs/${H[0]}`, wed), 400); await ok(dea("PATCH", `/heirs/${H[0]}`, { ...wed, half_to: [H[3]] }), 400); assert.equal((await ok(dea("PATCH", `/heirs/${H[0]}`, { ...wed, half_to: [H[1], H[2]] }))).moved.length, 2);
  // نصف 6855 على ولدين = 1713، من 11/8 (21 يوماً). من صُرف شهره يُستكمل بسطر فرق
  assert.deepEqual([await amt(0, "2026-08"), await amt(0, "2026-12"), await amt(1, "2026-08"), await amt(2, "2026-08"), await amt(2, "2026-12")], [[2285], [], [2285, 1199], [3484], [3998]]); assert.deepEqual((await of(1, "2026-08")).map((x: any) => x.slice(2)), [["paid", false], ["due", true]]);
  await assert.rejects(sup.query("UPDATE payments SET diff=false WHERE id=$1", [(await of(1, "2026-08"))[1][0]])); await pays([(await of(1, "2026-08"))[1][0]]);
  // المادة 34: جزء الأب لشريكته في الحصة، لا للخزانة
  await ok(dea("PATCH", `/heirs/${H[3]}`, { stop_on: "2026-08-20", stop_reason: "died", note: "شهادة" })); assert.deepEqual([await amt(3, "2026-08"), await amt(4, "2026-08"), await amt(4, "2026-12"), await amt(2, "2026-12")], [[761], [1561], [2285], [3998]]);
  // الزيادة العامة بعدها تشمل الأجزاء المنقولة
  await ok(admin("POST", "/pension-values", { effective_from: "2028-01-01", full_value: 20000, currency: "ل.س", decision_ref: "زيادة لاحقة" })); const v = (await sup.query("SELECT max(id) id FROM pension_values")).rows[0].id; await ok(appr("POST", `/pension-values/${v}/apply`));
  const rate = async (i: number) => (await sup.query("SELECT amount::float8 a FROM pension_amounts a JOIN pensions p ON p.id=a.pension_id WHERE p.heir_id=$1 ORDER BY effective_from DESC, a.id DESC LIMIT 1", [H[i]])).rows[0].a; assert.deepEqual([await rate(1), await rate(4)], [4999, 2857]);
  // التصحيح يرجع كل شيء، وما صُرف زيادةً يظهر ولا يُحسم تلقائياً
  await ok(dea("PATCH", `/heirs/${H[0]}`, { stop_on: null, stop_reason: null, note: "عقد لغيرها" })); assert.deepEqual([await amt(0, "2026-08"), await amt(1, "2026-08"), await amt(2, "2026-08"), await amt(2, "2026-12"), await rate(1), await rate(4)], [[6855], [2285, 1199], [2285], [2285], 2857, 2857]); assert.deepEqual((await file()).overpaid.map((x: any) => Number(x.amount)).sort(), [1199, 4800]);
  await ok(dea("PATCH", `/heirs/${H[3]}`, { stop_on: null, stop_reason: null, note: "خطأ" })); assert.deepEqual([await amt(3, "2026-08"), await amt(4, "2026-08"), await rate(4)], [[1142], [1142], 1428]);
});
test("المعونات: احتساب بالمحرّك، واعتماد من غير المحتسِب، وصرف مستقل لكل مستفيد", async () => {
  const dea = await login("dea"), mk = async (n: string, o: any) => (await ok(b1("POST", "/lawyers", { bar_number: n, branch_id: 1, full_name: "معونة " + n, ...o }))).id, A = await mk("400", { birth_date: "1955-01-01", enrolled_on: "1990-01-01", retired_on: "2026-08-01" });
  const c = { requested: true, join_date: "1990-01-01", type: "ordinary", service: { service_start: "1990-01-01", service_end: "2026-08-01" } }, dec = { decision_number: "م-1", decision_date: today }, paid = { method: "branch", paid_on: today, paid_ref: "M1" };
  await ok(calc("POST", `/lawyers/${A}/aids/retirement`, c), 400); await ok(b1("POST", "/aid-values", { effective_from: "2026-07-01", full_value: 200000, currency: "ل.س", decision_ref: "x" }), 403);
  for (const [d, v] of [["2024-09-01", 100000], ["2026-07-01", 200000]]) await ok(admin("POST", "/aid-values", { effective_from: d, full_value: v, currency: "ل.س", decision_ref: "قرار اختبار" })); await assert.rejects(sup.query("UPDATE aid_values SET full_value=1"));
  await ok(calc("POST", `/lawyers/${A}/aids/retirement`, { ...c, requested: false }), 400); await ok(b1("POST", `/lawyers/${A}/aids/retirement`, c), 403); assert.equal((await ok(calc("POST", `/lawyers/${A}/aids/retirement`, c))).amount, 100000);
  const of = async (id: number, w = calc) => (await ok(w("GET", `/lawyers/${id}/aids`))), g = (await of(A)).grants[0]; assert.equal(g.payees.length, 0); const acc = await ok(b1("POST", `/lawyers/${A}/account`)), la0 = await login(acc.username, acc.password); await ok(la0("POST", "/auth/password", { current: acc.password, next: "NewPassword99" })); const la = await login(acc.username, "NewPassword99");
  assert.equal((await ok(la("GET", "/portal"))).aids.length, 0); await ok(calc("POST", `/aids/${g.id}/approve`, dec), 403); await ok(b1("POST", `/aids/${g.id}/approve`, dec), 403); await ok(appr("POST", `/aids/${g.id}/approve`, dec)); await ok(calc("POST", `/lawyers/${A}/aids/retirement`, c), 409);
  const p = (await of(A)).grants[0].payees[0]; assert.equal(p.status, "due"); assert.equal((await ok(la("GET", "/portal"))).aids[0].status, "due"); await assert.rejects(sup.query("UPDATE aid_payees SET amount=1 WHERE id=$1", [p.id])); await assert.rejects(sup.query("UPDATE aid_grants SET amount=1 WHERE id=$1", [g.id]));
  await ok(appr("POST", `/aid-payees/${p.id}/pay`, paid), 403); await ok(pay("POST", `/aid-payees/${p.id}/pay`, { ...paid, paid_on: "2999-01-01" }), 400); await ok(pay("POST", `/aid-payees/${p.id}/pay`, paid)); await ok(pay("POST", `/aid-payees/${p.id}/pay`, paid), 409); await ok(appr("POST", `/aids/${g.id}/cancel`, { note: "x" }), 409);
  assert.equal((await ok(l1("GET", "/portal"))).aids.length, 0); await ok(l2("GET", `/lawyers/${A}/aids`), 403); await ok(b2("GET", `/lawyers/${A}/aids`), 404); assert.equal((await ok(b2("GET", "/aids"))).total, 0); assert.equal((await ok(b1("GET", "/aids?status=paid"))).total, 1);
  // الوفاة بعد قبض النصف: النصف الثاني بقيمة تاريخ الوفاة، حصة للزوجتين وحصة لكل ولد وإن كان بالغاً
  await sup.query("INSERT INTO pensions(lawyer_id,start_on,basis) VALUES ($1,'2026-08-01',$2)", [A, JSON.stringify({ type: "ordinary", years: 36, net: { y: 36, m: 7, d: 1 } })]);
  const die = async (id: number, on: string) => { const { id: d } = await ok(b1("POST", `/lawyers/${id}/death`, { died_on: on, certificate_ref: "ش" })); await ok(dea("POST", `/deaths/${d}/confirm`, { certificate_ref: "ش" })); }, heir = async (id: number, full_name: string, relation: string, o = {}) => (await ok(b1("POST", `/lawyers/${id}/heirs`, { full_name, relation, ...o }))).id;
  await ok(calc("POST", `/lawyers/${A}/aids/death`, { join_date: "1990-01-01" }), 400); await die(A, today); for (const [n, r, o] of [["زوجة أولى", "spouse", {}], ["زوجة ثانية", "spouse", {}], ["ابن كبير", "son", { birth_date: "1980-01-01" }], ["ابنة كبيرة", "daughter", { birth_date: "1985-01-01", married: true }]] as const) await heir(A, n, r, o);
  assert.equal((await ok(calc("POST", `/lawyers/${A}/aids/death`, { join_date: "1990-01-01" }))).amount, 100000); const D = (await of(A)).grants[0]; assert.deepEqual(D.details.payees.map((x: any) => x.amount), [16666, 16666, 33333, 33333]); assert.ok(!/\u2063/.test(JSON.stringify(D.details)));
  await heir(A, "أم المتوفى", "mother"); await ok(appr("POST", `/aids/${D.id}/approve`, dec), 409); await ok(calc("POST", `/lawyers/${A}/aids/death`, { join_date: "1990-01-01" })); await ok(appr("POST", `/aids/${D.id}/approve`, dec)); const P2 = (await of(A)).grants[0].payees; assert.equal(P2.length, 5); assert.ok(P2.every((x: any) => x.heir_id));
  await ok(pay("POST", `/aid-payees/${P2[0].id}/pay`, { ...paid, paid_ref: "M2" })); assert.equal((await of(A)).grants[0].display_status, "part"); await assert.rejects(sup.query("UPDATE aid_payees SET status='due', paid_on=NULL, paid_ref=NULL, paid_by=NULL, method=NULL WHERE id=$1", [P2[0].id]));
  // كتاب الحصر: الأخ لا يستحق إلا به، والمخصَّص له من الأسرة يستحق وحده
  const B = await mk("401", { birth_date: "1980-01-01", enrolled_on: "2016-01-01" }), cb = { join_date: "2016-01-01", service: { service_start: "2016-01-01", service_end: "2026-07-20" } }; await ok(b2("POST", `/lawyers/${B}/designations`, { full_name: "أخ المحامي", relation: "brother", letter_ref: "ك1", letter_date: "2020-01-01" }), 404); await die(B, "2026-07-20");
  await ok(calc("POST", `/lawyers/${B}/aids/death`, cb), 400); await ok(b1("POST", `/lawyers/${B}/designations`, { full_name: "أخ المحامي", relation: "brother", letter_ref: "ك1", letter_date: "2026-07-21" }), 400); const { id: ds } = await ok(b1("POST", `/lawyers/${B}/designations`, { full_name: "أخ المحامي", relation: "brother", letter_ref: "ك1", letter_date: "2020-01-01" }));
  await ok(calc("POST", `/lawyers/${B}/aids/death`, cb)); assert.deepEqual((await of(B)).grants[0].details.payees.map((x: any) => [x.full_name, x.amount]), [["أخ المحامي", 73333]]); // 10 سنوات وأشهر = 11 جزءاً من 30
  const w = await heir(B, "زوجة المحامي", "spouse"); await heir(B, "أب المحامي", "father"); await ok(b1("POST", `/lawyers/${B}/designations`, { full_name: "زوجة المحامي", relation: "spouse", letter_ref: "ك2", letter_date: "2021-01-01" })); await ok(calc("POST", `/lawyers/${B}/aids/death`, cb), 400);
  await ok(calc("POST", `/lawyers/${B}/aids/death`, { ...cb, designated: [w] })); assert.deepEqual((await of(B)).grants[0].details.payees.map((x: any) => [x.heir_id, x.amount]), [[w, 73333]]); await ok(b1("POST", `/designations/${ds}/revoke`, { note: "كتاب لاحق" })); await ok(b1("POST", `/designations/${ds}/revoke`, { note: "x" }), 409);
  await ok(appr("POST", `/aids/${(await of(B)).grants[0].id}/cancel`, { note: "أُعيد الاحتساب" })); for (const t of ["aid_values", "aid_designations", "aid_grants", "aid_payees"]) await assert.rejects(sup.query(`DELETE FROM ${t}`), t); assert.equal((await ok(admin("GET", "/reports/aids"))).total, 6); assert.equal((await ok(b2("GET", "/reports/aids"))).total, 0); await ok(admin("GET", `/reports/history?lawyer=${A}`));
});
test("مهلة الاستكمال لا تقل عن أسبوع، والإيصال، والتحقق القانوني", async () => {
  const { legalChecks } = await import("../src/legal.ts"), lv = (y: number, d: number, age: number | null) => { const [x] = legalChecks("ordinary", { y, m: 0, d }, age); return [x.level, x.refs.at(-1)!.slice(3)].join(); };
  assert.deepEqual([lv(30, 0, 50), lv(25, 0, 50), lv(24, 0, 59), lv(15, 1, 60), lv(15, 0, 60), lv(10, 0, 50), lv(20, 0, null)], ["ok,17", "ok,18", "warn,18", "ok,18", "warn,19", "warn,18", "warn,18"]);
  const L = (await ok(b1("POST", "/lawyers", { bar_number: "500", branch_id: 1, full_name: "إيصال الاختبار", birth_date: "1960-01-01" }))).id, a = (await ok(b1("POST", "/applications", { lawyer_id: L, submitted_on: today }))).id, act = (c: Client, action: string, x: any = {}) => c("POST", `/applications/${a}/act`, { action, ...x });
  const d = (await ok(upload(b1, L))).id; await ok(act(b1, "review")); await ok(act(b1, "send")); await ok(act(calc, "receive")); const plus = (n: number) => new Date(Date.parse(today + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
  await ok(act(calc, "return", { note: "ناقص", types: [docType], due_on: plus(6) }), 400); await ok(act(calc, "return", { note: "ناقص", types: [docType], due_on: plus(7) })); assert.equal((await ok(b1("GET", `/applications/${a}`))).requests[0].due_on, plus(7));
  const r = await b1("GET", `/applications/${a}/receipt`); assert.equal(r.raw.subarray(0, 4).toString(), "%PDF"); await ok(b2("GET", `/applications/${a}/receipt`), 404); await ok(l2("GET", "/portal/receipt"), 404); assert.equal((await l1("GET", "/portal/receipt")).status, 200); await ok(upload(b1, L)); await ok(act(b1, "send")); await ok(act(calc, "receive")); await ok(act(calc, "study")); await ok(calc("POST", `/documents/${d}/review`, { status: "accepted" }));
  const short = { service_start: "2016-01-01", service_end: "2026-08-01" };
  // المادة 19: عشر سنوات تامة × المعاش الكامل، دفعة واحدة بلا معاش شهري
  await ok(act(calc, "calculate", { calc: { type: "ordinary", ...short } }), 400); await ok(act(calc, "calculate", { calc: { type: "lump", service_start: "2010-01-01", service_end: "2026-08-01" } }), 400); await ok(act(calc, "calculate", { calc: { type: "lump", ...short } })); assert.equal((await ok(calc("GET", `/applications/${a}`))).calc_amount, "160000.00"); assert.deepEqual((await ok(calc("GET", `/applications/${a}`))).calc_details.legal.map((x: any) => x.refs[0]), ["31-19"]); assert.ok((await ok(l1("GET", "/portal"))).calc.details.steps.length); assert.equal((await ok(l2("GET", "/portal"))).calc, null); assert.equal((await ok(l1("GET", "/values"))).aid.length, 2);
  await ok(act(appr, "approve", { decision_number: "ت-1", decision_date: today })); await ok(act(appr, "entitle", { entitlement_start: today })); assert.equal((await ok(calc("GET", `/lawyers/${L}`))).pension, null);
  const [g] = (await ok(calc("GET", `/lawyers/${L}/aids`))).grants, to = { method: "branch", paid_on: today, paid_ref: "T1" }; assert.deepEqual([g.kind, g.display_status, g.amount, g.payees.length], ["lump", "approved", "160000.00", 1]);
  await ok(appr("POST", `/aid-payees/${g.payees[0].id}/pay`, to), 403); await ok(pay("POST", `/aid-payees/${g.payees[0].id}/pay`, to)); await ok(pay("POST", `/aid-payees/${g.payees[0].id}/pay`, to), 409); assert.equal((await ok(l1("GET", "/portal"))).aids.length, 0); assert.equal((await ok(b2("GET", "/aids?kind=lump"))).total, 0); await ok(admin("GET", `/reports/history?lawyer=${L}`));
});
test("RLS: حساب التطبيق وحده لا يتجاوز العزل حتى باستعلام مباشر", async () => {
  const { pool, tx } = await import("../src/db.ts"); assert.equal((await pool.query("SELECT count(*)::int n FROM lawyers")).rows[0].n, 0); await assert.rejects(pool.query("DELETE FROM lawyers"));
  const br = { userId: 1, role: "branch" as const, branchId: 1, lawyerId: null, ip: "" }; assert.ok((await tx(br, (q) => q("SELECT DISTINCT branch_id b FROM lawyers"))).every((r) => r.b === 1));
  for (const t of ["heirs", "deaths", "heir_cases", "pensions", "payments", "aid_grants", "aid_designations"]) assert.ok((await tx(br, (q) => q(`SELECT DISTINCT l.branch_id b FROM ${t} x LEFT JOIN lawyers l ON l.id=x.lawyer_id`))).every((r) => r.b === 1), t);
  await assert.rejects(tx(br, (q) => q("INSERT INTO payout_methods(pension_id,method,created_by) SELECT min(id),'branch',1 FROM pensions"))); await assert.rejects(tx(br, (q) => q("INSERT INTO aid_values(effective_from,full_value,currency,decision_ref,created_by) VALUES ('2030-01-01',1,'x','x',1)"))); const law = { userId: 1, role: "lawyer" as const, branchId: null, lawyerId: lawyer, ip: "" }; for (const t of ["heirs", "deaths", "heir_cases", "aid_grants", "aid_payees", "aid_designations"]) assert.equal((await tx(law, (q) => q(`SELECT 1 FROM ${t}`))).length, 0);
  await assert.rejects(tx(br, (q) => q("UPDATE applications SET calc_amount=1"))); assert.equal((await tx(br, (q) => q("UPDATE payments SET notes='x' RETURNING id"))).length, 0);
});
