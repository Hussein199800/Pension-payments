// يبني قاعدة مؤقتة ببيانات تجريبية عبر الـAPI الحقيقي، ثم يسجّل ردوده لنسخة العرض، أو يبقى عاملاً (SERVE=1) للتجربة المحلية.
import { mkdirSync, writeFileSync } from "node:fs";
import { app, cleanup, form, login, PDF, sup, user, type Client } from "./helper.ts";
const ok = async (c: Client, m: string, u: string, b?: any, h?: any) => { const r = await c(m, u, b, h); if (r.status !== 200) throw new Error(`${m} ${u} ${r.status} ${JSON.stringify(r.body)}`); return r.body; };
const raw = async (sql: string, a: any[] = []) => { const c = await sup.connect(); try { await c.query("SET session_replication_role=replica"); return (await c.query(sql, a)).rows; } finally { await c.query("SET session_replication_role=DEFAULT"); c.release(); } };
await user("admin", "admin"); await user("calc", "central", { permissions: ["apps.calculate", "pensions.suspend", "pensions.reactivate", "payout.edit"] }); await user("officer", "central", { permissions: ["apps.approve", "payroll.approve", "payroll.list", "payroll.confirm", "pensions.suspend", "pensions.reactivate", "pensions.adjust", "audit.view", "deaths.confirm", "heirs.review"] });
for (let b = 1; b <= 14; b++) await user("branch" + b, "branch", { branch: b });
await raw("UPDATE users SET full_name = CASE username WHEN 'admin' THEN 'مدير تجريبي' WHEN 'calc' THEN 'موظف احتساب تجريبي' WHEN 'officer' THEN 'موظف اعتماد وصرف تجريبي' ELSE 'موظف فرع تجريبي ' || branch_id END");
const admin = await login("admin"), calc = await login("calc"), off = await login("officer"), br: Client[] = []; for (let b = 1; b <= 14; b++) br[b] = await login("branch" + b);
const T: number[] = []; for (const [name, required_for_application] of [["طلب التقاعد", true], ["صورة الهوية", true], ["بيان خدمة", true], ["الوثيقة السنوية", false]]) T.push((await ok(admin, "POST", "/document-types", { name, required_for_application })).id);
const S: number[] = []; for (const [name, default_steps] of [["عدم تقديم الوثيقة السنوية", "تقديم الوثيقة السنوية إلى الفرع"], ["بيانات غير مطابقة", "مراجعة الفرع لتصحيح البيانات"]]) S.push((await ok(admin, "POST", "/suspension-reasons", { name, default_steps })).id);
for (const [d, v] of [["2015-01-01", 4000], ["2026-07-01", 16000]]) await ok(admin, "POST", "/pension-values", { effective_from: d, full_value: v, currency: "ل.س", decision_ref: "قيمة عرض تجريبية" });
await ok(admin, "POST", "/aid-values", { effective_from: "2015-01-01", full_value: 60000, currency: "ل.س", decision_ref: "قيمة عرض تجريبية" });
await ok(admin, "POST", "/settings", { late_application_days: 14, report_signatures: [{ title: "الخازن", name: "" }, { title: "النقيب", name: "" }] });
const up = async (c: Client, l: number, t: number) => (await ok(c, "POST", `/lawyers/${l}/documents`, ...form({ type_id: String(t) }, PDF, "وثيقة-تجريبية.pdf"))).id;
const now = new Date(), today = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus" }).format(now), Y = now.getFullYear(), iso = (d: Date) => d.toISOString().slice(0, 10), ago = (n: number) => iso(new Date(+now - n * 864e5));
let n = 0; const L: { id: number; b: number; pension?: number }[] = [];
async function lawyer(b: number, start: string, end: string, stage: number, type = "ordinary") {
  n++; const c = br[b], { id } = await ok(c, "POST", "/lawyers", { bar_number: String(1000 + n), branch_id: b, full_name: "محامٍ تجريبي " + n, birth_date: `19${50 + (n % 10)}-0${1 + (n % 9)}-15`, enrolled_on: start, retired_on: end, phone: "0900000000" }); const x: any = { id, b }; L.push(x);
  const a = (await ok(c, "POST", "/applications", { lawyer_id: id, submitted_on: end })).id, act = (w: Client, action: string, o = {}) => ok(w, "POST", `/applications/${a}/act`, { action, ...o });
  if (stage < 1) return; await act(c, "review"); if (stage < 2) return; const docs = [await up(c, id, T[0]), await up(c, id, T[1]), await up(c, id, T[2])]; await act(c, "send"); if (stage < 3) return; await act(calc, "receive"); if (stage < 4) return; await act(calc, "study");
  if (stage === 4.5) { await act(calc, "return", { note: "بيان الخدمة غير واضح، يُرجى إرفاق نسخة مقروءة.", types: [T[2]] }); return; } if (stage < 5) return; for (const d of docs) await ok(calc, "POST", `/documents/${d}/review`, { status: "accepted" });
  await act(calc, "calculate", { calc: { type, service_start: start, service_end: end, review_date: end, appeal_waived: true } }); if (stage < 6) return; await act(off, "approve", { decision_number: String(200 + n), decision_date: end }); if (stage < 7) return;
  await act(off, "entitle", { entitlement_start: end }); x.pension = (await sup.query("SELECT id FROM pensions WHERE lawyer_id=$1", [id])).rows[0]?.id; await raw("UPDATE applications SET created_at=$2 WHERE id=$1", [a, end]);
  await raw("UPDATE application_events SET at = $2::timestamptz + (id - (SELECT min(id) FROM application_events WHERE application_id=$1)) * interval '2 days 3 hours' WHERE application_id=$1", [a, end + "T07:00:00Z"]);
}
for (let i = 0; i < 46; i++) { const b = 1 + ((i * 5) % 14), y = 1984 + (i % 14); await lawyer(b, `${y}-03-01`, `${Y - 1 - (i % 3)}-0${1 + (i % 6)}-01`, 7); }
for (const [b, s, d] of [[1, 0, 2], [1, 1, 4], [1, 4.5, 9], [1, 2, 1], [3, 2, 1], [4, 2, 3], [5, 3, 5], [6, 4, 8], [2, 5, 12], [7, 6, 13], [9, 4.5, 20], [8, 1, 3]] as const) { await lawyer(b, "1993-05-01", ago(d + 20), s); await raw("UPDATE applications SET status_since=$2 WHERE lawyer_id=$1", [L.at(-1)!.id, ago(d) + "T08:00:00Z"]); }
await lawyer(2, "2012-03-01", ago(60), 7, "lump"); await lawyer(4, "2013-01-01", ago(40), 5, "lump");
// طرق صرف تجريبية، وملفات وفاة في مراحل مختلفة
const R = L.filter((l) => l.pension); for (const [i, r] of R.entries()) if (i % 9) await ok(calc, "POST", `/pensions/${r.pension}/payout`, i % 4 === 3 ? { method: "post", provider: "السورية للبريد" } : i % 7 === 5 ? { method: "branch" } : { method: "bank", provider: "مصرف تجريبي", account: "00000000" + (1000 + i) });
let hn = 0; const heir = (l: { id: number; b: number }, relation: string, o = {}) => ok(br[l.b], "POST", `/lawyers/${l.id}/heirs`, { full_name: "وارث تجريبي " + ++hn, relation, ...o });
async function dies(l: { id: number; b: number }, on: string, stage: number) { const { id } = await ok(br[l.b], "POST", `/lawyers/${l.id}/death`, { died_on: on, certificate_ref: "شهادة تجريبية" }); if (stage < 1) return; await ok(off, "POST", `/deaths/${id}/confirm`, { certificate_ref: "شهادة تجريبية", listed_unpaid: true });
  await heir(l, "spouse"); await heir(l, "son", { birth_date: `${Y - 21}-05-10`, student: true }); await heir(l, "daughter", { birth_date: `${Y - 16}-02-01` }); await heir(l, "son", { birth_date: `${Y - 40}-01-01` }); if (stage < 2) return; await ok(calc, "POST", `/lawyers/${l.id}/heir-case/calculate`, {}); if (stage < 3) return;
  await ok(off, "POST", `/lawyers/${l.id}/heir-case/approve`, { decision_number: "300", decision_date: today }); for (const p of (await ok(off, "GET", `/lawyers/${l.id}/heirs`)).pensions.slice(0, 2)) await ok(calc, "POST", `/pensions/${p.id}/payout`, { method: "bank", provider: "مصرف تجريبي", account: "0000000" + p.id }); await ok(off, "POST", "/payroll/fill", { lawyer_id: l.id }); }
