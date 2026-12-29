import { createRequire } from "node:module";
import { bad, type Q } from "./db.ts";
// محرّك «حاسبة المحامي» (Hussein199800/Pension-Calculator) كما هو؛ يحرسه engine/golden.test.cjs
const C = createRequire(import.meta.url)("../engine/calc.cjs");

export type Value = { id: number; from: string; value: number; currency: string; ref: string };
export type Basis = { type: "ordinary" | "health"; years: number; net: { y: number; m: number; d: number }; occupational?: boolean };
export type Shares = { totalShares: number; treasury: number; groups: { key: string; label: string; shares: number; members: { idx: number }[] }[] };
/**
 * حصة وارث واحد من معاش المورث: الأساس نفسه، ثم التوزيع نفسه من المحرّك.
 * plus: نصف معاش الزوج أو الزوجة «of» موزعاً على n من الأولاد منذ يوم قطعه (المادة 30/أ).
 * split: حصة الوالدين أو الأخوات على n من الشركاء الباقين منذ يوم توقف غيرهم (المادة 34).
 */
export type HeirBasis = { type: "heirs"; base: Basis; shares: Shares; idx: number; plus?: { on: string; of: number; n: number }[]; split?: { on: string; n: number }[] };

/** القيم حسب الفترات؛ إذا تكرر تاريخ النفاذ فالأحدث إدخالاً هو التصحيح. */
export const loadValues = async (q: Q): Promise<Value[]> =>
  (await q(`SELECT DISTINCT ON (effective_from) id, effective_from "from", full_value::float8 AS value, currency, decision_ref ref FROM pension_values ORDER BY effective_from, id DESC`)) as Value[];

const at = (values: Value[], date: string, what = "للمعاش الكامل") => values.filter((v) => v.from <= date).at(-1) ?? bad(`لا توجد قيمة معتمدة ${what} سارية بتاريخ ${date}. أضفها من الإعدادات`);
function heirAmount(b: HeirBasis, full: number, on: string): number {
  const D = C.distribute(amountFor(b.base, full), b.shares), s = b.split?.filter((x) => x.on <= on).at(-1);
  return (s ? Math.floor(D.perGroup.find((g: any) => g.idx.includes(b.idx)).amount / s.n) : D.perHeir[b.idx]) + (b.plus ?? []).filter((x) => x.on <= on).reduce((a, x) => a + Math.floor(D.perHeir[x.of] / 2 / x.n), 0);
}
/** القيمة الشهرية بتاريخ معيّن؛ التاريخ يؤثر في حصص الورثة وحدها. */
export const amountFor = (b: Basis | HeirBasis, full: number, on = "9999-12-31"): number => b.type === "heirs" ? heirAmount(b, full, on) : (b.type === "ordinary" ? C.ordinaryPension(full, b.years) : C.bracketPension(full, b.net, !!b.occupational, "الحالة الصحية")).amount;

export function amountsFrom(values: Value[], b: Basis | HeirBasis, start: string) {
  const first = at(values, start);
  return [{ ...first, from: start, first: true }, ...values.filter((v) => v.from > start).map((v) => ({ ...v, first: false }))].map((v) => ({ from: v.from, first: v.first, currency: v.currency, ref: v.ref, amount: amountFor(b, v.value, v.from) }));
}
/** التعويض لمرة واحدة: المعاش الكامل × سنوات الممارسة التامة (المادة 19، وجواب المختص 2026-12-29). ليس في المحرّك، فهو هنا بنصه. */
export function lumpSum(service: Parameters<typeof netOf>[0], birth: string | null, on: string, values: Value[]) {
  if (!values.length) bad("لم تُدخل قيمة المعاش الكامل بعد. أضفها مع سندها من الإعدادات أولاً");
  if (!birth) bad("تاريخ الميلاد مطلوب في الملف: إتمام الستين شرط في التعويض");
  const S = netOf(service), age = ageAt(birth, on)!, v = at(values, on);
  if (age < 60) bad(`عمره ${age} سنة. التعويض لمن أتم الستين (المادة 19)`);
  if (S.net.y >= 15) bad("أكمل 15 سنة ممارسة، فلا تنطبق عليه المادة 19");
  if (S.net.y < 1) bad("لم يكمل سنة ممارسة واحدة، فلا سنوات يُحسب عنها التعويض");
  return { ...S, years: S.net.y, amount: Math.round(v.value * S.net.y * 100) / 100, currency: v.currency, full: v.value, text: `التعويض = المعاش الكامل ${v.value} × ${S.net.y} سنة ممارسة تامة. القيمة سارية بتاريخ الإحالة ${on}.` };
}
export function computeCase(c: any, values: Value[]) {
  if (!values.length) bad("لم تُدخل قيمة المعاش الكامل بعد. أضفها مع سندها من الإعدادات أولاً");
  const run = (untilMonth: string) => C.computeCase({ ...c, includeAid: false, untilMonth }, { pensionTable: values });
  let R = run("2999-12"); // نحتاج تاريخ البدء فقط؛ يُعاد الحساب بشهره كي لا يُبنى جدول طويل
  if (R.startDate) R = run(R.startDate.slice(0, 7));
  if (R.errors.length) bad(R.errors.join("؛ "));
  return { ...R, currency: at(values, R.startDate).currency };
}

