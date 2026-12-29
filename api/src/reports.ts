import { readFileSync } from "node:fs";
import type { FastifyInstance } from "fastify";
import ExcelJS from "exceljs";
import { chromium, type Browser } from "playwright-core";
import { config } from "./config.ts";
import { bad, notFound, type Q } from "./db.ts";
import { must, route, Where } from "./http.ts";
import { AID_KIND, AID_STATUS, APP_STATUS, PAY_STATUS, PAYOUT, PENSION_STATUS, RELATION } from "./labels.ts";
import { lawyerFilter } from "./lawyers.ts";
import type { Permission } from "./permissions.ts";
import { decText } from "./security.ts";

type Col = { k: string; t: string; f?: "money" | "date" | "month" | "app" | "pay" | "pension" | "num" | "relation" | "payout" | "aid_kind" | "aid_status" };
type Report = { title: string; perm?: Permission; filters: string[]; cols: Col[]; run: (q: Q, f: any) => Promise<any[]> };
const who: Col[] = [{ k: "bar_number", t: "الرقم النقابي" }, { k: "full_name", t: "الاسم" }, { k: "branch", t: "الفرع" }];
const J = "JOIN lawyers l ON l.id=x.lawyer_id JOIN branches b ON b.id=l.branch_id", W = "l.bar_number, l.full_name, b.name branch";
const br = (f: any) => new Where().add("l.branch_id = ?::int", f.branch);
const pay = (f: any) => br(f).add("x.month = ?::date", f.month);

