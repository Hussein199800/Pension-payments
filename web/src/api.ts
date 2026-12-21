import { useCallback, useEffect, useRef, useState } from "react";
export const PREVIEW = !!import.meta.env.VITE_PREVIEW;
let csrf = ""; export const setCsrf = (t: string) => { csrf = t; };
export class ApiError extends Error { constructor(public status: number, m: string, public fields: Record<string, string> = {}) { super(m); } }

// ===== نسخة العرض: ردود مسجّلة من الخادم الحقيقي ببيانات تجريبية، للقراءة فقط =====
let fx: Record<string, any> = {};
export async function loadPreview(role: string) { fx = await (await fetch(`./preview/${role}.json`)).json(); }
const norm = (s: string) => s.replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه");
function previewGet(url: string) {
  if (url in fx) return structuredClone(fx[url]);
  const [path, qs] = url.split("?"), base = fx[path]; if (base === undefined) throw new ApiError(404, "هذه الصفحة غير مسجّلة في نسخة العرض");
  const out = structuredClone(base), f = new URLSearchParams(qs), rows: any[] | undefined = out.rows; if (!rows) return out;
  const br = fx["/meta"]?.branches.find((b: any) => String(b.id) === f.get("branch"))?.name, st = f.get("status")?.split(",");
  out.rows = rows.filter((r) => (!f.get("q") || norm(f.get("q")!).split(/\s+/).every((w) => norm(`${r.full_name} ${r.bar_number} ${r.number ?? ""}`).includes(w))) && (!br || r.branch === br) && (!st || st.includes(r.display_status ?? r.pension_status ?? r.status)) && (!f.get("kind") || r.kind === f.get("kind")) && (!f.get("month") || r.month === f.get("month")) && (!f.get("stage") || r.status === f.get("stage")) && (!f.get("list") || String(r.list_id) === f.get("list")));
  out.total = out.rows.length; return out;
}
export async function api<T = any>(url: string, body?: unknown, method = body === undefined ? "GET" : "POST"): Promise<T> {
  if (PREVIEW) { if (method === "GET") return previewGet(url); throw new ApiError(400, "نسخة عرض: الحفظ معطّل هنا، ويعمل في النظام المنصّب"); }
  const isForm = body instanceof FormData;
  const r = await fetch("/api" + url, { method, headers: { ...(csrf && { "x-csrf-token": csrf }), ...(body !== undefined && !isForm && { "content-type": "application/json" }) }, body: body === undefined ? undefined : isForm ? body : JSON.stringify(body) }).catch(() => { throw new ApiError(0, "تعذر الاتصال بالخادم. تحقق من الشبكة ثم أعد المحاولة"); });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { if (r.status === 401 && !url.startsWith("/auth/")) window.dispatchEvent(new Event("sba:signed-out")); throw new ApiError(r.status, j.error ?? "حدث خطأ غير متوقع", j.fields); }
  return j;
}
export async function download(url: string, print = false) {
  if (PREVIEW) throw new ApiError(400, "نسخة عرض: تنزيل الملفات متاح في النظام المنصّب");
  const w = print ? window.open("", "_blank") : null, r = await fetch("/api" + url);
  if (!r.ok) { w?.close(); throw new ApiError(r.status, (await r.json().catch(() => ({}))).error ?? "تعذر تنزيل الملف"); }
  const u = URL.createObjectURL(await r.blob());
  if (w) w.location.href = u; else { const a = document.createElement("a"); a.href = u; a.download = decodeURIComponent(/filename\*=UTF-8''([^;]+)/.exec(r.headers.get("content-disposition") ?? "")?.[1] ?? "file"); a.click(); }
  setTimeout(() => URL.revokeObjectURL(u), 60000);
}
export function useGet<T = any>(url: string | null) {
  const [s, set] = useState<{ data?: T; error?: string; loading: boolean }>({ loading: !!url }); const n = useRef(0);
  const load = useCallback(async () => { if (!url) return; const k = ++n.current; set((p) => ({ ...p, loading: true, error: undefined })); try { const data = await api<T>(url); if (k === n.current) set({ data, loading: false }); } catch (e: any) { if (k === n.current) set({ error: e.message, loading: false }); } }, [url]);
  useEffect(() => { load(); }, [load]); return { ...s, reload: load };
}
// ===== التوجيه بالـhash: يعمل على أي استضافة ثابتة =====
export const go = (p: string) => { location.hash = p; };
export function useRoute() {
  const [h, set] = useState(location.hash.slice(1) || "/"); useEffect(() => { const f = () => { set(location.hash.slice(1) || "/"); }; addEventListener("hashchange", f); return () => removeEventListener("hashchange", f); }, []);
  const [path, qs = ""] = h.split("?"); return { path, query: Object.fromEntries(new URLSearchParams(qs)) as Record<string, string> };
}
export const qstr = (o: Record<string, any>) => { const s = new URLSearchParams(Object.entries(o).filter(([, v]) => v !== "" && v != null) as any).toString(); return s ? "?" + s : ""; };