export const nextDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 864e5).toISOString().slice(0, 10), prevDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
const heirCase = (h: any) => ({ name: h.full_name, relation: h.relation, birth: h.birth_date, student: h.student, disabled: h.disabled, married: h.married, hasIncome: h.has_income, remarried: h.remarried, dependent: h.dependent, stopDate: h.stop_on ?? "", stopReason: h.stop_reason ?? "" });
/**
 * أهلية وارث من بدء معاش الورثة، وآخر يوم استحقاق.
 * الشروط من المحرّك وحده. أما التوقف فمن يوم فقد الشرط (المادتان 30 و32، قرار المالك 2026-12-21) لا من أول السنة التالية كما في الحاسبة:
 * يحدد المحرّك السنة، ثم يُبحث فيها عن أول يوم يقول إنه غير مستحق.
 */
export function heirTerm(h: any, start: string) {
  const c = heirCase(h), [x] = C.pensionShares([c], start, undefined, Number(start.slice(0, 4)) + 100).list, out = { eligible: x.eligible as boolean, reason: x.reason as string };
  if (!x.eligible || !x.stopFrom) return { ...out, end_on: null, end_reason: null };
  let ok = start, no = prevDay(x.stopFrom); const mid = () => new Date((Date.parse(ok) + Date.parse(no)) / 2).toISOString().slice(0, 10);
  while (nextDay(ok) < no) { const m = mid(); if (C.heirEligibleAt(c, m).ok) ok = m; else no = m; }
  // يوم الوفاة نفسه يبقى مستحقاً، كما في وفاة المحامي
  if (h.stop_reason === "died" && no === h.stop_on) return { ...out, end_on: no, end_reason: "وفاة الوارث" };
  return { ...out, end_on: ok, end_reason: C.heirEligibleAt(c, no).reason as string };
}
/** توزيع معاش المورث على ورثته في اليوم التالي للوفاة. */
export function heirCaseOf(base: Basis, heirs: any[], diedOn: string, values: Value[]) {
  const start = nextDay(diedOn), v = at(values, start), monthly = amountFor(base, v.value), S = C.pensionShares(heirs.map(heirCase), start), D = C.distribute(monthly, S);
  const shares: Shares = { totalShares: S.totalShares, treasury: S.treasury, groups: S.groups.map((g: any) => ({ key: g.key, label: g.label, shares: g.shares, members: g.members.map((m: any) => ({ idx: m.idx })) })) };
  return { start, currency: v.currency, full_value: v.value, monthly, unit: D.unit as number, treasury: D.treasury as number, shares, rows: heirs.map((h, i) => ({ heir_id: h.id as number, name: h.full_name as string, relation: h.relation as string, amount: (D.perHeir[i] ?? 0) as number, share: S.groups.find((g: any) => g.members.some((m: any) => m.idx === i))?.shares ?? 0, ...heirTerm(h, start) })) };
}

// ===== معونة التقاعد والوفاة =====
export const loadAidValues = async (q: Q): Promise<Value[]> =>
  (await q(`SELECT DISTINCT ON (effective_from) id, effective_from "from", full_value::float8 AS value, currency, decision_ref ref FROM aid_values ORDER BY effective_from, id DESC`)) as Value[];
export const ageAt = (birth: string | null, on: string): number | null => C.ageAt(birth, on);
export function netOf(s: { service_start: string; service_end: string; master_date?: string | null; still_trainee?: boolean; exclusions?: any[] }) {
  const r = C.computeService({ mode: "dates", start: s.service_start, end: s.service_end, masterDate: s.master_date, stillTrainee: s.still_trainee, exclusions: s.exclusions ?? [] });
  return r.error ? bad(r.error) : { net: r.net as Basis["net"], steps: r.steps as string[], warnings: r.warnings as string[] };
}
type AidIn = { joinDate: string; birthDate: string | null; registrationDecisionDate?: string | null; reRegistration?: boolean; priorPracticeYears?: number };
export function retirementAid(c: AidIn & { type: string; retirementDate: string }, net: Basis["net"], values: Value[]) {
  const v = at(values, c.retirementDate, "للمعونة"), r = C.retirementAid({ ...c, requestedHalfAid: true }, { net }, C.settingsWith({ aidTable: values }));
  return { amount: r.amount as number, steps: r.steps as string[], full_value: v.value, currency: v.currency, post: r.regime === "post" };
}
/** المستفيدون يعودون بمواقعهم في القائمة: يُوسم كل اسم برقمه بعلامة غير مرئية ثم تُزال من الشرح. */
export function deathAid(c: AidIn & { deathDate: string; status: "retired" | "inService"; originalType: string; receivedHalf: boolean }, net: Basis["net"], list: { name: string; relation: string; designated: boolean }[], values: Value[]) {
  const v = at(values, c.deathDate, "للمعونة"), mark = /\u2063(\d+)\u2063/g;
  const r = C.deathAid({ ...c, receivedHalfAid: c.receivedHalf, receivedHalfRetirementAid: c.receivedHalf, heirs: list.map((h, i) => ({ ...h, name: `${h.name}\u2063${i}\u2063` })) }, { net }, C.settingsWith({ aidTable: values }));
  return { amount: r.amount as number, steps: (r.steps as string[]).map((s) => s.replace(mark, "")), full_value: v.value, currency: v.currency,
    payees: (r.distribution as any[]).flatMap((g) => g.names.map((n: string) => ({ idx: Number([...n.matchAll(mark)][0][1]), amount: g.each as number }))) };
}
