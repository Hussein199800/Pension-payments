-- الوفاة والورثة وطرق الصرف. لكل وارث معاش مستقل في جدول pensions نفسه، فيمر بالاعتماد والقائمة والتأكيد والإيقاف ذاتها.

-- ===== الوفاة =====
CREATE TABLE deaths (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL REFERENCES lawyers,
  died_on date NOT NULL, during_work boolean NOT NULL DEFAULT false,  -- أثناء المرافعة أو بسبب المهنة
  certificate_ref text, notes text,
  status text NOT NULL DEFAULT 'reported' CHECK (status IN ('reported','confirmed','rejected')),
  reported_by bigint NOT NULL REFERENCES users, reported_at timestamptz NOT NULL DEFAULT now(),
  decided_by bigint REFERENCES users, decided_at timestamptz, decision_note text,
  CHECK ((status = 'reported') = (decided_by IS NULL)),
  CHECK (status <> 'confirmed' OR certificate_ref IS NOT NULL),
  CHECK (status <> 'rejected' OR decision_note IS NOT NULL)
);
CREATE UNIQUE INDEX one_death ON deaths (lawyer_id) WHERE status <> 'rejected';
CREATE FUNCTION guard_death() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text[] := ARRAY['status','certificate_ref','decided_by','decided_at','decision_note'];
BEGIN
  IF OLD.status <> 'reported' OR (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)
  THEN RAISE EXCEPTION 'سجل الوفاة لا يُعدَّل بعد البت فيه' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON deaths FOR EACH ROW EXECUTE FUNCTION guard_death();

-- ===== الورثة =====
CREATE TABLE heirs (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL REFERENCES lawyers,
  full_name text NOT NULL CHECK (length(trim(full_name)) > 2),
  relation text NOT NULL CHECK (relation IN ('spouse','son','daughter','father','mother','sister')),
  national_id_enc text, national_id_hash text, birth_date date, phone text,
  student boolean NOT NULL DEFAULT false, disabled boolean NOT NULL DEFAULT false, married boolean NOT NULL DEFAULT false,
  has_income boolean NOT NULL DEFAULT false, remarried boolean NOT NULL DEFAULT false, dependent boolean NOT NULL DEFAULT false,
  stop_on date, stop_reason text CHECK (stop_reason IN ('married','hasIncome','remarried','study','other')),
  notes text, removed_note text, removed_at timestamptz,  -- أُدخل خطأً: يبقى السجل ولا يدخل في الاحتساب
  created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((stop_on IS NULL) = (stop_reason IS NULL)), CHECK ((removed_at IS NULL) = (removed_note IS NULL))
);
CREATE INDEX ON heirs (lawyer_id);
CREATE UNIQUE INDEX heir_once ON heirs (lawyer_id, national_id_hash) WHERE removed_at IS NULL;
CREATE TABLE heir_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, heir_id bigint NOT NULL REFERENCES heirs,
  at timestamptz NOT NULL DEFAULT now(), actor_id bigint REFERENCES users, action text NOT NULL, note text
);
CREATE INDEX ON heir_events (heir_id, id);
CREATE TABLE heir_cases (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL UNIQUE REFERENCES lawyers, death_id bigint NOT NULL REFERENCES deaths,
  status text NOT NULL DEFAULT 'calculated' CHECK (status IN ('draft','calculated','approved')),
  details jsonb NOT NULL, calculated_by bigint NOT NULL REFERENCES users, calculated_at timestamptz NOT NULL DEFAULT now(),
  approved_by bigint REFERENCES users, approved_at timestamptz, decision_number text, decision_date date,
  CHECK (approved_by IS NULL OR approved_by <> calculated_by),  -- فصل المهام
  CHECK ((status = 'approved') = (approved_by IS NOT NULL AND decision_number IS NOT NULL AND decision_date IS NOT NULL))
);
CREATE FUNCTION guard_heir_case() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN IF OLD.status = 'approved' THEN RAISE EXCEPTION 'قرار الورثة معتمد ولا يُعدَّل' USING ERRCODE = 'insufficient_privilege'; END IF; RETURN NEW; END $$;
CREATE TRIGGER guard BEFORE UPDATE ON heir_cases FOR EACH ROW EXECUTE FUNCTION guard_heir_case();
-- بعد اعتماد القرار: لا وارث جديد ولا تغيير صلة، والأهلية تعدّلها المركزية فقط
CREATE FUNCTION guard_heir() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text[] := ARRAY['full_name','phone','notes','national_id_enc','national_id_hash'];
BEGIN
  IF NOT EXISTS (SELECT 1 FROM heir_cases c WHERE c.lawyer_id = NEW.lawyer_id AND c.status = 'approved') THEN
    IF TG_OP = 'UPDATE' AND NEW.lawyer_id <> OLD.lawyer_id THEN RAISE EXCEPTION 'لا يُنقل الوارث بين الملفات' USING ERRCODE = 'insufficient_privilege'; END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'INSERT' OR NEW.lawyer_id <> OLD.lawyer_id OR NEW.relation <> OLD.relation OR NEW.removed_at IS DISTINCT FROM OLD.removed_at
     OR (app_role() = 'branch' AND (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k))
  THEN RAISE EXCEPTION 'قرار الورثة معتمد' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE INSERT OR UPDATE ON heirs FOR EACH ROW EXECUTE FUNCTION guard_heir();
