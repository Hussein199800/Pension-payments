// صفحة التقدير لا تملك معادلات: هذا يثبت أن أرقامها أرقام المحرّك، وأنها لا تخترع رقماً حين لا قيمة أو لا شرط.
import { test } from "node:test"; import assert from "node:assert/strict"; import { createRequire } from "node:module";
import { estimate, familyShares, type Input } from "../../web/src/estimate.ts";
const C = createRequire(import.meta.url)("../engine/calc.cjs");
const V = { pension: [{ from: "2020-01-01", value: 3000, currency: "س" }, { from: "2026-01-01", value: 30000, currency: "س" }, { from: "2030-01-01", value: 99000, currency: "س" }], aid: [{ from: "2020-01-01", value: 60000, currency: "س" }] }, today = "2026-12-21";
const I = (o: Partial<Input> = {}): Input => ({ type: "ordinary", birth: "1960-01-01", start: "1995-01-01", master: "", date: "2025-01-01", ...o }), ok = (i: Input, v = V) => { const r = estimate(C, i, v, today); assert.ok(!("error" in r), JSON.stringify(r)); return r as Exclude<typeof r, { error: string }>; };
test("القيمة السارية اليوم وحدها، والمبلغ مبلغ المحرّك", () => {
  const r = ok(I()); assert.equal(r.full, 30000); assert.equal(r.at.years, 30); assert.equal(r.at.monthly, 30000); assert.equal(r.at.age, 65); assert.equal(r.at.aid!.amount, 30000);
  const less = ok(I({ start: "2005-01-01" })); assert.equal(less.at.monthly, C.ordinaryPension(30000, less.at.years).amount); assert.ok(less.at.ok);
  assert.ok("error" in estimate(C, I(), { pension: [], aid: [] }, today)); assert.equal(ok(I(), { ...V, aid: [] }).at.aid, null); assert.ok("error" in estimate(C, I({ date: "1990-01-01" }), V, today));
});
test("المحطات: أول يوم تكتمل فيه المدة، لا قبله بيوم", () => {
  const r = ok(I()), m = r.milestones.find((x) => x.label.includes("30 سنة"))!; assert.equal(m.net.y, 30);
  const before = new Date(Date.parse(m.date) - 864e5).toISOString().slice(0, 10); assert.equal(ok(I({ date: before })).at.net.y, 29);
  assert.equal(r.milestones.find((x) => x.label === "إتمام الستين")!.date, "2020-01-01"); assert.deepEqual(r.milestones.map((x) => x.date), r.milestones.map((x) => x.date).toSorted());
  // تمرين أطول من 3 سنوات يؤخر المحطة
  assert.ok(ok(I({ master: "2000-01-01" })).milestones.find((x) => x.label.includes("30 سنة"))!.date > m.date);
});
test("لا معاش شهرياً حين لا تتحقق الشروط، والسن المجهول تنبيه", () => {
  assert.equal(ok(I({ start: "2015-01-01" })).at.ok, false); assert.deepEqual(ok(I({ start: "2015-01-01" })).at.checks[0].refs, ["31-19"]); { const r = ok(I({ start: "2015-01-01" })); assert.equal(r.at.net.y, 10); assert.equal(r.at.lump, 300000); assert.equal(ok(I()).at.lump, 0); assert.equal(ok(I({ start: "2015-01-01", birth: "1980-01-01" })).at.lump, 0); } assert.equal(ok(I({ start: "2005-01-01", birth: "" })).at.ok, false);
});
test("توزيع الأسرة: الحصص والخزانة لا تتجاوز المعاش", () => {
  const f = familyShares(C, 28000, { spouses: 2, children: 2, parents: 1, sisters: 0 }, today); assert.equal(f.shares, 7); assert.deepEqual(f.rows.map((r) => [r.id, r.total, r.each]), [["spouses", 12000, 6000], ["child", 8000, 4000], ["parents", 4000, 4000]]); assert.equal(f.treasury, 4000);
  const w = familyShares(C, 1000, { spouses: 1, children: 0, parents: 0, sisters: 0 }, today); assert.equal(w.rows[0].total, 750); assert.equal(w.treasury, 250);
});
