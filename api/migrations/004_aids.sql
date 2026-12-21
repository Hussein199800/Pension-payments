-- معونة التقاعد والوفاة: دفعة واحدة منفصلة عن الراتب، بفصل المهام نفسه، ومبلغ مستقل لكل مستفيد.

-- قيمة المعونة الكاملة حسب الفترات. بلا قيمة افتراضية، والمكرر بالتاريخ نفسه تصحيح والأحدث هو المعتمد.
CREATE TABLE aid_values (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  effective_from date NOT NULL CHECK (extract(day FROM effective_from) = 1),
  full_value numeric(16,2) NOT NULL CHECK (full_value > 0), currency text NOT NULL, decision_ref text NOT NULL,
  created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now()
);
-- كتاب المحامي بتخصيص معونة الوفاة أو حصرها، المنظم في الفرع والمحفوظ في ملفه
CREATE TABLE aid_designations (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, lawyer_id bigint NOT NULL REFERENCES lawyers,
  full_name text NOT NULL CHECK (length(trim(full_name)) > 2),
  relation text NOT NULL CHECK (relation IN ('spouse','son','daughter','father','mother','sister','brother','other')),
  letter_ref text NOT NULL, letter_date date NOT NULL,
  created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now(),
  revoked_note text, revoked_by bigint REFERENCES users, revoked_at timestamptz,
  CHECK ((revoked_at IS NULL) = (revoked_note IS NULL)), CHECK ((revoked_at IS NULL) = (revoked_by IS NULL))
);
CREATE INDEX ON aid_designations (lawyer_id);
CREATE TABLE aid_grants (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, lawyer_id bigint NOT NULL REFERENCES lawyers,
  kind text NOT NULL CHECK (kind IN ('retirement','death')),
  status text NOT NULL DEFAULT 'calculated' CHECK (status IN ('calculated','approved','cancelled')),
  amount numeric(16,2) NOT NULL CHECK (amount > 0), currency text NOT NULL, details jsonb NOT NULL,
  calculated_by bigint NOT NULL REFERENCES users, calculated_at timestamptz NOT NULL DEFAULT now(),
  approved_by bigint REFERENCES users, approved_at timestamptz, decision_number text, decision_date date,
  cancelled_by bigint REFERENCES users, cancelled_at timestamptz, cancel_note text,
  CHECK (approved_by IS NULL OR approved_by <> calculated_by),  -- فصل المهام
  CHECK (status <> 'approved' OR (approved_by IS NOT NULL AND decision_number IS NOT NULL AND decision_date IS NOT NULL)),
  CHECK ((status = 'cancelled') = (cancelled_by IS NOT NULL AND cancel_note IS NOT NULL))
);
CREATE UNIQUE INDEX one_live_aid ON aid_grants (lawyer_id, kind) WHERE status <> 'cancelled';
CREATE TABLE aid_payees (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, grant_id bigint NOT NULL REFERENCES aid_grants,
  heir_id bigint REFERENCES heirs, full_name text NOT NULL, relation text, amount numeric(16,2) NOT NULL CHECK (amount > 0),
  status text NOT NULL DEFAULT 'due' CHECK (status IN ('due','paid','cancelled')),
  method text CHECK (method IN ('bank','post','branch','other')), paid_on date, paid_ref text, paid_by bigint REFERENCES users, paid_recorded_at timestamptz,
  CHECK ((status = 'paid') = (paid_on IS NOT NULL AND paid_ref IS NOT NULL AND paid_by IS NOT NULL AND method IS NOT NULL))
);
CREATE INDEX ON aid_payees (grant_id);

CREATE FUNCTION guard_aid() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text[] := ARRAY['status','cancelled_by','cancelled_at','cancel_note'];
BEGIN
  IF OLD.status = 'cancelled' OR NEW.lawyer_id <> OLD.lawyer_id OR NEW.kind <> OLD.kind
     OR (OLD.status = 'approved' AND (NEW.status <> 'cancelled' OR (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)))
  THEN RAISE EXCEPTION 'قرار المعونة لا يُعدَّل بعد اعتماده' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.status = 'cancelled' AND EXISTS (SELECT 1 FROM aid_payees p WHERE p.grant_id = OLD.id AND p.status = 'paid')
  THEN RAISE EXCEPTION 'صُرف من هذه المعونة' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON aid_grants FOR EACH ROW EXECUTE FUNCTION guard_aid();