const months = Array.from({ length: 7 }, (_, i) => iso(new Date(Date.UTC(Y, now.getMonth() - 6 + i, 1))));
for (const [i, m] of months.entries()) {
  const by = m.slice(0, 8) + "28", last = i === months.length - 1; if (i === months.length - 2) await dies(R[28], months[i - 1].slice(0, 8) + "12", 3); await ok(off, "POST", "/payroll/periods", { month: m, pay_by: by }); if (last) { const s = L.filter((l) => l.pension); for (const [k, r] of [[7, 0], [15, 0], [0, 1]]) { const p = s[k]; await ok(calc, "POST", `/pensions/${p.pension}/suspend`, { reason_id: S[r], suspended_on: m, requested_by_party: "خزانة التقاعد", reactivation_steps: r ? "مراجعة الفرع لتصحيح البيانات" : "تقديم الوثيقة السنوية إلى الفرع", types: r ? [] : [T[3]] }); } }
  let ids = (await ok(off, "GET", `/payroll/payments?month=${m}&stage=due&ids=1`)).ids as number[]; if (last) ids = ids.slice(0, 32); else if (i === months.length - 2) ids = ids.slice(0, -2);
  await ok(off, "POST", "/payroll/approve", { ids }); const l = await ok(off, "POST", "/payroll/lists", { ids: last ? ids.slice(0, 24) : ids, financial_ref: "FIN-" + m.slice(0, 7) }); if (last) ids = ids.slice(0, 14); await ok(off, "POST", "/payroll/confirm", { ids, paid_on: today, paid_ref: "TR-" + m.slice(0, 7) });
  if (!last) { await raw("UPDATE payments SET paid_on=$2::date-6, approved_at=$2::date-12, listed_at=$2::date-10 WHERE month=$1 AND status='paid'", [m, by]); await raw("UPDATE payment_events e SET at=p.paid_on::timestamptz - CASE to_status WHEN 'paid' THEN interval '-10 hours' WHEN 'listed' THEN interval '4 days' WHEN 'approved' THEN interval '6 days' ELSE interval '15 days' END FROM payments p WHERE p.id=e.payment_id AND p.month=$1 AND p.status='paid'", [m]); }
}
{ const h = (await ok(off, "GET", `/lawyers/${R[28].id}/heirs`)).heirs, kids = h.filter((x: any) => ["son", "daughter"].includes(x.relation)).slice(0, 2).map((x: any) => x.id); await ok(off, "PATCH", `/heirs/${h[0].id}`, { stop_on: months.at(-1)!.slice(0, 8) + "02", stop_reason: "remarried", half_to: kids, note: "عقد زواج تجريبي" }); }
const [me] = (await sup.query("SELECT p.lawyer_id id FROM payments p WHERE status='paid' AND month=$1 AND lawyer_id IN (SELECT id FROM lawyers WHERE branch_id=1) AND lawyer_id <> ALL($2) ORDER BY 1 LIMIT 1", [months.at(-1), [R[28].id]])).rows;
await dies([R[14], R[42]].find((r) => r.id !== me.id)!, ago(1), 0); await dies(R[20], ago(1), 2); await dies(R[33], ago(2), 1);
await ok(br[1], "POST", `/lawyers/${L[0].id}/messages`, { kind: "inquiry", body: "راجَعَنا المحامي لتصحيح بياناته، وسنرفع الوثيقة خلال يومين." }); await ok(calc, "POST", `/lawyers/${L[0].id}/messages`, { kind: "reply", body: "بانتظار الوثيقة لإعادة دراسة الملف." });
// محامي العرض: راتبه مصروف هذا الشهر
await user("lawyer", "lawyer", { lawyer: me.id }); await raw("UPDATE users SET full_name=(SELECT full_name FROM lawyers WHERE id=$1) WHERE username='lawyer'", [me.id]);
await raw("INSERT INTO notifications(user_id,event,title,body,link,created_at,read_at) SELECT (SELECT id FROM users WHERE username='lawyer'), 'payment_paid', 'صُرف راتب '||to_char(month,'YYYY-MM'), 'تم الصرف بتاريخ '||paid_on||'. المرجع: '||paid_ref||'.', '/portal', paid_on, CASE WHEN month < $2 THEN now() END FROM payments WHERE lawyer_id=$1 AND status='paid' ORDER BY month", [me.id, months.at(-1)]);

