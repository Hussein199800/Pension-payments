import { createRequire } from "node:module";
import { bad, type Q } from "./db.ts";
// محرّك «حاسبة المحامي» (Hussein199800/Pension-Calculator) كما هو؛ يحرسه engine/golden.test.cjs
const C = createRequire(import.meta.url)("../engine/calc.cjs");

export type Value = { id: number; from: string; value: number; currency: string; ref: string };
export type Basis = { type: "ordinary" | "health"; years: number; net: { y: number; m: number; d: number }; occupational?: boolean };
export type Shares = { totalShares: number; treasury: number; groups: { key: string; label: string; shares: number; members: { idx: number }[] }[] };
/** حصة وارث واحد من معاش المورث: الأساس نفسه، ثم التوزيع نفسه من المحرّك. */
export type HeirBasis = { type: "heirs"; base: Basis; shares: Shares; idx: number };

/** القيم حسب الفترات؛ إذا تكرر تاريخ النفاذ فالأحدث إدخالاً هو التصحيح. */
export const loadValues = async (q: Q): Promise<Value[]> =>
  (await q(`SELECT DISTINCT ON (effective_from) id, effective_from "from", full_value::float8 AS value, currency, decision_ref ref FROM pension_values ORDER BY effective_from, id DESC`)) as Value[];

const at = (values: Value[], date: string) => values.filter((v) => v.from <= date).at(-1) ?? bad(`لا توجد قيمة معتمدة للمعاش الكامل سارية بتاريخ ${date}. أضفها من الإعدادات`);
export const amountFor = (b: Basis | HeirBasis, full: number): number => b.type === "heirs" ? C.distribute(amountFor(b.base, full), b.shares).perHeir[b.idx] : (b.type === "ordinary" ? C.ordinaryPension(full, b.years) : C.bracketPension(full, b.net, !!b.occupational, "الحالة الصحية")).amount;

export function amountsFrom(values: Value[], b: Basis | HeirBasis, start: string) {
  const first = at(values, start);
  return [{ ...first, from: start, first: true }, ...values.filter((v) => v.from > start).map((v) => ({ ...v, first: false }))].map((v) => ({ from: v.from, first: v.first, currency: v.currency, ref: v.ref, amount: amountFor(b, v.value) }));
}
export function computeCase(c: any, values: Value[]) {
  if (!values.length) bad("لم تُدخل قيمة المعاش الكامل بعد. أضفها مع سندها من الإعدادات أولاً");
  const run = (untilMonth: string) => C.computeCase({ ...c, includeAid: false, untilMonth }, { pensionTable: values });
  let R = run("2999-12"); // نحتاج تاريخ البدء فقط؛ يُعاد الحساب بشهره كي لا يُبنى جدول طويل
  if (R.startDate) R = run(R.startDate.slice(0, 7));
  if (R.errors.length) bad(R.errors.join("؛ "));
  return { ...R, currency: at(values, R.startDate).currency };
}

const nextDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") + 864e5).toISOString().slice(0, 10), prevDay = (d: string) => new Date(Date.parse(d + "T00:00:00Z") - 864e5).toISOString().slice(0, 10);
const heirCase = (h: any) => ({ name: h.full_name, relation: h.relation, birth: h.birth_date, student: h.student, disabled: h.disabled, married: h.married, hasIncome: h.has_income, remarried: h.remarried, dependent: h.dependent, stopDate: h.stop_on ?? "", stopReason: h.stop_reason ?? "" });
/** أهلية وارث من بدء معاش الورثة: آخر يوم استحقاق كما يحدده المحرّك (نهاية السنة التي فقد فيها أهليته). */
export function heirTerm(h: any, start: string) {
  const [x] = C.pensionShares([heirCase(h)], start, undefined, Number(start.slice(0, 4)) + 100).list;
  return { eligible: x.eligible as boolean, reason: x.reason as string, end_on: x.stopFrom ? prevDay(x.stopFrom) : null, end_reason: x.stopFrom ? (x.stopReason as string) : null };
}
/** توزيع معاش المورث على ورثته في اليوم التالي للوفاة. */
export function heirCaseOf(base: Basis, heirs: any[], diedOn: string, values: Value[]) {
  const start = nextDay(diedOn), v = at(values, start), monthly = amountFor(base, v.value), S = C.pensionShares(heirs.map(heirCase), start), D = C.distribute(monthly, S);
  const shares: Shares = { totalShares: S.totalShares, treasury: S.treasury, groups: S.groups.map((g: any) => ({ key: g.key, label: g.label, shares: g.shares, members: g.members.map((m: any) => ({ idx: m.idx })) })) };
  return { start, currency: v.currency, full_value: v.value, monthly, unit: D.unit as number, treasury: D.treasury as number, shares, rows: heirs.map((h, i) => ({ heir_id: h.id as number, name: h.full_name as string, relation: h.relation as string, amount: (D.perHeir[i] ?? 0) as number, share: S.groups.find((g: any) => g.members.some((m: any) => m.idx === i))?.shares ?? 0, ...heirTerm(h, start) })) };
}
