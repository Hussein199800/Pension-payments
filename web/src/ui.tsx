import { createContext, useContext, useEffect, useId, useRef, useState, type ReactNode, type FormEvent } from "react";
import { createRoot } from "react-dom/client";
import { ApiError, go, qstr } from "./api";

export type Me = { id: number; full_name: string; username: string; role: "admin" | "central" | "branch" | "lawyer"; branch: string | null; branch_id: number | null; permissions: string[]; must_change_password: boolean; unread: number; csrf: string };
export const App = createContext<{ me: Me; meta: any; refresh: () => void }>(null as any);
export const useApp = () => useContext(App); export const useCan = () => { const { me } = useApp(); return (p: string) => me.permissions.includes(p); };

const MONTHS = ["كانون الثاني", "شباط", "آذار", "نيسان", "أيار", "حزيران", "تموز", "آب", "أيلول", "تشرين الأول", "تشرين الثاني", "كانون الأول"];
export const monthName = (d?: string | null) => (d ? `${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}` : "—");
export const todayISO = () => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus" }).format(new Date());
export const digits = (s: string) => s.replace(/[٠-٩]/g, (d) => String("٠١٢٣٤٥٦٧٨٩".indexOf(d))).replace(/[۰-۹]/g, (d) => String("۰۱۲۳۴۵۶۷۸۹".indexOf(d)));
export const D = ({ v, time }: { v?: string | null; time?: boolean }) => { if (!v) return <>—</>; const s = v.length > 10 ? new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus", ...(time ? { dateStyle: "short", timeStyle: "short", hour12: false } : {}) } as any).format(new Date(v)) : v; return <bdi className="num">{s.replace(/-/g, "/").replace(",", "")}</bdi>; };
/** يعزل التواريخ والمراجع اللاتينية داخل النص العربي كي لا ينقلب ترتيبها. */
export const txt = (s?: string | null) => (s ?? "").replace(/(?<![\w-])\d{4}-\d{2}(-\d{2})?(?![\w-])/g, (d) => `\u2066${d.replace(/-/g, "/")}\u2069`).replace(/(?<![\w-])[A-Za-z]+(-\w+)+/g, "\u2066$&\u2069");
export const money = (v: any) => Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
export const M = ({ v, c }: { v: any; c?: string | null }) => v == null ? <>—</> : <span className="money"><bdi className="num">{money(v)}</bdi>{c && <small> {c}</small>}</span>;

const TONE: Record<string, string> = { paid: "ok", active: "ok", completed: "ok", accepted: "ok", approved: "info", listed: "info", part: "info", sent: "info", received: "info", under_study: "info", calculated: "info", due: "mute", ended: "mute", reported: "warn", confirmed: "info", registered: "mute", initial_review: "mute", pending: "mute", late: "warn", returned: "warn", suspended: "bad", rejected: "bad", cancelled: "bad" };
const ICON: Record<string, string> = { ok: "✓", info: "◷", mute: "○", warn: "!", bad: "✕" };
export const Badge = ({ s, map }: { s: string; map: Record<string, string> }) => <span className={"badge " + (TONE[s] ?? "mute")}><i aria-hidden>{ICON[TONE[s] ?? "mute"]}</i>{map[s] ?? s}</span>;
export const DOC = { pending: "قيد التدقيق", accepted: "مقبولة", rejected: "مرفوضة" };

const P: Record<string, string> = { home: "M4 11l8-7 8 7v9H4zM10 20v-6h4v6", people2: "M8 10a3 3 0 100-6 3 3 0 000 6zM16 10a3 3 0 100-6 3 3 0 000 6zM12 17a2.5 2.5 0 100-5 2.5 2.5 0 000 5zM3 18c0-3 2-5 5-5M21 18c0-3-2-5-5-5M8 21c0-2 2-4 4-4s4 2 4 4", people: "M9 11a4 4 0 100-8 4 4 0 000 8zM2 21c0-4 3-7 7-7s7 3 7 7M17 4a4 4 0 010 7M19 14c2 1 3 4 3 7", file: "M6 2h8l5 5v15H6zM14 2v5h5M9 13h7M9 17h7", cash: "M2 6h20v12H2zM12 15a3 3 0 100-6 3 3 0 000 6zM6 9v6M18 9v6", stop: "M12 22a10 10 0 100-20 10 10 0 000 20zM9 8v8M15 8v8", mail: "M3 5h18v14H3zM3 6l9 7 9-7", chart: "M4 20V10M10 20V4M16 20v-7M22 20H2", up: "M12 16V4M7 9l5-5 5 5M4 20h16", gear: "M12 15a3 3 0 100-6 3 3 0 000 6zM12 2v4M12 18v4M2 12h4M18 12h4M5 5l3 3M16 16l3 3M19 5l-3 3M8 16l-3 3", shield: "M12 2l8 3v6c0 5-3 9-8 11-5-2-8-6-8-11V5zM9 12l2 2 4-4", users: "M12 12a4 4 0 100-8 4 4 0 000 8zM4 21c0-4 4-7 8-7s8 3 8 7", bell: "M6 17V11a6 6 0 1112 0v6l2 2H4zM10 21h4", menu: "M4 6h16M4 12h16M4 18h16", out: "M10 4H4v16h6M14 8l-4 4 4 4M10 12h11", print: "M7 8V3h10v5M7 17H4V8h16v9h-3M7 14h10v7H7z", calc: "M6 2h12v20H6zM9 6h6v3H9zM9 13h1M14 13h1M9 17h1M14 17h1", book: "M12 6c-2-2-5-2-8-2v15c3 0 6 0 8 2 2-2 5-2 8-2V4c-3 0-6 0-8 2zM12 6v15", gift: "M3 9h18v4H3zM5 13h14v8H5zM12 9v12M12 9c-5 0-6-6-3-6 2 0 3 3 3 6zM12 9c5 0 6-6 3-6-2 0-3 3-3 6z", route: "M6 20a2 2 0 100-4 2 2 0 000 4zM18 8a2 2 0 100-4 2 2 0 000 4zM8 18h7a4 4 0 000-8H9a4 4 0 010-8h7" };
export const Icon = ({ n }: { n: string }) => <svg className="icon" viewBox="0 0 24 24" aria-hidden><path d={P[n]} /></svg>;

// ===== رسائل ونوافذ =====
export function toast(m: string, bad = false) { let h = document.getElementById("toasts"); if (!h) { h = document.createElement("div"); h.id = "toasts"; h.setAttribute("role", "status"); h.setAttribute("aria-live", "polite"); document.body.append(h); } const e = document.createElement("div"); e.className = "toast" + (bad ? " bad" : ""); e.textContent = m; h.append(e); setTimeout(() => e.remove(), bad ? 8000 : 4500); }
export function Modal({ title, onClose, children, wide }: { title: string; onClose: () => void; children: ReactNode; wide?: boolean }) {
  const r = useRef<HTMLDialogElement>(null), id = useId(); useEffect(() => { r.current?.showModal(); }, []);
  return <dialog ref={r} className={wide ? "wide" : ""} aria-labelledby={id} onCancel={(e) => { e.preventDefault(); onClose(); }}><header><h2 id={id}>{title}</h2><button className="x" onClick={onClose} aria-label="إغلاق">✕</button></header>{children}</dialog>;
}
export function confirmBox(title: string, text: string, yes: string, danger = false) { return new Promise<boolean>((res) => { const h = document.createElement("div"); document.body.append(h); const root = createRoot(h), end = (v: boolean) => { root.unmount(); h.remove(); res(v); }; root.render(<Modal title={title} onClose={() => end(false)}><p>{text}</p><footer><button className={"btn " + (danger ? "danger" : "primary")} onClick={() => end(true)}>{yes}</button><button className="btn" onClick={() => end(false)}>تراجع</button></footer></Modal>); }); }
export async function run(f: () => Promise<any>, done?: string) { try { const r = await f(); if (done) toast(done); return r ?? true; } catch (e: any) { toast(e.message, true); return null; } }

// ===== النماذج =====
type FP = { name: string; label: string; type?: string; value?: any; required?: boolean; hint?: string; options?: { v: any; t: string }[]; rows?: number; full?: boolean; num?: boolean; placeholder?: string; min?: string; max?: string; onChange?: (v: string) => void };
const Errs = createContext<Record<string, string>>({});
export function Field({ name, label, type = "text", value, required, hint, options, rows, full, num, onChange, ...x }: FP) {
  const id = useId(), err = useContext(Errs)[name], c = { id, name, required, "aria-invalid": !!err || undefined, "aria-describedby": hint || err ? id + "h" : undefined, ...x };
  if (type === "checkbox") return <label className={"check" + (full ? " full" : "")}><input type="checkbox" name={name} defaultChecked={!!value} onChange={(e) => onChange?.(e.target.checked ? "1" : "")} /><span>{label}{hint && <small>{hint}</small>}</span></label>;
  return <div className={"field" + (full ? " full" : "")}><label htmlFor={id}>{label}{required && <b aria-hidden> *</b>}</label>
    {options ? <select {...c} defaultValue={value ?? ""} onChange={(e) => onChange?.(e.target.value)}><option value="">اختر…</option>{options.map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}</select>
      : rows ? <textarea {...c} rows={rows} defaultValue={value ?? ""} /> : <input {...c} type={type} inputMode={num ? "decimal" : undefined} className={num || type === "date" ? "ltr" : undefined} defaultValue={value ?? ""} onInput={num ? (e) => { const t = e.currentTarget; t.value = digits(t.value).replace(/[^\d.]/g, ""); } : undefined} onChange={(e) => onChange?.(e.target.value)} />}
    {(hint || err) && <small id={id + "h"} className={err ? "err" : ""}>{err ?? hint}</small>}</div>;
}
export function Form({ onSubmit, children, submit, tone = "primary", onCancel }: { onSubmit: (v: Record<string, any>, f: HTMLFormElement) => Promise<any>; children: ReactNode; submit: string; tone?: string; onCancel?: () => void }) {
  const [busy, setBusy] = useState(false), [errs, setErrs] = useState<Record<string, string>>({}), [msg, setMsg] = useState("");
  const go = async (e: FormEvent<HTMLFormElement>) => { e.preventDefault(); const f = e.currentTarget, v: Record<string, any> = {}; for (const el of Array.from(f.elements) as any[]) { if (!el.name || el.type === "radio" && !el.checked) continue; if (el.dataset.multi) { v[el.name] ??= []; if (el.checked) v[el.name].push(el.value); } else v[el.name] = el.type === "checkbox" ? el.checked : el.type === "file" ? el.files[0] : el.value; }
    setBusy(true); setErrs({}); setMsg(""); try { await onSubmit(v, f); } catch (x: any) { setMsg(x.message); if (x instanceof ApiError) setErrs(x.fields ?? {}); } finally { setBusy(false); } };
  return <Errs.Provider value={errs}><form onSubmit={go}><div className="grid">{children}</div>{msg && <p className="alert bad" role="alert">{msg}</p>}<footer><button className={"btn " + tone} disabled={busy}>{busy ? "جارٍ التنفيذ…" : submit}</button>{onCancel && <button type="button" className="btn" onClick={onCancel}>إلغاء</button>}</footer></form></Errs.Provider>;
}
export const Checks = ({ name, label, items, value = [] }: { name: string; label: string; items: { id: any; name: string }[]; value?: any[] }) => <fieldset className="full"><legend>{label}</legend><div className="checks">{items.map((i) => <label className="check" key={i.id}><input type="checkbox" name={name} value={i.id} data-multi="1" defaultChecked={value.includes(i.id)} /><span>{i.name}</span></label>)}</div></fieldset>;

// ===== عرض البيانات =====
export const Head = ({ title, sub, children }: { title: ReactNode; sub?: ReactNode; children?: ReactNode }) => <header className="head"><div><h1>{title}</h1>{sub && <p>{sub}</p>}</div>{children && <div className="actions">{children}</div>}</header>;
export const Panel = ({ title, children, side, id }: { title?: ReactNode; children: ReactNode; side?: ReactNode; id?: string }) => <section className="panel" id={id}>{title && <header><h2>{title}</h2>{side}</header>}{children}</section>;
export const State = ({ g, children }: { g: { data?: any; error?: string; loading: boolean; reload: () => void }; children: (d: any) => ReactNode }) => g.error ? <div className="empty"><p>{g.error}</p><button className="btn" onClick={g.reload}>إعادة المحاولة</button></div> : !g.data ? <div className="empty" aria-busy><span className="spin" />جارٍ التحميل…</div> : <div aria-busy={g.loading || undefined}>{children(g.data)}</div>;
type Col = { t: string; r: (x: any) => ReactNode; end?: boolean };
export function Table({ cols, rows, empty = "لا توجد سجلات", href, select }: { cols: Col[]; rows: any[]; empty?: string; href?: (x: any) => string; select?: { ids: Set<number>; set: (s: Set<number>) => void } }) {
  if (!rows.length) return <div className="empty"><p>{empty}</p></div>;
  const all = select && rows.every((r) => select.ids.has(r.id));
  return <div className="table"><table><thead><tr>{select && <th className="sel"><input type="checkbox" aria-label="تحديد الصفحة" checked={!!all} onChange={() => { const s = new Set(select.ids); rows.forEach((r) => (all ? s.delete(r.id) : s.add(r.id))); select.set(s); }} /></th>}{cols.map((c) => <th key={c.t} className={c.end ? "end" : ""}>{c.t}</th>)}</tr></thead>
    <tbody>{rows.map((x, i) => <tr key={x.id ?? i}>{select && <td className="sel"><input type="checkbox" aria-label={"تحديد " + (x.full_name ?? "")} checked={select.ids.has(x.id)} onChange={() => { const s = new Set(select.ids); s.has(x.id) ? s.delete(x.id) : s.add(x.id); select.set(s); }} /></td>}{cols.map((c, j) => <td key={c.t} data-t={c.t} className={c.end ? "end" : ""}><div>{j === 0 && href ? <a href={"#" + href(x)}>{c.r(x)}</a> : c.r(x)}</div></td>)}</tr>)}</tbody></table></div>;
}
export function Pager({ d, path, query }: { d: { total: number; page: number; size: number }; path: string; query: any }) {
  const last = Math.max(1, Math.ceil(d.total / d.size)); return <nav className="pager" aria-label="الصفحات"><span>{money(d.total)} سجل</span>{last > 1 && <><button className="btn sm" disabled={d.page <= 1} onClick={() => go(path + qstr({ ...query, page: d.page - 1 }))}>السابق</button><span>صفحة {d.page} من {last}</span><button className="btn sm" disabled={d.page >= last} onClick={() => go(path + qstr({ ...query, page: d.page + 1 }))}>التالي</button></>}</nav>;
}
export type Filter = { k: string; label: string; options: { v: any; t: string }[]; hide?: boolean; def?: string };
/** الفلاتر محفوظة في الرابط، فتبقى عند الرجوع ويمكن مشاركتها. */
export function Filters({ path, query, search, items = [] }: { path: string; query: any; search?: string; items?: Filter[] }) {
  const [q, setQ] = useState(query.q ?? ""), first = useRef(true); const put = (o: any) => go(path + qstr({ ...query, page: "", ...o }));
  useEffect(() => { setQ(query.q ?? ""); }, [query.q]); useEffect(() => { if (first.current) { first.current = false; return; } if (q === (query.q ?? "")) return; const t = setTimeout(() => put({ q }), 300); return () => clearTimeout(t); }, [q]);
  const on = Object.keys(query).filter((k) => !["page", "tab", "view"].includes(k) && query[k]).length;
  return <div className="filters" role="search">{search && <input type="search" value={q} placeholder={search} aria-label={search} onChange={(e) => setQ(digits(e.target.value))} />}{items.filter((i) => !i.hide).map((i) => <select key={i.k} aria-label={i.label} value={query[i.k] ?? ""} onChange={(e) => put({ [i.k]: e.target.value })} className={query[i.k] ? "on" : ""}><option value="">{i.def ?? i.label + ": الكل"}</option>{i.options.map((o) => <option key={o.v} value={o.v}>{o.t}</option>)}</select>)}{on > 0 && <button className="btn sm ghost-bad" onClick={() => { setQ(""); go(path + qstr({ view: query.view })); }}>مسح الفلاتر</button>}</div>;
}
export const Tabs = ({ items, cur, href }: { items: { k: string; t: string; n?: number }[]; cur: string; href: (k: string) => string }) => { const r = useRef<HTMLElement>(null); useEffect(() => { const n = r.current, a = n?.querySelector<HTMLElement>("[aria-current]"); if (n && a) n.scrollLeft += a.getBoundingClientRect().left - n.getBoundingClientRect().left - (n.clientWidth - a.offsetWidth) / 2; }, [cur]); return <nav ref={r} className="tabs" aria-label="أقسام الصفحة">{items.map((i) => <a key={i.k} href={"#" + href(i.k)} aria-current={cur === i.k ? "page" : undefined}>{i.t}{!!i.n && <b>{i.n}</b>}</a>)}</nav>; };
export const DL = ({ items }: { items: [string, ReactNode][] }) => <dl className="dl">{items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v || "—"}</dd></div>)}</dl>;
export const Timeline = ({ rows }: { rows: any[] }) => <ol className="timeline">{[...rows].reverse().map((e) => <li key={e.id}><div><b>{e.action}</b><D v={e.at} time /></div>{e.note && <p>{txt(e.note)}</p>}{e.actor && <small>{e.actor}</small>}</li>)}</ol>;