export const REPORTS: Record<string, Report> = {
  retirees: { title: "المتقاعدون حسب الفرع", filters: ["branch", "status"], cols: [...who, { k: "retired_on", t: "تاريخ التقاعد", f: "date" }, { k: "status", t: "حالة الراتب", f: "pension" }, { k: "amount", t: "قيمة الراتب", f: "money" }, { k: "currency", t: "العملة" }],
    run: (q, f) => { const w = lawyerFilter(f); if (f.status !== "none") w.raw("p.id IS NOT NULL"); return q(`SELECT ${W}, l.retired_on, p.status, p.amount, p.currency FROM lawyers l JOIN branches b ON b.id=l.branch_id LEFT JOIN pensions_v p ON p.lawyer_id=l.id AND p.kind='own' ${w.sql} ORDER BY b.id, l.full_name`, w.args); } },
  payroll: { title: "الرواتب الشهرية", filters: ["branch", "month"], cols: [{ k: "month", t: "الشهر", f: "month" }, ...who, { k: "heir_name", t: "الوارث" }, { k: "amount", t: "المبلغ", f: "money" }, { k: "currency", t: "العملة" }, { k: "display_status", t: "الحالة", f: "pay" }, { k: "list_number", t: "رقم القائمة" }, { k: "paid_on", t: "تاريخ الصرف", f: "date" }, { k: "paid_ref", t: "المرجع المالي" }],
    run: (q, f) => { const w = pay(f); return q(`SELECT x.month, ${W}, x.heir_name, x.amount, x.currency, x.display_status, pl.number list_number, x.paid_on, x.paid_ref FROM payments_v x ${J} LEFT JOIN pay_lists pl ON pl.id=x.list_id ${w.sql} ORDER BY x.month DESC, b.id, l.full_name`, w.args); } },
  suspended: { title: "الرواتب الموقوفة وأسباب الإيقاف", filters: ["branch"], cols: [...who, { k: "heir_name", t: "الوارث" }, { k: "reason", t: "السبب" }, { k: "suspended_on", t: "تاريخ الإيقاف", f: "date" }, { k: "requested_by_party", t: "الجهة الطالبة" }, { k: "reactivation_steps", t: "المطلوب لإعادة الصرف" }],
    run: (q, f) => { const w = br(f).raw("x.lifted_at IS NULL"); return q(`SELECT ${W}, h.full_name heir_name, r.name reason, x.suspended_on, x.requested_by_party, x.reactivation_steps FROM suspensions x ${J} JOIN pensions n ON n.id=x.pension_id LEFT JOIN heirs h ON h.id=n.heir_id JOIN suspension_reasons r ON r.id=x.reason_id ${w.sql} ORDER BY x.suspended_on`, w.args); } },
  unpaid: { title: "الرواتب غير المصروفة", filters: ["branch", "month"], cols: [{ k: "month", t: "الشهر", f: "month" }, ...who, { k: "heir_name", t: "الوارث" }, { k: "amount", t: "المبلغ", f: "money" }, { k: "currency", t: "العملة" }, { k: "display_status", t: "الحالة", f: "pay" }, { k: "pay_by", t: "موعد الصرف", f: "date" }],
    run: (q, f) => { const w = pay(f).raw("x.status IN ('due','approved','listed','suspended')"); return q(`SELECT x.month, ${W}, x.heir_name, x.amount, x.currency, x.display_status, x.pay_by FROM payments_v x ${J} ${w.sql} ORDER BY x.month, b.id, l.full_name`, w.args); } },
  new_apps: { title: "الطلبات الجديدة", filters: ["branch", "from", "to"], cols: [{ k: "number", t: "رقم الطلب" }, ...who, { k: "submitted_on", t: "تاريخ التقديم", f: "date" }, { k: "status", t: "الحالة", f: "app" }],
    run: (q, f) => { const w = br(f).add("x.submitted_on >= ?::date", f.from).add("x.submitted_on <= ?::date", f.to); return q(`SELECT x.number, ${W}, x.submitted_on, x.status FROM applications x ${J} ${w.sql} ORDER BY x.submitted_on DESC, x.id DESC`, w.args); } },
  late_apps: { title: "الطلبات المتأخرة", filters: ["branch"], cols: [{ k: "number", t: "رقم الطلب" }, ...who, { k: "status", t: "الحالة", f: "app" }, { k: "since", t: "في الحالة منذ", f: "date" }, { k: "days", t: "عدد الأيام", f: "num" }],
    run: async (q, f) => { const [s] = await q("SELECT value FROM settings WHERE key='late_application_days'"); if (!s) bad("حدّد عدد الأيام التي يُعد بعدها الطلب متأخراً من الإعدادات العامة");
      const w = br(f).raw("x.status NOT IN ('completed','rejected')").add("x.status_since < now() - make_interval(days => ?::int)", s.value); return q(`SELECT x.number, ${W}, x.status, x.status_since::date since, (current_date - x.status_since::date) days FROM applications x ${J} ${w.sql} ORDER BY x.status_since`, w.args); } },
  missing_docs: { title: "الوثائق الناقصة", filters: ["branch"], cols: [...who, { k: "heir_name", t: "الوارث" }, { k: "type", t: "الوثيقة" }, { k: "note", t: "ملاحظة" }, { k: "since", t: "طُلبت بتاريخ", f: "date" }],
    run: (q, f) => { const w = br(f).raw("x.fulfilled_at IS NULL"); return q(`SELECT ${W}, h.full_name heir_name, t.name type, x.note, x.requested_at::date since FROM document_requests x ${J} JOIN document_types t ON t.id=x.type_id LEFT JOIN heirs h ON h.id=x.heir_id ${w.sql} ORDER BY x.requested_at`, w.args); } },
  liabilities: { title: "إجمالي الالتزامات المالية", filters: ["branch"], cols: [{ k: "branch", t: "الفرع" }, { k: "currency", t: "العملة" }, { k: "active", t: "رواتب فعّالة", f: "num" }, { k: "monthly", t: "الالتزام الشهري", f: "money" }, { k: "suspended_monthly", t: "شهري موقوف", f: "money" }, { k: "arrears", t: "مستحقات غير مصروفة", f: "money" }, { k: "held", t: "رواتب أشهر موقوفة", f: "money" }],
    run: (q, f) => { const w = br(f).raw("p.status NOT IN ('cancelled','ended')"); return q(`WITH pp AS (SELECT p.id, p.status, p.amount, p.currency, l.branch_id FROM pensions_v p JOIN lawyers l ON l.id=p.lawyer_id ${w.sql}),
      m AS (SELECT branch_id, currency, count(*) FILTER (WHERE status='active')::int active, coalesce(sum(amount) FILTER (WHERE status='active'),0) monthly, coalesce(sum(amount) FILTER (WHERE status='suspended'),0) suspended_monthly FROM pp GROUP BY 1,2),
      a AS (SELECT l.branch_id, x.currency, coalesce(sum(x.amount) FILTER (WHERE x.status IN ('due','approved','listed')),0) arrears, coalesce(sum(x.amount) FILTER (WHERE x.status='suspended'),0) held FROM payments x JOIN lawyers l ON l.id=x.lawyer_id ${br(f).sql} GROUP BY 1,2)
      SELECT b.name branch, currency, coalesce(m.active,0) active, coalesce(monthly,0) monthly, coalesce(suspended_monthly,0) suspended_monthly, coalesce(arrears,0) arrears, coalesce(held,0) held FROM m FULL JOIN a USING (branch_id, currency) JOIN branches b ON b.id=branch_id ORDER BY b.id, currency`, w.args); } },
  heirs: { title: "معاشات الورثة", filters: ["branch", "status"], cols: [...who.map((c) => c.k === "full_name" ? { ...c, t: "المورث" } : c), { k: "heir_name", t: "الوارث" }, { k: "relation", t: "الصلة", f: "relation" }, { k: "amount", t: "حصته الشهرية", f: "money" }, { k: "currency", t: "العملة" }, { k: "start_on", t: "من", f: "date" }, { k: "end_on", t: "آخر استحقاق", f: "date" }, { k: "status", t: "الحالة", f: "pension" }],
    run: (q, f) => { const w = br(f).add("x.status = ?", f.status).raw("x.kind='heir'"); return q(`SELECT ${W}, x.heir_name, x.relation, x.amount, x.currency, x.start_on, x.end_on, x.status FROM pensions_v x ${J} ${w.sql} ORDER BY b.id, l.full_name, x.id`, w.args); } },
  aids: { title: "المعونات والتعويضات", filters: ["branch", "from", "to"], cols: [...who, { k: "kind", t: "النوع", f: "aid_kind" }, { k: "payee", t: "المستفيد" }, { k: "amount", t: "المبلغ", f: "money" }, { k: "currency", t: "العملة" }, { k: "decision_number", t: "القرار" }, { k: "decision_date", t: "تاريخه", f: "date" }, { k: "status", t: "الحالة", f: "aid_status" }, { k: "paid_on", t: "تاريخ الصرف", f: "date" }, { k: "paid_ref", t: "المرجع" }],
    run: (q, f) => { const w = br(f).raw("x.approved_at IS NOT NULL").add("x.decision_date >= ?::date", f.from).add("x.decision_date <= ?::date", f.to); return q(`SELECT ${W}, x.kind, p.full_name payee, p.amount, x.currency, x.decision_number, x.decision_date, CASE p.status WHEN 'due' THEN 'approved' ELSE p.status END status, p.paid_on, p.paid_ref FROM aid_grants x JOIN aid_payees p ON p.grant_id=x.id ${J} ${w.sql} ORDER BY x.decision_date DESC, x.id, p.id`, w.args); } },
  // كشف الصرف بأرقام الحسابات كاملة: لمن ينشئ قوائم الصرف فقط، وبالطريقة المثبتة لحظة الإدراج
  pay_list: { title: "كشف قائمة الصرف", perm: "payroll.list", filters: ["list"], cols: [{ k: "payee", t: "المستفيد" }, { k: "bar_number", t: "الرقم النقابي" }, { k: "full_name", t: "صاحب الملف" }, { k: "branch", t: "الفرع" }, { k: "method", t: "طريقة الصرف", f: "payout" }, { k: "provider", t: "الجهة" }, { k: "account", t: "رقم الحساب" }, { k: "amount", t: "المبلغ", f: "money" }, { k: "currency", t: "العملة" }, { k: "display_status", t: "الحالة", f: "pay" }],
    run: async (q, f) => { if (!Number(f.list)) bad("اختر القائمة"); const rows = await q(`SELECT coalesce(m.recipient, x.heir_name, l.full_name) payee, ${W}, m.method, m.provider, m.account_enc, x.amount, x.currency, x.display_status FROM payments_v x ${J} LEFT JOIN payout_methods m ON m.id=x.payout_id WHERE x.list_id=$1 ORDER BY m.method, m.provider, payee`, [Number(f.list)]);
      return rows.map(({ account_enc, ...r }) => ({ ...r, account: account_enc ? decText(account_enc) : null })); } },
  history: { title: "التقرير التاريخي للمحامي", filters: ["lawyer"], cols: [{ k: "at", t: "التاريخ", f: "date" }, { k: "kind", t: "النوع" }, { k: "what", t: "الإجراء" }, { k: "note", t: "التفاصيل" }],
    run: async (q, f) => { if (!Number(f.lawyer)) bad("اختر المحامي"); if (!(await q("SELECT 1 FROM lawyers WHERE id=$1", [Number(f.lawyer)])).length) notFound(); return q(`SELECT at::date at, kind, what, note FROM (
      SELECT e.at, 'طلب' kind, e.action what, e.note FROM application_events e JOIN applications a ON a.id=e.application_id WHERE a.lawyer_id=$1
      UNION ALL SELECT a.created_at, 'قيمة الراتب', a.reason||coalesce(' — '||h.full_name,''), a.amount||' '||a.currency||' من '||a.effective_from FROM pension_amounts a JOIN pensions p ON p.id=a.pension_id LEFT JOIN heirs h ON h.id=p.heir_id WHERE p.lawyer_id=$1
      UNION ALL SELECT s.executed_at, 'إيقاف', r.name||coalesce(' — '||h.full_name,''), 'اعتباراً من '||s.suspended_on||' — '||s.requested_by_party FROM suspensions s JOIN suspension_reasons r ON r.id=s.reason_id JOIN pensions p ON p.id=s.pension_id LEFT JOIN heirs h ON h.id=p.heir_id WHERE s.lawyer_id=$1
      UNION ALL SELECT s.lifted_at, 'إعادة تفعيل', s.lift_note, 'اعتباراً من '||s.lifted_on FROM suspensions s WHERE s.lawyer_id=$1 AND s.lifted_at IS NOT NULL
      UNION ALL SELECT paid_recorded_at, 'صرف', 'صرف راتب '||to_char(month,'YYYY-MM')||coalesce(' — '||heir_name,''), amount||' '||currency||' بتاريخ '||paid_on||' — '||paid_ref FROM payments_v WHERE lawyer_id=$1 AND status='paid'
      UNION ALL SELECT reported_at, 'وفاة', 'بلاغ وفاة بتاريخ '||died_on, notes FROM deaths WHERE lawyer_id=$1
      UNION ALL SELECT decided_at, 'وفاة', CASE status WHEN 'confirmed' THEN 'توثيق الوفاة' ELSE 'رفض بلاغ الوفاة' END, coalesce(decision_note, certificate_ref) FROM deaths WHERE lawyer_id=$1 AND status <> 'reported'
      UNION ALL SELECT approved_at, 'ورثة', 'اعتماد معاش الورثة', 'القرار '||decision_number||' بتاريخ '||decision_date FROM heir_cases WHERE lawyer_id=$1 AND status='approved'
      UNION ALL SELECT e.at, 'ورثة', e.action||' — '||h.full_name, e.note FROM heir_events e JOIN heirs h ON h.id=e.heir_id WHERE h.lawyer_id=$1
      UNION ALL SELECT g.approved_at, 'معونة', CASE g.kind WHEN 'death' THEN 'اعتماد معونة الوفاة' WHEN 'lump' THEN 'اعتماد التعويض لمرة واحدة' ELSE 'اعتماد معونة التقاعد' END, g.amount||' '||g.currency||' — القرار '||g.decision_number FROM aid_grants g WHERE g.lawyer_id=$1 AND g.approved_at IS NOT NULL
      UNION ALL SELECT g.cancelled_at, 'معونة', CASE g.kind WHEN 'lump' THEN 'إلغاء التعويض' ELSE 'إلغاء المعونة' END, g.cancel_note FROM aid_grants g WHERE g.lawyer_id=$1 AND g.cancelled_at IS NOT NULL
      UNION ALL SELECT p.paid_recorded_at, 'معونة', CASE g.kind WHEN 'lump' THEN 'صرف التعويض' ELSE 'صرف معونة' END||' — '||p.full_name, p.amount||' '||g.currency||' بتاريخ '||p.paid_on||' — '||p.paid_ref FROM aid_payees p JOIN aid_grants g ON g.id=p.grant_id WHERE g.lawyer_id=$1 AND p.status='paid'
      UNION ALL SELECT d.uploaded_at, 'وثيقة', t.name, d.file_name FROM documents d JOIN document_types t ON t.id=d.type_id WHERE d.lawyer_id=$1) t ORDER BY t.at, kind`, [Number(f.lawyer)]); } },
};

