-- أجوبة المختص (2026-12-29): الاستحقاق حتى يومه والفروقات، ونصف معاش الزوجة للأولاد، وانتقال جزء الشريك، والتعويض لمرة واحدة.

-- ===== التعويض لمرة واحدة (المادة 19): قرار التقاعد نفسه، ودفعة واحدة تُؤكَّد كالمعونة =====
ALTER TABLE applications DROP CONSTRAINT applications_calc_type_check;
ALTER TABLE applications ADD CONSTRAINT applications_calc_type_check CHECK (calc_type IN ('ordinary','health','lump'));
ALTER TABLE aid_grants DROP CONSTRAINT aid_grants_kind_check;
ALTER TABLE aid_grants ADD CONSTRAINT aid_grants_kind_check CHECK (kind IN ('retirement','death','lump'));
DROP POLICY see ON aid_grants;
CREATE POLICY see ON aid_grants FOR SELECT USING (lawyer_id IN (SELECT id FROM lawyers) AND (app_role() <> 'lawyer' OR (kind <> 'death' AND status = 'approved')));

-- أولاد الزوجة من المحامي الذين يُوزَّع عليهم نصف معاشها (المادة 30/أ). فارغ = لم يُحدَّد بعد
ALTER TABLE heirs ADD COLUMN half_to bigint[];

-- ===== الفروقات: راتب صُرف ثم تبيّن أن المستحق أكثر منه يُستكمل بسطر مستقل يمر بمراحل الصرف نفسها =====
ALTER TABLE payments ADD COLUMN diff boolean NOT NULL DEFAULT false;
DROP INDEX one_live_payment;
CREATE UNIQUE INDEX one_live_payment ON payments (pension_id, month) WHERE status <> 'cancelled' AND NOT diff;
CREATE UNIQUE INDEX one_open_diff ON payments (pension_id, month) WHERE diff AND status NOT IN ('paid','cancelled');
CREATE FUNCTION guard_diff() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF NEW.diff <> OLD.diff THEN RAISE EXCEPTION 'لا يمكن تغيير بيانات راتب شهري بعد إنشائه' USING ERRCODE = 'insufficient_privilege'; END IF; RETURN NEW; END $$;
CREATE TRIGGER guard_diff BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION guard_diff();

/* المستحق عن شهر واحد. الشهر التام قيمته كاملة؛ وما بدأ أو انتهى أو تغيّر في أثنائه يُحسب بأيامه ÷ 30 دون تجاوز الشهر،
   مع إهمال الكسر، كما في prorate بمحرّك الحساب. يوم الوفاة محسوب للمتوفى، والورثة من اليوم التالي.
   كل تغيّر في القيمة داخل الشهر يُعامل كطبقة مستقلة تبدأ من يومه. p_end: نهاية مفترضة لبلاغ وفاة لم يُوثَّق. */
CREATE FUNCTION month_due(p bigint, m date, p_end date DEFAULT NULL) RETURNS TABLE (amount numeric, currency text) LANGUAGE sql STABLE AS $$
  WITH w AS (SELECT greatest(m, n.start_on) s, least(least(n.end_on, p_end), (m + interval '1 month')::date - 1) e, (m + interval '1 month')::date - 1 eom FROM pensions n WHERE n.id = p),
  pts AS (SELECT s d FROM w WHERE s <= e UNION SELECT a.effective_from FROM pension_amounts a, w WHERE a.pension_id = p AND a.effective_from > w.s AND a.effective_from <= w.e),
  v AS (SELECT pts.d, x.amount a, x.currency c FROM pts JOIN LATERAL (SELECT a.amount, a.currency FROM pension_amounts a WHERE a.pension_id = p AND a.effective_from <= pts.d ORDER BY a.effective_from DESC, a.id DESC LIMIT 1) x ON true),
  l AS (SELECT d, c, a - coalesce(lag(a) OVER (ORDER BY d), 0) x FROM v),
  t AS (SELECT bool_and(x = 0 OR (d = m AND e = eom)) whole, sum(x) f, sum(x * CASE WHEN d = m AND e = eom THEN 30 ELSE least(30, e - d + 1) END) / 30 part, (array_agg(c ORDER BY d DESC))[1] c FROM l, w)
  SELECT CASE WHEN whole THEN f ELSE greatest(1, floor(part)) END, c FROM t WHERE f > 0
$$;

DROP VIEW payments_v;
CREATE VIEW payments_v WITH (security_invoker = true) AS
  SELECT p.*, CASE WHEN p.status IN ('due','approved','listed') AND current_date > pp.pay_by THEN 'late' ELSE p.status END AS display_status, pp.pay_by,
    n.kind, n.heir_id, h.full_name AS heir_name,
    EXISTS (SELECT 1 FROM deaths d WHERE d.lawyer_id = p.lawyer_id AND d.status = 'reported' AND n.kind = 'own' AND p.status IN ('due','approved','listed') AND p.month >= date_trunc('month', d.died_on)) AS death_hold
  FROM payments p JOIN pay_periods pp USING (month) JOIN pensions n ON n.id = p.pension_id LEFT JOIN heirs h ON h.id = n.heir_id;
GRANT SELECT ON payments_v TO sba_app;
GRANT EXECUTE ON FUNCTION month_due(bigint, date, date) TO sba_app;