// معونات في مراحل مختلفة، وكتاب تخصيص
const aid = async (l: number, kind: string, stage: number, o = {}) => { const { lawyer: x } = await ok(calc, "GET", `/lawyers/${l}/aids`), d = x.retired_on ?? today; await ok(calc, "POST", `/lawyers/${l}/aids/${kind}`, { requested: true, join_date: x.enrolled_on, ...o }); if (stage < 1) return; const g = (await ok(off, "GET", `/lawyers/${l}/aids`)).grants[0]; await ok(off, "POST", `/aids/${g.id}/approve`, { decision_number: String(400 + g.id), decision_date: kind === "death" ? today : d }); for (const p of (await ok(off, "GET", `/lawyers/${l}/aids`)).grants[0].payees.slice(0, stage - 1)) await ok(off, "POST", `/aid-payees/${p.id}/pay`, { method: "bank", paid_on: today, paid_ref: "AID-" + p.id }); };
await aid(me.id, "retirement", 2); await aid(R[4].id, "retirement", 1); await aid(R[6].id, "retirement", 0); await aid(R[28].id, "death", 2, { received_half: false });
await ok(br[1], "POST", `/lawyers/${me.id}/designations`, { full_name: "وارث تجريبي 90", relation: "son", letter_ref: "15/ص", letter_date: ago(200) });