-- الأهلية تُراجع كل سنة عند تقديم الوثائق
CREATE TABLE heir_reviews (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, heir_id bigint NOT NULL REFERENCES heirs,
  year int NOT NULL CHECK (year BETWEEN 2000 AND 2200), note text NOT NULL,
  reviewed_by bigint NOT NULL REFERENCES users, reviewed_at timestamptz NOT NULL DEFAULT now(), UNIQUE (heir_id, year)
);

-- ===== معاش لكل وارث =====
ALTER TABLE pensions DROP CONSTRAINT pensions_lawyer_id_key;
ALTER TABLE pensions ADD COLUMN kind text NOT NULL DEFAULT 'own' CHECK (kind IN ('own','heir')),
  ADD COLUMN heir_id bigint UNIQUE REFERENCES heirs,
  ADD COLUMN end_on date, ADD COLUMN end_reason text,  -- آخر يوم استحقاق: الوفاة، أو فقد الوارث أهليته
  ADD CHECK ((kind = 'heir') = (heir_id IS NOT NULL)), ADD CHECK ((end_on IS NULL) = (end_reason IS NULL)), ADD CHECK (end_on IS NULL OR end_on >= start_on);
CREATE UNIQUE INDEX one_own_pension ON pensions (lawyer_id) WHERE kind = 'own';
CREATE INDEX ON pensions (lawyer_id);
-- وثيقة الوارث لا تُغني عن وثيقة وارث آخر في الملف نفسه
ALTER TABLE documents ADD COLUMN heir_id bigint REFERENCES heirs;
ALTER TABLE document_requests ADD COLUMN heir_id bigint REFERENCES heirs;

-- ===== طرق الصرف: إضافة فقط، والأحدث هو الساري =====
CREATE TABLE payout_methods (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, pension_id bigint NOT NULL REFERENCES pensions,
  method text NOT NULL CHECK (method IN ('bank','post','branch','other')),
  provider text, recipient text, account_enc text, account_last4 text,
  note text, created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (method <> 'bank' OR (provider IS NOT NULL AND account_enc IS NOT NULL)), CHECK (method NOT IN ('post','other') OR provider IS NOT NULL)
);
CREATE INDEX ON payout_methods (pension_id, id DESC);
ALTER TABLE payments ADD COLUMN payout_id bigint REFERENCES payout_methods;  -- الطريقة كما كانت لحظة الإدراج في القائمة

