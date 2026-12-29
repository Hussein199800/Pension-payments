// تقدير غير رسمي: يستدعي محرّك الحساب نفسه بالقيم التي أدخلتها المركزية. لا معادلات هنا ولا قيم افتراضية.
import { legalChecks, type Check, type Net } from "../../api/src/legal.ts";
export type Val = { from: string; value: number; currency: string };
export type Values = { pension: Val[]; aid: Val[] };
export type Input = { type: "ordinary" | "health"; birth: string; start: string; master: string; date: string; occupational?: boolean };
export type Family = { spouses: number; children: number; parents: number; sisters: number };
export type Point = { date: string; age: number | null; net: Net; netText: string; years: number; checks: Check[]; ok: boolean; monthly: number; /** تعويض لمرة واحدة بدل المعاش (المادة 19) */ lump: number; steps: string[]; aid: { amount: number; steps: string[] } | null };
const now = (t: Val[], today: string) => t.filter((v) => v.from <= today).at(-1) ?? null;

export function estimate(C: any, i: Input, v: Values, today: string) {
  const P = now(v.pension, today), A = now(v.aid, today); if (!P) return { error: "لم تُدخل المركزية قيمة المعاش الكامل بعد، فلا يمكن التقدير." };
  if (i.date < i.start) return { error: "تاريخ التقاعد يسبق بدء الممارسة." };
  if (i.birth && i.start < i.birth) return { error: "بدء الممارسة يسبق تاريخ الميلاد." };
  const service = (end: string) => C.computeService({ mode: "dates", start: i.start, end, masterDate: i.master || null, exclusions: [] });
  const point = (date: string): Point => {
    const s = service(date), age = C.ageAt(i.birth || null, date) as number | null, years = C.adoptYears(s.net, "floor"), checks = legalChecks(i.type, s.net, age);
    const R = i.type === "health" ? C.bracketPension(P.value, s.net, !!i.occupational, "الحالة الصحية") : C.ordinaryPension(P.value, years.years);
    const aid = A && i.birth ? C.retirementAid({ type: i.type, joinDate: i.start, birthDate: i.birth, retirementDate: date, requestedHalfAid: true }, { net: s.net }, C.settingsWith({ aidTable: [{ from: "1900-01-01", value: A.value }] })) : null;
    return { date, age, net: s.net, netText: C.fmtYMD(s.net), years: years.years, checks, ok: !checks.some((c) => c.level === "warn"), monthly: R.amount, lump: i.type === "ordinary" && age !== null && age >= 60 && s.net.y < 15 ? P.value * s.net.y : 0, steps: [...s.steps, years.text, ...R.steps], aid: aid && { amount: aid.amount, steps: aid.steps } };
  };
  const err = service(i.date).error; if (err) return { error: err as string };
  /** أول يوم تبلغ فيه الممارسة الصافية n سنة: المدة تزيد مع التاريخ، فيُبحث عنه بالتنصيف. */
  const reach = (n: number) => { const day = (k: number) => new Date(Date.parse(i.start + "T00:00:00Z") + k * 864e5).toISOString().slice(0, 10); let a = 0, b = Math.ceil((n + 60) * 366); while (a < b) { const m = (a + b) >> 1; service(day(m)).net?.y >= n ? (b = m) : (a = m + 1); } return day(a); };
  const born = (n: number) => C.toISO(C.addYears(C.parseDate(i.birth), n)) as string;
  const stops: [string, string][] = i.type === "health" ? [] : [...(i.birth ? [["إتمام الستين", born(60)], ["إتمام الخامسة والستين", born(65)]] as [string, string][] : []), ["إتمام 25 سنة ممارسة", reach(25)], ["إتمام 30 سنة ممارسة", reach(30)], ["45 سنة ممارسة، وهي السقف", reach(45)]];
  const milestones = stops.filter(([, d]) => d > i.start).sort((a, b) => (a[1] < b[1] ? -1 : 1)).map(([label, d]) => ({ label, ...point(d) })).filter((m) => m.age === null || m.age <= 85);
  return { at: point(i.date), milestones, currency: P.currency, full: P.value, aidFull: A?.value ?? null, aidCurrency: A?.currency ?? "" };
}
/** لو انتقل المعاش إلى الأسرة: كل من ذُكر مفترض أنه مستوفٍ شروط الاستحقاق. */
export function familyShares(C: any, monthly: number, f: Family, on: string) {
  const y = Number(on.slice(0, 4)), h = [...Array(f.spouses).fill({ relation: "spouse" }), ...Array(f.children).fill({ relation: "son", birth: `${y - 5}-01-01` }), ...Array(f.parents).fill({ relation: "mother", dependent: true }), ...Array(f.sisters).fill({ relation: "sister", dependent: true })];
  const S = C.pensionShares(h, on), D = C.distribute(monthly, S), sum = (k: string) => D.perGroup.filter((g: any) => g.key.startsWith(k));
  const rows = ([["spouses", f.spouses > 1 ? "الزوجات" : "الزوجة أو الزوج"], ["child", "الأولاد"], ["parents", "الوالدان"], ["sisters", "الأخوات"]] as const).map(([k, label]) => { const g = sum(k); return { id: k, label, shares: g.reduce((a: number, x: any) => a + x.shares, 0), total: g.reduce((a: number, x: any) => a + x.amount, 0), each: g[0]?.each ?? 0, count: g.reduce((a: number, x: any) => a + x.count, 0) }; }).filter((r) => r.count);
  return { rows, treasury: D.treasury as number, shares: S.totalShares as number };
}