const TOKENS = new URL("../../design/tokens.css", import.meta.url), FONT_DIR = new URL("../../design/fonts/", import.meta.url);
const bidi = (s: string) => s.replace(/(?<![\w-])\d{4}-\d{2}(-\d{2})?(?![\w-])/g, (d) => `\u2066${d.replace(/-/g, "/")}\u2069`).replace(/(?<![\w-])[A-Za-z]+(-\w+)+/g, "\u2066$&\u2069");
export const esc = (v: unknown) => String(v ?? "").replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const money = (v: any) => Number(v).toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 });
const show = (c: Col, v: any) => v == null ? "—" : c.f === "money" ? money(v) : c.f === "month" ? String(v).slice(0, 7) : c.f === "app" ? APP_STATUS[v] : c.f === "pay" ? PAY_STATUS[v] : c.f === "pension" ? PENSION_STATUS[v] : c.f === "relation" ? RELATION[v] : c.f === "payout" ? PAYOUT[v] : c.f === "aid_kind" ? AID_KIND[v] : c.f === "aid_status" ? AID_STATUS[v] : String(v);
const totals = (r: Report, rows: any[]) => { const m = r.cols.filter((c) => c.f === "money"); if (!m.length) return [];
  return [...new Set(rows.map((x) => x.currency).filter(Boolean))].map((cur) => ({ cur, sums: Object.fromEntries(m.map((c) => [c.k, rows.filter((x) => x.currency === cur).reduce((s, x) => s + Math.round(Number(x[c.k] ?? 0) * 100), 0) / 100])) })); };