-- الشهر الملغى خطأً (تاريخ توقف صُحّح مثلاً) يمكن أن يُنشأ من جديد، ويبقى السجل الملغى
ALTER TABLE payments DROP CONSTRAINT payments_pension_id_month_key;
CREATE UNIQUE INDEX one_live_payment ON payments (pension_id, month) WHERE status <> 'cancelled';
CREATE INDEX ON payments (pension_id);

CREATE OR REPLACE FUNCTION guard_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('paid','cancelled') THEN RAISE EXCEPTION 'لا يمكن تعديل راتب مصروف أو ملغى' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.month <> OLD.month OR NEW.pension_id <> OLD.pension_id OR NEW.lawyer_id <> OLD.lawyer_id OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency
    THEN RAISE EXCEPTION 'لا يمكن تغيير بيانات راتب شهري بعد إنشائه' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.payout_id IS DISTINCT FROM OLD.payout_id AND (NEW.status = OLD.status OR NEW.status = 'paid')
    THEN RAISE EXCEPTION 'طريقة الصرف مثبتة منذ الإدراج في القائمة' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status, NEW.status) IN
     (('due','approved'),('approved','listed'),('listed','paid'),('due','suspended'),('approved','suspended'),('listed','suspended'),
      ('suspended','due'),('due','cancelled'),('approved','cancelled'),('listed','cancelled'),('suspended','cancelled')))
    THEN RAISE EXCEPTION 'انتقال غير مسموح للراتب: % ← %', NEW.status, OLD.status USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
-- رقم الحساب لا يدخل سجل التدقيق
CREATE OR REPLACE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b jsonb; a jsonb; rid text; x text[] := ARRAY['password_hash','national_id_enc','national_id_hash','account_enc','rows'];
BEGIN
  a := to_jsonb(NEW) - x;
  IF TG_OP = 'UPDATE' THEN
    b := to_jsonb(OLD) - x;
    IF a = b AND to_jsonb(NEW) = to_jsonb(OLD) THEN RETURN NEW; END IF;
  END IF;
  rid := coalesce(a->>'id', a->>'key', a->>'month');
  INSERT INTO audit_log(actor_id, actor_role, ip, table_name, record_id, op, before, after)
  VALUES (app_user(), app_role(), current_setting('app.ip', true), TG_TABLE_NAME, rid, TG_OP, b, a);
  RETURN NEW;
END $$;

DROP VIEW payments_v; DROP VIEW pensions_v;
-- death_hold: بلاغ وفاة لم يُبت فيه بعد، فلا يُعتمد راتب شهر الوفاة وما بعده
CREATE VIEW payments_v WITH (security_invoker = true) AS
  SELECT p.*, CASE WHEN p.status IN ('due','approved','listed') AND current_date > pp.pay_by THEN 'late' ELSE p.status END AS display_status, pp.pay_by,
    n.kind, n.heir_id, h.full_name AS heir_name,
    EXISTS (SELECT 1 FROM deaths d WHERE d.lawyer_id = p.lawyer_id AND d.status = 'reported' AND n.kind = 'own' AND p.status IN ('due','approved','listed') AND p.month >= date_trunc('month', d.died_on)) AS death_hold
  FROM payments p JOIN pay_periods pp USING (month) JOIN pensions n ON n.id = p.pension_id LEFT JOIN heirs h ON h.id = n.heir_id;