-- المبلغ وصاحبه ثابتان منذ الاعتماد، والصرف لا رجوع عنه ولا يسبق الاعتماد
CREATE FUNCTION guard_aid_payee() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text[] := ARRAY['status','method','paid_on','paid_ref','paid_by','paid_recorded_at'];
BEGIN
  IF OLD.status <> 'due' OR (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)
     OR (NEW.status = 'paid' AND NOT EXISTS (SELECT 1 FROM aid_grants g WHERE g.id = NEW.grant_id AND g.status = 'approved'))
  THEN RAISE EXCEPTION 'سجل صرف المعونة محمي' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON aid_payees FOR EACH ROW EXECUTE FUNCTION guard_aid_payee();
CREATE FUNCTION guard_designation() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text[] := ARRAY['revoked_note','revoked_by','revoked_at'];
BEGIN
  IF OLD.revoked_at IS NOT NULL OR (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)
  THEN RAISE EXCEPTION 'كتاب التخصيص لا يُعدَّل؛ يُلغى ويُسجَّل غيره' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON aid_designations FOR EACH ROW EXECUTE FUNCTION guard_designation();

-- وفاة وارث: تسقط حصته للخزانة (المادة 34 من القانون 31 لعام 2010)
ALTER TABLE heirs DROP CONSTRAINT heirs_stop_reason_check;
ALTER TABLE heirs ADD CONSTRAINT heirs_stop_reason_check CHECK (stop_reason IN ('married','hasIncome','remarried','study','died','other'));
-- مهلة استكمال النقص، لا تقل عن أسبوع (المادة 37)
ALTER TABLE document_requests ADD COLUMN due_on date;

DO $$ DECLARE t text; staff text := '(is_central() OR app_role()=''branch'') AND lawyer_id IN (SELECT id FROM lawyers)'; BEGIN
  FOREACH t IN ARRAY ARRAY['aid_values','aid_designations','aid_grants','aid_payees'] LOOP
    EXECUTE format('CREATE TRIGGER audit_t AFTER INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION audit()', t);
    EXECUTE format('CREATE TRIGGER no_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %I EXECUTE FUNCTION forbid()', t);
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
  END LOOP;
  EXECUTE format('CREATE POLICY ins ON aid_designations FOR INSERT WITH CHECK (%s)', staff);
  EXECUTE format('CREATE POLICY upd ON aid_designations FOR UPDATE USING (%s) WITH CHECK (%s)', staff, staff);
END $$;
CREATE TRIGGER no_update BEFORE UPDATE ON aid_values FOR EACH ROW EXECUTE FUNCTION forbid();
CREATE POLICY see ON aid_values FOR SELECT USING (true);
CREATE POLICY ins ON aid_values FOR INSERT WITH CHECK (is_central());
CREATE POLICY see ON aid_designations FOR SELECT USING (lawyer_id IN (SELECT id FROM lawyers));
-- المحامي يرى معونته بعد اعتمادها فقط
CREATE POLICY see ON aid_grants FOR SELECT USING (lawyer_id IN (SELECT id FROM lawyers) AND (app_role() <> 'lawyer' OR (kind = 'retirement' AND status = 'approved')));
CREATE POLICY ins ON aid_grants FOR INSERT WITH CHECK (is_central());
CREATE POLICY upd ON aid_grants FOR UPDATE USING (is_central()) WITH CHECK (is_central());
CREATE POLICY see ON aid_payees FOR SELECT USING (grant_id IN (SELECT id FROM aid_grants));
CREATE POLICY ins ON aid_payees FOR INSERT WITH CHECK (is_central());
CREATE POLICY upd ON aid_payees FOR UPDATE USING (is_central()) WITH CHECK (is_central());
GRANT SELECT, INSERT ON aid_values TO sba_app;
GRANT SELECT, INSERT, UPDATE ON aid_designations, aid_grants, aid_payees TO sba_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO sba_app;