if (process.env.SERVE) { await app.listen({ port: 4000 }); console.log("ready"); }
else {
  const dir = new URL("../../web/preview-public/preview/", import.meta.url); mkdirSync(dir, { recursive: true }); const ids = async (c: Client, u: string) => { const rows: any[] = []; for (let p = 1; ; p++) { const d = await ok(c, "GET", `${u}?size=100&page=${p}`); rows.push(...d.rows); if (p * d.size >= d.total) return { d: { ...d, rows, page: 1, size: Math.max(d.total, 1) }, rows }; } };
  for (const [role, un] of [["admin", "admin"], ["central", "officer"], ["branch", "branch1"], ["lawyer", "lawyer"]]) {
    const c = await login(un), out: Record<string, any> = {}, get = async (u: string) => { const r = await c("GET", u); if (r.status === 200) out[u] = r.body; };
    for (const u of ["/auth/me", "/auth/sessions", "/meta", "/notifications", "/values"]) await get(u);
    if (role === "lawyer") await get("/portal"); else {
      for (const u of ["/dashboard", "/payroll/periods", "/settings", "/reports", "/users", "/audit", "/login-attempts", "/messages", "/messages?box=sent", "/import", "/suspensions", "/suspensions?state=all", "/suspensions?state=lifted", "/deaths", "/aids", "/heir-reviews", `/heir-reviews?year=${Y + 1}`, `/heir-reviews?year=${Y - 1}`, "/heir-reviews?state=done", "/heir-reviews?state=all"]) await get(u);
      if (role !== "branch") for (let b = 1; b <= 14; b++) await get("/dashboard?branch=" + b);
      for (const u of ["/lawyers", "/applications", "/payroll/payments"]) { const { d, rows } = await ids(c, u); out[u] = d; if (u === "/lawyers") for (const r of rows) { await get("/lawyers/" + r.id); await get(`/lawyers/${r.id}/heirs`); await get(`/lawyers/${r.id}/aids`); for (const p of [out["/lawyers/" + r.id].pension, ...out[`/lawyers/${r.id}/heirs`].pensions]) if (p) await get(`/pensions/${p.id}/payout`); } if (u === "/applications") for (const r of rows) await get("/applications/" + r.id); if (u.startsWith("/payroll")) for (const r of rows.filter((r) => r.month >= months.at(-2)!)) await get(`/payroll/payments/${r.id}/events`); }
      for (const m of months) await get("/payroll/lists?month=" + m); for (const r of out["/reports"]) if (r.key !== "history") await get("/reports/" + r.key);
    }
    out["/auth/me"].csrf = ""; writeFileSync(new URL(role + ".json", dir), JSON.stringify(out)); console.log(role, Object.keys(out).length, (JSON.stringify(out).length / 1e6).toFixed(2) + "MB");
  }
  await cleanup(); process.exit(0);
}
