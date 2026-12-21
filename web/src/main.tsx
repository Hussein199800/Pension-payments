import { useCallback, useEffect, useState } from "react"; import { createRoot } from "react-dom/client";
import "../../design/tokens.css"; import "./styles.css"; import logo from "../../design/logo.svg"; import icon from "../../design/icon.svg";
import { api, loadPreview, PREVIEW, setCsrf, useRoute, go } from "./api"; import { App, Field, Form, Icon, useApp, type Me } from "./ui";
import { Dashboard } from "./pages/dashboard"; import { LawyerFile, LawyerNew, Lawyers } from "./pages/lawyers"; import { ApplicationPage, Applications, ApplicationNew } from "./pages/applications";
import { ListPage, Payroll, Suspensions } from "./pages/payroll"; import { Account, Messages, Notifications, Password, Reports } from "./pages/common"; import { Audit, ImportPage, Settings, Users } from "./pages/admin"; import { Portal } from "./pages/portal"; import { Heirs } from "./pages/heirs"; import { Aids } from "./pages/aids"; import { Estimate } from "./pages/estimate"; import { Law } from "./pages/law";

export const prefs = { get: () => JSON.parse(localStorage.getItem("ret_prefs") ?? "{}"), apply() { const p = this.get(), d = document.documentElement; d.dataset.theme = p.theme ?? "light"; d.style.fontSize = { s: "15px", m: "16px", l: "18px" }[p.size as "s"] ?? "16px"; }, set(o: any) { localStorage.setItem("ret_prefs", JSON.stringify({ ...this.get(), ...o })); this.apply(); } };
prefs.apply();

const NAV: { g: string; items: [string, string, string, string?][] }[] = [
  { g: "العمل اليومي", items: [["/", "الرئيسية", "home"], ["/applications", "طلبات التقاعد", "file"], ["/lawyers", "ملفات المحامين", "people"], ["/messages", "المراسلات", "mail"]] },
  { g: "الرواتب", items: [["/payroll", "الرواتب والصرف", "cash"], ["/suspensions", "إيقاف الرواتب", "stop"], ["/heirs", "الوفيات والورثة", "people2"], ["/aids", "المعونات", "gift"]] },
  { g: "أدوات", items: [["/estimate", "تقدير المعاش", "calc"], ["/law", "المرجع القانوني", "book"]] },
  { g: "المتابعة", items: [["/reports", "التقارير", "chart", "reports.view"], ["/audit", "سجل العمليات", "shield", "audit.view"]] },
  { g: "الإدارة", items: [["/users", "المستخدمون والصلاحيات", "users", "users.manage"], ["/settings", "الإعدادات", "gear", "reference.manage"], ["/import", "استيراد Excel", "up", "import.run"]] },
];
const ROLE = { admin: "مدير النظام المركزي", central: "موظف المركزية", branch: "موظف فرع", lawyer: "محامٍ متقاعد" };