let browser: Promise<Browser> | null = null;
export const closeBrowser = async () => { await (await browser)?.close(); browser = null; };
async function pdf(html: string, landscape = true) {
  browser ??= chromium.launch({ executablePath: config.chromium, args: ["--no-sandbox"] }).then((b) => { b.on("disconnected", () => { browser = null; }); return b; }).catch((e) => { browser = null; throw e; });
  const c = await (await browser).newContext({ javaScriptEnabled: false, offline: true });
  try {
    const p = await c.newPage(); await p.setContent(html);
    return await p.pdf({ format: "A4", landscape, printBackground: true, margin: { top: "14mm", bottom: "16mm", left: "10mm", right: "10mm" }, displayHeaderFooter: true, headerTemplate: "<span></span>",
      footerTemplate: `<div style="font-size:8px;width:100%;text-align:center"><span class="pageNumber"></span> / <span class="totalPages"></span></div>` });
  } finally { await c.close(); }
}
/** ورقة رسمية بترويسة النقابة وشعارها؛ body جاهز ومهرَّب. */
export function sheet(title: string, sub: string, by: string, head: string[], body: string, extra = "") {
  const css = readFileSync(TOKENS, "utf8").replace(/url\(["']?\.\/fonts\/([\w.-]+)["']?\)/g, (_, f) => `url(data:font/woff2;base64,${readFileSync(new URL(f, FONT_DIR)).toString("base64")})`);
  const logo = readFileSync(new URL("../../design/logo.svg", import.meta.url), "utf8");
  return `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8"><style>${css}
  body{font:11px/1.6 var(--font-body);color:var(--ink);margin:0}header{display:flex;align-items:center;gap:12px;border-bottom:2px solid var(--gold);padding-bottom:8px;margin-bottom:12px}header svg{width:64px;height:73px;flex:none}
  h1{font:700 18px var(--font-display);margin:0;color:var(--brand)}table{width:100%;border-collapse:collapse}th{background:var(--brand);color:var(--on-brand);text-align:start;padding:5px 7px}td{padding:4px 7px;border-bottom:1px solid var(--line)}thead{display:table-header-group}tr{break-inside:avoid}.n{direction:ltr;text-align:right;font-variant-numeric:tabular-nums}tfoot{display:table-row-group;font-weight:700}.signs{display:flex;justify-content:space-around;margin-top:28px;break-inside:avoid;text-align:center}.signs p{margin-top:34px}h2{font:700 14px var(--font-display);margin:18px 0 6px}.kv{font-size:13px}.kv th{width:180px}ol,p{font-size:13px;margin:0}</style>
  <header>${logo}<div style="flex:1">${head.map((h) => `<div>${esc(h)}</div>`).join("")}<h1>${esc(title)}</h1><div>${esc(bidi(sub))}</div></div><div>${bidi("تاريخ الإصدار: " + new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus" }).format(new Date()))}<br>أصدره: ${esc(by)}${extra}</div></header>${bidi(body)}</html>`;
}
const html = (r: Report, rows: any[], sub: string, by: string, head: string[], signs: { title: string; name: string }[]) => sheet(r.title, sub, by, head, `<table><thead><tr>${r.cols.map((c) => `<th>${c.t}</th>`).join("")}</tr></thead><tbody>${rows.map((x) => `<tr>${r.cols.map((c) => `<td${["money", "date", "month", "num"].includes(c.f ?? "") ? ' class="n"' : ""}>${esc(show(c, x[c.k]))}</td>`).join("")}</tr>`).join("")}</tbody>
  <tfoot>${totals(r, rows).map((t) => `<tr>${r.cols.map((c, i) => `<td${c.f === "money" ? ' class="n"' : ""}>${c.f === "money" ? money(t.sums[c.k]) : i === 0 ? "المجموع — " + esc(t.cur) : ""}</td>`).join("")}</tr>`).join("")}</tfoot></table>${signs.length ? `<section class="signs">${signs.map((s) => `<div><b>${esc(s.title)}</b><p>${esc(s.name) || "................................"}</p></div>`).join("")}</section>` : ""}`, `<br>عدد السجلات: ${rows.length}`);
const LETTERHEAD = ["الجمهورية العربية السورية", "نقابة المحامين"];
export async function sendPdf(q: Q, reply: any, name: string, make: (head: string[]) => string, landscape: boolean) {
  const [h] = await q("SELECT value FROM settings WHERE key='report_letterhead'"), buf = await pdf(make(h?.value ?? LETTERHEAD), landscape);
  reply.header("content-type", "application/pdf").header("cache-control", "private, no-store").header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(name)}.pdf`);
  return reply.send(buf);
}
async function xlsx(r: Report, rows: any[], sub: string) {
  const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet(r.title.slice(0, 31), { views: [{ rightToLeft: true, state: "frozen", ySplit: 3 }] });
  ws.addRow([r.title]).font = { bold: true, size: 14 }; ws.addRow([sub]);
  ws.addRow(r.cols.map((c) => c.t)).font = { bold: true };
  for (const x of rows) ws.addRow(r.cols.map((c) => c.f === "money" || c.f === "num" ? (x[c.k] == null ? null : Number(x[c.k])) : c.f === "date" ? (x[c.k] ? new Date(x[c.k] + "T00:00:00Z") : null) : show(c, x[c.k])));
  for (const t of totals(r, rows)) ws.addRow(r.cols.map((c, i) => c.f === "money" ? t.sums[c.k] : i === 0 ? "المجموع — " + t.cur : null)).font = { bold: true };
  r.cols.forEach((c, i) => { const col = ws.getColumn(i + 1); col.width = c.k === "full_name" || c.k.includes("note") || c.k.includes("steps") ? 34 : 18; if (c.f === "money") col.numFmt = "#,##0.##"; if (c.f === "date") col.numFmt = "yyyy-mm-dd"; });
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: r.cols.length } };
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export async function reports(app: FastifyInstance) {
  route(app, "GET", "/reports", "reports.view", async () => Object.entries(REPORTS).filter(([, r]) => !r.perm).map(([key, r]) => ({ key, title: r.title, filters: r.filters })));
  const send = async (q: Q, key: string, f: any, u: any, reply: any) => {
    const src = Object.hasOwn(REPORTS, key) ? REPORTS[key] : notFound(), r = u.role === "lawyer" ? { ...src, cols: src.cols.filter((c) => c.k !== "heir_name") } : src; if (r.perm) must(u, r.perm); const rows = await r.run(q, f);
    const [b] = f.branch ? await q("SELECT name FROM branches WHERE id=$1::int", [f.branch]) : [], [l] = f.lawyer ? await q("SELECT full_name, bar_number FROM lawyers WHERE id=$1::bigint", [f.lawyer]) : [];
    const sub = [b && `الفرع: ${b.name}`, l && `${l.full_name} (${l.bar_number})`, f.month && `الشهر: ${String(f.month).slice(0, 7)}`, f.from && `من ${f.from}`, f.to && `إلى ${f.to}`, f.list && `القائمة: ${(await q("SELECT number FROM pay_lists WHERE id=$1::bigint", [f.list]))[0]?.number}`].filter(Boolean).join(" · ") || "جميع السجلات المتاحة";
    if (f.format !== "pdf" && f.format !== "xlsx") return { title: r.title, sub, cols: r.cols, rows: rows.slice(0, 500), total: rows.length, totals: totals(r, rows) };
    const cfg = Object.fromEntries((await q("SELECT key, value FROM settings WHERE key LIKE 'report_%'")).map((s) => [s.key, s.value]));
    const buf = f.format === "pdf" ? await pdf(html(r, rows, sub, u.role === "lawyer" ? "بوابة المحامي" : u.full_name, cfg.report_letterhead ?? LETTERHEAD, u.role === "lawyer" ? [] : cfg.report_signatures ?? [])) : await xlsx(r, rows, sub);
    reply.header("content-type", f.format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").header("cache-control", "private, no-store")
      .header("content-disposition", `${f.inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(r.title)}.${f.format}`);
    return reply.send(buf);
  };
  route(app, "GET", "/reports/:key", "reports.view", ({ q, u, req, query, reply }) => send(q, (req.params as any).key, query, u, reply));
  // المحامي يحمّل تقريره وحده؛ معرّفه من الجلسة لا من الطلب
  route(app, "GET", "/portal/reports/:key", "lawyer", ({ q, u, req, query, reply }) => { const key = (req.params as any).key; if (!["history", "payroll"].includes(key)) notFound(); return send(q, key, { format: query.format, lawyer: key === "history" ? u.lawyer_id : undefined }, u, reply); });
}