/** مسار الراتب: يُظهر أن الاعتماد والإدراج ليسا صرفاً. */
const STEPS = [["due", "مستحق"], ["approved", "معتمد"], ["listed", "في القائمة"], ["paid", "صُرف"]];
export function PayTrack({ p }: { p: any }) { const off = p.status === "suspended" || p.status === "cancelled", i = STEPS.findIndex(([k]) => k === p.status);
  return <ol className={"track" + (off ? " off" : "")} aria-label="مسار الراتب">{STEPS.map(([k, t], j) => <li key={k} className={!off && j <= i ? (k === "paid" ? "done paid" : "done") : ""} aria-current={j === i ? "step" : undefined}><i />{t}</li>)}</ol>; }
const STAGES: [string, string][] = [["registered", "تسجيل الطلب"], ["initial_review", "تدقيق الفرع"], ["sent", "الإرسال إلى المركزية"], ["received", "استلام المركزية"], ["under_study", "دراسة الطلب"], ["calculated", "احتساب الراتب"], ["approved", "اعتماد القرار"], ["completed", "بدء الاستحقاق"]];
export function AppTrack({ status }: { status: string }) { const back = status === "returned", rej = status === "rejected", i = STAGES.findIndex(([k]) => k === (back ? "under_study" : status));
  if (rej) return <p className="alert bad">رُفض هذا الطلب. السبب مذكور في السجل الزمني.</p>;
  return <ol className="stages">{STAGES.map(([k, t], j) => <li key={k} className={j < i || status === "completed" ? "done" : j === i ? (back ? "back" : "now") : ""} aria-current={j === i ? "step" : undefined}><i>{j < i || status === "completed" ? "✓" : j + 1}</i><span>{j === i && back ? "ينتظر استكمال الوثائق" : t}</span></li>)}</ol>; }

export function Credentials({ c, onClose }: { c: { username: string; password: string }; onClose: () => void }) { return <Modal title="بيانات الدخول المؤقتة" onClose={onClose}><p>سلّمها لصاحب الحساب مباشرة. لن تظهر كلمة المرور مرة أخرى، وسيُطلب تغييرها عند أول دخول.</p><DL items={[["اسم المستخدم", <code>{c.username}</code>], ["كلمة المرور", <code>{c.password}</code>]]} /><footer><button className="btn primary" onClick={() => { navigator.clipboard?.writeText(`${c.username}\n${c.password}`).then(() => toast("نُسخت البيانات")); }}>نسخ</button><button className="btn" onClick={onClose}>تم التسليم</button></footer></Modal>; }