function Staff() {
  const { path, query } = useRoute(), { me } = useApp(), [open, setOpen] = useState(false); useEffect(() => { setOpen(false); scrollTo(0, 0); }, [path]);
  const [, a, b] = path.split("/"), id = Number(b);
  const page = a === "" ? <Dashboard query={query} /> : a === "lawyers" ? (b === "new" ? <LawyerNew /> : id ? <LawyerFile key={id} id={id} tab={query.tab} /> : <Lawyers query={query} />) : a === "applications" ? (b === "new" ? <ApplicationNew query={query} /> : id ? <ApplicationPage key={id} id={id} /> : <Applications query={query} />)
    : a === "payroll" ? (b === "lists" ? <ListPage id={Number(path.split("/")[3])} query={query} /> : <Payroll query={query} />) : a === "suspensions" ? <Suspensions query={query} /> : a === "heirs" ? <Heirs query={query} /> : a === "aids" ? <Aids query={query} /> : a === "estimate" ? <Estimate key={query.lawyer} query={query} /> : a === "law" ? <Law query={query} /> : a === "messages" ? <Messages query={query} /> : a === "reports" ? <Reports k={b} query={query} /> : a === "audit" ? <Audit query={query} /> : a === "users" ? <Users query={query} /> : a === "settings" ? <Settings tab={query.tab} /> : a === "import" ? <ImportPage /> : a === "notifications" ? <Notifications query={query} /> : a === "account" ? <Account /> : <div className="empty"><p>الصفحة غير موجودة</p><a className="btn" href="#/">إلى الرئيسية</a></div>;
  return <div className="shell"><aside className={open ? "open" : ""}><a className="brand" href="#/"><img src={icon} alt="" /><span><b>نقابة المحامين</b>منصة إدارة التقاعد</span></a>
    <nav aria-label="القائمة الرئيسية">{NAV.map((g) => { const items = g.items.filter((i) => !i[3] || me.permissions.includes(i[3])); return items.length ? <div key={g.g}><h2>{g.g}</h2>{items.map(([h, t, ic]) => <a key={h} href={"#" + h} aria-current={(h === "/" ? path === "/" : path === h || path.startsWith(h + "/")) ? "page" : undefined}><Icon n={ic} />{t}</a>)}</div> : null; })}</nav>
    <a className="who" href="#/account"><b>{me.full_name}</b><span>{me.branch ? "فرع " + me.branch : ROLE[me.role]}</span></a></aside>{open && <button className="scrim" aria-label="إغلاق القائمة" onClick={() => setOpen(false)} />}
    <div className="main"><div className="top"><button className="ic menu" aria-label="القائمة" onClick={() => setOpen(true)}><Icon n="menu" /></button><span className="scope">{me.branch ? "فرع " + me.branch : "النقابة المركزية"}</span><TopActions /></div><main>{page}</main></div></div>;
}
export function TopActions() { const { me, refresh } = useApp(); return <div className="tops"><a className="ic" href="#/notifications" aria-label={`الإشعارات، ${me.unread} غير مقروء`}><Icon n="bell" />{me.unread > 0 && <b>{me.unread}</b>}</a><button className="ic" aria-label="تسجيل الخروج" onClick={async () => { if (!PREVIEW) await api("/auth/logout", {}); go("/"); refresh(); if (PREVIEW) location.reload(); }}><Icon n="out" /></button></div>; }

function Login({ done }: { done: () => void }) {
  return <div className="login"><section><img src={logo} alt="" /><p>الجمهورية العربية السورية — نقابة المحامين</p><h1>منصة إدارة التقاعد</h1><p className="lead">ملفات التقاعد ورواتبها، من الفرع إلى المركزية إلى يد صاحبها.</p></section>
    <div className="card">{PREVIEW ? <><h2>نسخة عرض</h2><p>كل الأسماء والأرقام هنا تجريبية. اختر الدور الذي تريد رؤية واجهته.</p><div className="roles">{Object.entries(ROLE).map(([k, t]) => <button key={k} className="btn" onClick={() => { sessionStorage.setItem("ret_role", k); done(); }}>{t}</button>)}</div></>
      : <><h2>تسجيل الدخول</h2><Form submit="دخول" onSubmit={async (v) => { await api("/auth/login", v); go("/"); done(); }}><Field full name="username" label="اسم المستخدم" required /><Field full name="password" label="كلمة المرور" type="password" required /></Form><p className="muted">نسيت كلمة المرور؟ راجع فرعك أو مدير النظام لإصدار كلمة مؤقتة.</p></>}</div></div>;
}
function Root() {
  const [s, set] = useState<{ me?: Me; meta?: any; ready: boolean }>({ ready: false });
  const refresh = useCallback(async () => { try { if (PREVIEW) { const r = sessionStorage.getItem("ret_role"); if (!r) return set({ ready: true }); await loadPreview(r); } const me = await api<Me>("/auth/me"); setCsrf(me.csrf); set({ me, meta: me.must_change_password ? null : await api("/meta"), ready: true }); } catch { setCsrf(""); set({ ready: true }); } }, []);
  useEffect(() => { refresh(); const f = () => set({ ready: true }); addEventListener("sba:signed-out", f); return () => removeEventListener("sba:signed-out", f); }, [refresh]);
  if (!s.ready) return <div className="empty"><span className="spin" /></div>; if (!s.me) return <Login done={refresh} />;
  return <App.Provider value={{ me: s.me, meta: s.meta, refresh }}>{PREVIEW && <div className="demo">نسخة عرض — كل البيانات تجريبية، والحفظ معطّل. <button onClick={() => { sessionStorage.removeItem("ret_role"); location.hash = ""; location.reload(); }}>تبديل الدور</button></div>}
    {s.me.must_change_password ? <div className="login"><div className="card"><h2>اختر كلمة مرور جديدة</h2><p>كلمة المرور الحالية مؤقتة، ولا يمكن المتابعة بها.</p><Password done={refresh} /></div></div> : s.me.role === "lawyer" ? <Portal /> : <Staff />}</App.Provider>;
}
createRoot(document.getElementById("root")!).render(<Root />);
