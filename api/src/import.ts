import type { FastifyInstance } from "fastify";
import ExcelJS from "exceljs";
import { bad, HttpError, notFound } from "./db.ts";
import { readForm } from "./files.ts";
import { route } from "./http.ts";
import { blindIndex, encText, sha256 } from "./security.ts";

const FIELDS: { k: string; t: string; alias?: string[]; type?: "date" | "money"; req?: boolean }[] = [
  { k: "bar_number", t: "الرقم النقابي", alias: ["رقم المحامي", "رقم النقابي", "الرقم"], req: true }, { k: "full_name", t: "الاسم الكامل", alias: ["الاسم", "اسم المحامي", "الاسم والشهرة"], req: true }, { k: "branch", t: "الفرع", alias: ["فرع", "المحافظة"], req: true },
  { k: "father_name", t: "اسم الأب" }, { k: "mother_name", t: "اسم الأم" }, { k: "national_id", t: "الرقم الوطني" }, { k: "birth_date", t: "تاريخ الميلاد", type: "date" }, { k: "phone", t: "الهاتف", alias: ["رقم الهاتف", "الموبايل", "الجوال"] }, { k: "address", t: "العنوان" },
  { k: "enrolled_on", t: "تاريخ الانتساب", alias: ["تاريخ حلف اليمين"], type: "date" }, { k: "master_on", t: "تاريخ القيد أستاذاً", type: "date" }, { k: "retired_on", t: "تاريخ التقاعد", type: "date" }, { k: "decision_number", t: "رقم القرار", alias: ["رقم قرار الإحالة"] }, { k: "decision_date", t: "تاريخ القرار", type: "date" },
  { k: "start_on", t: "بدء الاستحقاق", alias: ["تاريخ بدء الاستحقاق"], type: "date" }, { k: "amount", t: "قيمة الراتب", alias: ["الراتب", "الراتب التقاعدي"], type: "money" }, { k: "currency", t: "العملة" },
  { k: "payout_provider", t: "المصرف", alias: ["اسم المصرف", "البنك"] }, { k: "account", t: "رقم الحساب", alias: ["رقم الحساب المصرفي", "الحساب"] },
];
const digits = (s: string) => s.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
export const norm = (s: string) => digits(s).replace(/[\u064B-\u0652\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim();
const text = (v: any): string => v == null ? "" : v instanceof Date ? v.toISOString().slice(0, 10) : typeof v === "object" ? text(v.result ?? v.text ?? v.richText?.map((r: any) => r.text).join("") ?? "") : digits(String(v)).trim();
/** يقبل yyyy-mm-dd أو يوم/شهر/سنة. لا يخمّن: أي صيغة أخرى خطأ يراجعه الموظف. */
export function parseDate(v: any): string | null | undefined {
  const s = text(v); if (!s) return null;
  let m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/), y, mo, d;
  if (m) [, y, mo, d] = m; else if ((m = s.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/))) [, d, mo, y] = m; else return undefined;
  const iso = `${y}-${mo!.padStart(2, "0")}-${d!.padStart(2, "0")}`, t = new Date(iso + "T00:00:00Z");
  return !isNaN(+t) && t.toISOString().startsWith(iso) && +y! > 1900 && +y! < 2100 ? iso : undefined;
}
export function parseMoney(v: any): string | null | undefined {
  const s = text(v).replace(/[,٬\s]/g, "").replace("٫", "."); if (!s) return null;
  return /^\d{1,13}(\.\d{1,2})?$/.test(s) && Number(s) > 0 ? s : undefined;
}