-- «منتهٍ» حالة مشتقة: وفاة صاحب المعاش، أو انقضاء استحقاق الوارث
CREATE VIEW pensions_v WITH (security_invoker = true) AS
  SELECT p.id, p.lawyer_id, p.application_id, p.kind, p.heir_id, h.full_name AS heir_name, h.relation, p.start_on, p.end_on, p.end_reason, p.basis, p.cancel_decision, p.cancelled_at, p.cancelled_by, p.created_at,
    CASE WHEN p.status = 'cancelled' THEN 'cancelled' WHEN p.end_on IS NOT NULL AND (p.kind = 'own' OR (p.status = 'active' AND p.end_on < current_date)) THEN 'ended' ELSE p.status END AS status,
    a.amount, a.currency, a.effective_from
  FROM pensions p LEFT JOIN heirs h ON h.id = p.heir_id LEFT JOIN LATERAL (
    SELECT amount, currency, effective_from FROM pension_amounts x WHERE x.pension_id = p.id AND x.effective_from <= greatest(current_date, p.start_on)
    ORDER BY effective_from DESC, id DESC LIMIT 1) a ON true;

-- ===== الحماية والعزل =====
DO $$ DECLARE t text; staff text := '(is_central() OR app_role()=''branch'')'; own text := 'lawyer_id IN (SELECT id FROM lawyers)'; via text := 'heir_id IN (SELECT id FROM heirs)'; BEGIN
  FOREACH t IN ARRAY ARRAY['deaths','heirs','heir_cases','heir_reviews','payout_methods'] LOOP
    EXECUTE format('CREATE TRIGGER audit_t AFTER INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION audit()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['deaths','heirs','heir_events','heir_cases','heir_reviews','payout_methods'] LOOP
    EXECUTE format('CREATE TRIGGER no_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %I EXECUTE FUNCTION forbid()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY see ON %I FOR SELECT USING (%s)', t, CASE WHEN t = 'payout_methods' THEN 'pension_id IN (SELECT id FROM pensions)' WHEN t IN ('heir_events','heir_reviews') THEN staff || ' AND ' || via ELSE staff || ' AND ' || own END);
    EXECUTE format('CREATE POLICY ins ON %I FOR INSERT WITH CHECK (%s)', t, CASE WHEN t IN ('heir_cases','heir_reviews','payout_methods') THEN 'is_central()' WHEN t = 'heir_events' THEN staff || ' AND ' || via
      WHEN t = 'deaths' THEN staff || ' AND status = ''reported'' AND ' || own ELSE staff || ' AND ' || own END);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['heir_events','heir_reviews','payout_methods'] LOOP
    EXECUTE format('CREATE TRIGGER no_update BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION forbid()', t);
  END LOOP;
  EXECUTE format('CREATE POLICY upd ON heirs FOR UPDATE USING (%s AND %s) WITH CHECK (%s AND %s)', staff, own, staff, own);
END $$;
CREATE POLICY upd ON deaths FOR UPDATE USING (is_central()) WITH CHECK (is_central());
CREATE POLICY upd ON heir_cases FOR UPDATE USING (is_central()) WITH CHECK (is_central());
-- تعديل وارث من الفرع قبل الاعتماد يُسقط الاحتساب السابق؛ لا يملك الفرع حق الكتابة على القرار نفسه
CREATE FUNCTION heir_changed() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE k text[] := ARRAY['full_name','phone','notes','national_id_enc','national_id_hash'];
BEGIN
  IF TG_OP = 'INSERT' OR (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)
  THEN UPDATE heir_cases SET status = 'draft' WHERE lawyer_id = NEW.lawyer_id AND status = 'calculated'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER invalidate AFTER INSERT OR UPDATE ON heirs FOR EACH ROW EXECUTE FUNCTION heir_changed();
-- معاشات الورثة لا تظهر لحساب محامٍ
DROP POLICY see ON pensions;
CREATE POLICY see ON pensions FOR SELECT USING (lawyer_id IN (SELECT id FROM lawyers) AND (app_role() <> 'lawyer' OR kind = 'own'));

GRANT SELECT, INSERT, UPDATE ON deaths, heirs, heir_cases TO sba_app;
GRANT SELECT, INSERT ON heir_events, heir_reviews, payout_methods TO sba_app;
GRANT SELECT ON payments_v, pensions_v TO sba_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO sba_app;
