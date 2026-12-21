import { createRequire } from "node:module";
import { bad, type Q } from "./db.ts";
// محرّك «حاسبة المحامي» (Hussein199800/Pension-Calculator) كما هو؛ يحرسه engine/golden.test.cjs
const C = createRequire(import.meta.url)("../engine/calc.cjs");

export type Value = { id: number; from: string; value: number; currency: string; ref: string };
export type Basis = { type: "ordinary" | "health"; years: number; net: { y: number; m: number; d: number }; occupational?: boolean };

/** القيم حسب الفترات؛ إذا تكرر تاريخ النفاذ فالأحدث إدخالاً هو التصحيح. */
export const loadValues = async (q: Q): Promise<Value[]> =>
  (await q(`SELECT DISTINCT ON (effective_from) id, effective_from "from", full_value::float8 AS value, currency, decision_ref ref FROM pension_values ORDER BY effective_from, id DESC`)) as Value[];

const at = (values: Value[], date: string) => values.filter((v) => v.from <= date).at(-1) ?? bad(`لا توجد قيمة معتمدة للمعاش الكامل سارية بتاريخ ${date}. أضفها من الإعدادات`);
export const amountFor = (b: Basis, full: number): number => (b.type === "ordinary" ? C.ordinaryPension(full, b.years) : C.bracketPension(full, b.net, !!b.occupational, "الحالة الصحية")).amount;

export function amountsFrom(values: Value[], b: Basis, start: string) {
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