export async function importer(app: FastifyInstance) {
  route(app, "GET", "/import/template", "import.run", async ({ reply }) => {
    const wb = new ExcelJS.Workbook(), ws = wb.addWorksheet("المتقاعدون", { views: [{ rightToLeft: true, state: "frozen", ySplit: 1 }] });
    ws.addRow(FIELDS.map((f) => f.t)).font = { bold: true }; FIELDS.forEach((_, i) => { ws.getColumn(i + 1).width = 20; ws.getColumn(i + 1).numFmt = "@"; });
    reply.header("content-type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet").header("content-disposition", "attachment; filename=import-template.xlsx");
    return reply.send(Buffer.from(await wb.xlsx.writeBuffer()));
  });
  route(app, "POST", "/import/preview", "import.run", async ({ q, u, req }) => {
    const { file } = await readForm(req), wb = new ExcelJS.Workbook();
    try { await wb.xlsx.load(file.data as any); } catch { bad("تعذر قراءة الملف. احفظه بصيغة xlsx وأعد المحاولة"); }
    const branches = new Map((await q("SELECT id, name FROM branches")).map((b) => [norm(b.name), b.id as number]));
    const known = new Set((await q("SELECT branch_id||'/'||bar_number k FROM lawyers")).map((r) => r.k)), ids = new Set((await q("SELECT national_id_hash h FROM lawyers WHERE national_id_hash IS NOT NULL")).map((r) => r.h));
    const rows: any[] = []; const skipped: string[] = [];
    for (const ws of wb.worksheets) {
      // صف العناوين قد لا يكون الأول في ملفات الفروع
      let head = 0, map: Record<string, number> = {};
      for (let r = 1; r <= Math.min(15, ws.rowCount) && !head; r++) {
        const m: Record<string, number> = {};
        ws.getRow(r).eachCell((c, i) => { const h = norm(text(c.value)), f = FIELDS.find((f) => [f.t, ...(f.alias ?? [])].some((a) => norm(a) === h)); if (f && !(f.k in m)) m[f.k] = i; });
        if (m.bar_number && m.full_name) { head = r; map = m; }
      }
      if (!head) { skipped.push(ws.name); continue; }
      const sheetBranch = branches.get(norm(ws.name).replace(/^فرع /, ""));
      for (let r = head + 1; r <= ws.rowCount; r++) {
        const row = ws.getRow(r), get = (k: string) => map[k] ? row.getCell(map[k]).value : null;
        if (!text(get("bar_number")) && !text(get("full_name"))) continue;
        const errors: string[] = [], v: any = {};
        for (const f of FIELDS) {
          const raw = get(f.k), x = f.type === "date" ? parseDate(raw) : f.type === "money" ? parseMoney(raw) : text(raw) || null;
          if (x === undefined) errors.push(`${f.t}: قيمة غير مفهومة «${text(raw)}»`); else if (x === null && f.req && !(f.k === "branch" && sheetBranch)) errors.push(`${f.t}: مفقود`);
          v[f.k] = x ?? null;
        }
        v.branch_id = v.branch ? branches.get(norm(v.branch).replace(/^فرع /, "")) : sheetBranch;
        if (v.branch && !v.branch_id) errors.push(`الفرع غير معروف: ${v.branch}`);
        const key = `${v.branch_id}/${v.bar_number}`;
        if (v.branch_id && v.bar_number) { if (known.has(key)) errors.push("مكرر: الرقم النقابي مسجّل مسبقاً في هذا الفرع أو مكرر في الملف"); known.add(key); }
        if (v.national_id) { if (!/^\d{8,14}$/.test(v.national_id)) errors.push("الرقم الوطني غير صالح"); else { v.nh = blindIndex(v.national_id); v.ne = encText(v.national_id); if (ids.has(v.nh)) errors.push("مكرر: الرقم الوطني"); ids.add(v.nh); } }
        delete v.national_id;
        if (v.account || v.payout_provider) { const a = (v.account ?? "").replace(/[\s-]/g, ""); if (!v.payout_provider || !/^[A-Za-z0-9]{4,40}$/.test(a)) errors.push("طريقة الصرف تتطلب اسم المصرف ورقم حساب صالحاً معاً"); else if (!v.amount) errors.push("طريقة الصرف تتطلب راتباً قائماً"); else { v.ae = encText(a); v.a4 = a.slice(-4); } }
        delete v.account;
        if ((v.amount || v.start_on || v.currency) && !(v.amount && v.start_on && v.currency)) errors.push("بيانات الراتب تتطلب القيمة وتاريخ بدء الاستحقاق والعملة معاً");
        if (v.enrolled_on && v.retired_on && v.retired_on < v.enrolled_on) errors.push("تاريخ التقاعد يسبق تاريخ الانتساب");
        rows.push({ sheet: ws.name, row: r, v, errors });
      }
    }
    if (!rows.length) bad("لم يُعثر على صفوف. تأكد من وجود عمودي «الرقم النقابي» و«الاسم الكامل»");
    const summary = { total: rows.length, valid: rows.filter((r) => !r.errors.length).length, invalid: rows.filter((r) => r.errors.length).length, with_pension: rows.filter((r) => !r.errors.length && r.v.amount).length, skipped };
    const [b] = await q("INSERT INTO import_batches(file_name,sha256,rows,summary,created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id", [file.name, sha256(file.data), JSON.stringify(rows), JSON.stringify(summary), u.id]);
    const pub = (r: any) => ({ sheet: r.sheet, row: r.row, errors: r.errors, bar_number: r.v.bar_number, full_name: r.v.full_name, branch: r.v.branch ?? r.sheet, retired_on: r.v.retired_on, start_on: r.v.start_on, amount: r.v.amount, currency: r.v.currency });
    return { id: b.id, summary, errors: rows.filter((r) => r.errors.length).slice(0, 500).map(pub), sample: rows.filter((r) => !r.errors.length).slice(0, 20).map(pub) };
  });
  route(app, "POST", "/import/:id/commit", "import.run", async ({ q, u, id }) => {
    const [b] = await q("SELECT * FROM import_batches WHERE id=$1 FOR UPDATE", [id]);
    if (!b) return notFound(); if (b.committed_at) throw new HttpError(409, "سبق تنفيذ هذه الدفعة");
    let n = 0, pensions = 0;
    for (const { v, errors } of b.rows) {
      if (errors.length) continue;
      const [l] = await q(`INSERT INTO lawyers(bar_number,branch_id,full_name,father_name,mother_name,national_id_enc,national_id_hash,birth_date,phone,address,enrolled_on,retired_on,decision_number,decision_date,extra,master_on)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING id`, [v.bar_number, v.branch_id, v.full_name, v.father_name, v.mother_name, v.ne ?? null, v.nh ?? null, v.birth_date, v.phone, v.address, v.enrolled_on, v.retired_on, v.decision_number, v.decision_date, JSON.stringify({ import_batch: id }), v.master_on]);
      n++;
      if (v.amount) {
        const [p] = await q("INSERT INTO pensions(lawyer_id,start_on) VALUES ($1,$2) RETURNING id", [l.id, v.start_on]);
        await q("INSERT INTO pension_amounts(pension_id,amount,currency,effective_from,reason,decision_ref,created_by) VALUES ($1,$2,$3,$4,'مستورد من ملفات Excel',$5,$6)", [p.id, v.amount, v.currency, v.start_on, v.decision_number, u.id]); pensions++;
        if (v.ae) await q("INSERT INTO payout_methods(pension_id,method,provider,account_enc,account_last4,note,created_by) VALUES ($1,'bank',$2,$3,$4,'مستورد من ملفات Excel',$5)", [p.id, v.payout_provider, v.ae, v.a4, u.id]);
      }
    }
    await q("UPDATE import_batches SET committed_at=now(), committed_by=$2 WHERE id=$1", [id, u.id]);
    return { lawyers: n, pensions };
  });
  route(app, "GET", "/import", "import.run", ({ q }) => q("SELECT i.id, i.file_name, i.summary, i.created_at, i.committed_at, u.full_name created_by FROM import_batches i JOIN users u ON u.id=i.created_by ORDER BY i.id DESC LIMIT 50"));
}
