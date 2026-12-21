-- منصة إدارة التقاعد: المخطط الأساسي. تُنفَّذ بحساب المالك، ويعمل التطبيق بحساب sba_app محدود الصلاحيات.
CREATE EXTENSION IF NOT EXISTS pg_trgm;

CREATE TABLE branches (
  id smallint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  code text NOT NULL UNIQUE,
  name text NOT NULL UNIQUE,
  active boolean NOT NULL DEFAULT true
);

CREATE TYPE user_role AS ENUM ('admin','central','branch','lawyer');

-- توحيد الحروف العربية لتسريع البحث وجعله متسامحاً مع الهمزات والتشكيل
CREATE FUNCTION ar_norm(t text) RETURNS text LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT lower(translate(regexp_replace(coalesce(t,''), '[ً-ْـ]', '', 'g'), 'أإآٱىةؤئ٠١٢٣٤٥٦٧٨٩', 'اااايهوي0123456789'))
$$;

CREATE TABLE lawyers (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  bar_number text NOT NULL,
  branch_id smallint NOT NULL REFERENCES branches,
  full_name text NOT NULL CHECK (length(trim(full_name)) > 2),
  father_name text, mother_name text,
  national_id_enc text,          -- AES-256-GCM
  national_id_hash text UNIQUE,  -- HMAC لكشف التكرار دون كشف الرقم
  birth_date date, phone text, address text,
  enrolled_on date,              -- تاريخ حلف اليمين / الانتساب: بداية الممارسة
  master_on date,                -- القيد في جدول الأساتذة
  retired_on date,
  decision_number text, decision_date date,
  extra jsonb NOT NULL DEFAULT '{}',   -- للتوسع نحو خدمات نقابية أخرى
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (branch_id, bar_number),
  CHECK (retired_on IS NULL OR enrolled_on IS NULL OR retired_on >= enrolled_on)
);
CREATE INDEX lawyers_name_trgm ON lawyers USING gin (ar_norm(full_name) gin_trgm_ops);
CREATE INDEX lawyers_bar_trgm ON lawyers USING gin (bar_number gin_trgm_ops);

CREATE TABLE users (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  username text NOT NULL UNIQUE CHECK (username = lower(username)),
  full_name text NOT NULL,
  password_hash text NOT NULL,
  role user_role NOT NULL,
  branch_id smallint REFERENCES branches,
  lawyer_id bigint UNIQUE REFERENCES lawyers,
  permissions text[] NOT NULL DEFAULT '{}',
  active boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT true,
  failed_attempts int NOT NULL DEFAULT 0,
  locked_until timestamptz,
  last_login_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((role = 'branch') = (branch_id IS NOT NULL)),
  CHECK ((role = 'lawyer') = (lawyer_id IS NOT NULL))
);
CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users,
  csrf text NOT NULL,
  ip text, user_agent text,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz
);
CREATE INDEX ON sessions (user_id) WHERE revoked_at IS NULL;
CREATE TABLE login_attempts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(), username text NOT NULL, ip text, success boolean NOT NULL, reason text
);
CREATE INDEX ON login_attempts (at DESC);

CREATE TABLE settings (key text PRIMARY KEY, value jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), updated_by bigint REFERENCES users);

-- قيمة المعاش الكامل (30 سنة) حسب الفترات. بلا قيمة افتراضية: لا احتساب قبل أن تُدخل المركزية القيمة وسندها.
CREATE TABLE pension_values (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  effective_from date NOT NULL CHECK (extract(day FROM effective_from) = 1),
  full_value numeric(16,2) NOT NULL CHECK (full_value > 0), currency text NOT NULL,
  decision_ref text NOT NULL,
  created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE app_status AS ENUM ('registered','initial_review','sent','received','under_study','returned','calculated','approved','completed','rejected');
CREATE SEQUENCE application_seq;
CREATE TABLE applications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  number text NOT NULL UNIQUE DEFAULT 'RET-' || to_char(now(),'YYYY') || '-' || lpad(nextval('application_seq')::text, 6, '0'),
  lawyer_id bigint NOT NULL REFERENCES lawyers,
  status app_status NOT NULL DEFAULT 'registered',
  submitted_on date NOT NULL DEFAULT current_date,
  notes text,
  calc_type text CHECK (calc_type IN ('ordinary','health')), calc_years int,
  calc_amount numeric(16,2) CHECK (calc_amount > 0), calc_currency text, calc_details jsonb,
  calculated_by bigint REFERENCES users, approved_by bigint REFERENCES users,
  decision_number text, decision_date date, entitlement_start date,
  created_by bigint NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(), status_since timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'completed' OR entitlement_start IS NOT NULL),
  CHECK (approved_by IS NULL OR approved_by <> calculated_by)  -- فصل المهام
);
CREATE UNIQUE INDEX one_open_application ON applications (lawyer_id) WHERE status <> 'rejected';
CREATE INDEX ON applications (status, status_since);
CREATE TABLE application_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  application_id bigint NOT NULL REFERENCES applications,
  at timestamptz NOT NULL DEFAULT now(), actor_id bigint REFERENCES users,
  action text NOT NULL, from_status app_status, to_status app_status, note text
);
CREATE INDEX ON application_events (application_id, id);

CREATE TABLE document_types (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL UNIQUE,
  required_for_application boolean NOT NULL DEFAULT false, active boolean NOT NULL DEFAULT true
);
CREATE TABLE documents (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL REFERENCES lawyers, application_id bigint REFERENCES applications,
  type_id int NOT NULL REFERENCES document_types,
  file_name text NOT NULL, mime text NOT NULL, size int NOT NULL, sha256 text NOT NULL,
  storage_key text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','accepted','rejected')),
  review_note text, reviewed_by bigint REFERENCES users, reviewed_at timestamptz,
  lawyer_visible boolean NOT NULL DEFAULT true,
  uploaded_by bigint NOT NULL REFERENCES users, uploaded_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON documents (lawyer_id);
CREATE TABLE document_requests (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL REFERENCES lawyers, application_id bigint REFERENCES applications,
  suspension_id bigint, type_id int NOT NULL REFERENCES document_types, note text,
  requested_by bigint NOT NULL REFERENCES users, requested_at timestamptz NOT NULL DEFAULT now(),
  fulfilled_by_document bigint REFERENCES documents, fulfilled_at timestamptz
);
CREATE INDEX ON document_requests (lawyer_id) WHERE fulfilled_at IS NULL;

CREATE TABLE pensions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL UNIQUE REFERENCES lawyers,
  application_id bigint UNIQUE REFERENCES applications,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended','cancelled')),
  start_on date NOT NULL,
  basis jsonb,                   -- أساس الاحتساب (النوع والمدة) لتطبيق الزيادات العامة؛ فارغ للمستورد دون احتساب
  cancel_decision text, cancelled_at timestamptz, cancelled_by bigint REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (status <> 'cancelled' OR cancel_decision IS NOT NULL)
);
-- سجل قيم الراتب: إضافة فقط، والقيمة السارية هي الأحدث نفاذاً
CREATE TABLE pension_amounts (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pension_id bigint NOT NULL REFERENCES pensions,
  amount numeric(16,2) NOT NULL CHECK (amount > 0), currency text NOT NULL,
  effective_from date NOT NULL, reason text NOT NULL, decision_ref text,
  created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON pension_amounts (pension_id, effective_from DESC, id DESC);

CREATE TABLE suspension_reasons (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY, name text NOT NULL UNIQUE,
  default_steps text, active boolean NOT NULL DEFAULT true
);
CREATE TABLE suspensions (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pension_id bigint NOT NULL REFERENCES pensions, lawyer_id bigint NOT NULL REFERENCES lawyers,
  reason_id int NOT NULL REFERENCES suspension_reasons, details text,
  suspended_on date NOT NULL, requested_by_party text NOT NULL,
  reactivation_steps text NOT NULL,
  executed_by bigint NOT NULL REFERENCES users, executed_at timestamptz NOT NULL DEFAULT now(),
  lifted_on date, lift_note text, lifted_by bigint REFERENCES users, lifted_at timestamptz,
  CHECK ((lifted_at IS NULL) = (lifted_by IS NULL)), CHECK (lifted_on IS NULL OR lifted_on >= suspended_on)
);
CREATE UNIQUE INDEX one_open_suspension ON suspensions (pension_id) WHERE lifted_at IS NULL;
ALTER TABLE document_requests ADD FOREIGN KEY (suspension_id) REFERENCES suspensions;

CREATE TABLE pay_periods (
  month date PRIMARY KEY CHECK (extract(day FROM month) = 1),
  pay_by date NOT NULL,  -- بعده يُعد غير المصروف متأخراً
  opened_by bigint NOT NULL REFERENCES users, opened_at timestamptz NOT NULL DEFAULT now(), CHECK (pay_by >= month)
);
CREATE SEQUENCE pay_list_seq;
CREATE TABLE pay_lists (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  number text NOT NULL UNIQUE DEFAULT 'PL-' || to_char(now(),'YYYY') || '-' || lpad(nextval('pay_list_seq')::text, 5, '0'),
  month date NOT NULL REFERENCES pay_periods, branch_id smallint REFERENCES branches,
  financial_ref text, notes text,
  created_by bigint NOT NULL REFERENCES users, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE payments (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  pension_id bigint NOT NULL REFERENCES pensions, lawyer_id bigint NOT NULL REFERENCES lawyers,
  month date NOT NULL REFERENCES pay_periods,
  amount numeric(16,2) NOT NULL CHECK (amount > 0), currency text NOT NULL,
  status text NOT NULL DEFAULT 'due' CHECK (status IN ('due','approved','listed','paid','suspended','cancelled')),
  approved_by bigint REFERENCES users, approved_at timestamptz,
  list_id bigint REFERENCES pay_lists, listed_at timestamptz,
  paid_on date, paid_ref text, paid_by bigint REFERENCES users, paid_recorded_at timestamptz,
  cancel_decision text, notes text, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pension_id, month),
  CHECK (status <> 'listed' OR list_id IS NOT NULL),
  CHECK ((status = 'paid') = (paid_on IS NOT NULL AND paid_by IS NOT NULL)),
  CHECK (status <> 'paid' OR list_id IS NOT NULL),
  CHECK (status <> 'cancelled' OR cancel_decision IS NOT NULL)
);
CREATE INDEX ON payments (month, status); CREATE INDEX ON payments (lawyer_id, month DESC); CREATE INDEX ON payments (list_id);
CREATE TABLE payment_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, payment_id bigint NOT NULL REFERENCES payments,
  at timestamptz NOT NULL DEFAULT now(), actor_id bigint REFERENCES users, from_status text, to_status text NOT NULL, note text
);
CREATE INDEX ON payment_events (payment_id);

CREATE TABLE messages (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  lawyer_id bigint NOT NULL REFERENCES lawyers, application_id bigint REFERENCES applications,
  from_side text NOT NULL CHECK (from_side IN ('central','branch')),
  kind text NOT NULL DEFAULT 'note' CHECK (kind IN ('note','inquiry','completion_request','reply')),
  body text NOT NULL CHECK (length(trim(body)) > 0), document_id bigint REFERENCES documents,
  sender_id bigint NOT NULL REFERENCES users, sent_at timestamptz NOT NULL DEFAULT now(),
  read_at timestamptz, read_by bigint REFERENCES users, closed_at timestamptz, closed_by bigint REFERENCES users
);
CREATE INDEX ON messages (lawyer_id, id);

CREATE TABLE notifications (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, user_id bigint NOT NULL REFERENCES users,
  event text NOT NULL, title text NOT NULL, body text NOT NULL, link text,
  created_at timestamptz NOT NULL DEFAULT now(), read_at timestamptz
);
CREATE INDEX ON notifications (user_id, id DESC);
-- صندوق صادر للقنوات الخارجية (SMS / WhatsApp) يُستهلك عند تفعيل مزود
CREATE TABLE notification_outbox (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, notification_id bigint NOT NULL REFERENCES notifications,
  channel text NOT NULL, status text NOT NULL DEFAULT 'queued', attempts int NOT NULL DEFAULT 0, last_error text, sent_at timestamptz,
  UNIQUE (notification_id, channel)
);

CREATE TABLE import_batches (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, file_name text NOT NULL, sha256 text NOT NULL,
  rows jsonb NOT NULL, summary jsonb NOT NULL, created_by bigint NOT NULL REFERENCES users,
  created_at timestamptz NOT NULL DEFAULT now(), committed_at timestamptz, committed_by bigint REFERENCES users
);

CREATE TABLE audit_log (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id bigint, actor_role text, ip text, table_name text NOT NULL, record_id text NOT NULL,
  op text NOT NULL, before jsonb, after jsonb
);
CREATE INDEX ON audit_log (table_name, record_id); CREATE INDEX ON audit_log (actor_id, id DESC);

-- ===== سياق المستخدم لكل معاملة =====
CREATE FUNCTION app_role() RETURNS text LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.role', true),'') $$;
CREATE FUNCTION app_user() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.user_id', true),'')::bigint $$;
CREATE FUNCTION app_branch() RETURNS int LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.branch_id', true),'')::int $$;
CREATE FUNCTION app_lawyer() RETURNS bigint LANGUAGE sql STABLE AS $$ SELECT nullif(current_setting('app.lawyer_id', true),'')::bigint $$;
CREATE FUNCTION is_central() RETURNS boolean LANGUAGE sql STABLE AS $$ SELECT coalesce(app_role() IN ('admin','central'), false) $$;

-- ===== التدقيق التلقائي ومنع الحذف =====
CREATE FUNCTION audit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE b jsonb; a jsonb; rid text; k text;
BEGIN
  a := to_jsonb(NEW) - 'password_hash' - 'national_id_enc' - 'national_id_hash' - 'rows';
  IF TG_OP = 'UPDATE' THEN
    b := to_jsonb(OLD) - 'password_hash' - 'national_id_enc' - 'national_id_hash' - 'rows';
    IF a = b AND to_jsonb(NEW) = to_jsonb(OLD) THEN RETURN NEW; END IF;
  END IF;
  rid := coalesce(a->>'id', a->>'key', a->>'month');
  INSERT INTO audit_log(actor_id, actor_role, ip, table_name, record_id, op, before, after)
  VALUES (app_user(), app_role(), current_setting('app.ip', true), TG_TABLE_NAME, rid, TG_OP, b, a);
  RETURN NEW;
END $$;
CREATE FUNCTION forbid() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION 'السجل التاريخي محمي: % على % غير مسموح', TG_OP, TG_TABLE_NAME USING ERRCODE = 'insufficient_privilege'; END $$;

DO $$ DECLARE t text; BEGIN
  FOREACH t IN ARRAY ARRAY['branches','lawyers','users','settings','pension_values','applications','document_types','documents','document_requests','pensions','pension_amounts','suspension_reasons','suspensions','pay_periods','pay_lists','payments','import_batches'] LOOP
    EXECUTE format('CREATE TRIGGER audit_t AFTER INSERT OR UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION audit()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['lawyers','users','applications','application_events','documents','document_requests','pensions','pension_amounts','suspensions','pay_periods','pay_lists','payments','payment_events','messages','audit_log','pension_values','login_attempts'] LOOP
    EXECUTE format('CREATE TRIGGER no_delete BEFORE DELETE ON %I FOR EACH ROW EXECUTE FUNCTION forbid()', t);
    EXECUTE format('CREATE TRIGGER no_truncate BEFORE TRUNCATE ON %I EXECUTE FUNCTION forbid()', t);
  END LOOP;
  FOREACH t IN ARRAY ARRAY['application_events','pension_amounts','payment_events','audit_log','pension_values','login_attempts'] LOOP
    EXECUTE format('CREATE TRIGGER no_update BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION forbid()', t);
  END LOOP;
END $$;

-- سجل الإيقاف: لا يتغير منه إلا حقول رفع الإيقاف، ومرة واحدة
CREATE FUNCTION guard_suspension() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.lifted_at IS NOT NULL OR
     (to_jsonb(NEW) - ARRAY['lifted_on','lift_note','lifted_by','lifted_at']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['lifted_on','lift_note','lifted_by','lifted_at'])
  THEN RAISE EXCEPTION 'لا يمكن تعديل سجل الإيقاف أو تاريخه' USING ERRCODE = 'insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON suspensions FOR EACH ROW EXECUTE FUNCTION guard_suspension();

-- آلة حالات الراتب الشهري: لا صرف إلا بعد الإدراج، ولا رجوع عن المصروف
CREATE FUNCTION guard_payment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('paid','cancelled') THEN RAISE EXCEPTION 'لا يمكن تعديل راتب مصروف أو ملغى' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.month <> OLD.month OR NEW.pension_id <> OLD.pension_id OR NEW.lawyer_id <> OLD.lawyer_id OR NEW.amount <> OLD.amount OR NEW.currency <> OLD.currency
    THEN RAISE EXCEPTION 'لا يمكن تغيير بيانات راتب شهري بعد إنشائه' USING ERRCODE = 'insufficient_privilege'; END IF;
  IF NEW.status <> OLD.status AND NOT ((OLD.status, NEW.status) IN
     (('due','approved'),('approved','listed'),('listed','paid'),('due','suspended'),('approved','suspended'),('listed','suspended'),
      ('suspended','due'),('due','cancelled'),('approved','cancelled'),('listed','cancelled'),('suspended','cancelled')))
    THEN RAISE EXCEPTION 'انتقال غير مسموح للراتب: % ← %', NEW.status, OLD.status USING ERRCODE = 'check_violation'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON payments FOR EACH ROW EXECUTE FUNCTION guard_payment();

-- «متأخر» حالة مشتقة من تاريخ الاستحقاق، فلا تحتاج مهمة مجدولة ولا تتقادم
CREATE VIEW payments_v WITH (security_invoker = true) AS
  SELECT p.*, CASE WHEN p.status IN ('due','approved','listed') AND current_date > pp.pay_by THEN 'late' ELSE p.status END AS display_status, pp.pay_by
  FROM payments p JOIN pay_periods pp USING (month);
CREATE VIEW pensions_v WITH (security_invoker = true) AS
  SELECT p.*, a.amount, a.currency, a.effective_from FROM pensions p LEFT JOIN LATERAL (
    SELECT amount, currency, effective_from FROM pension_amounts x WHERE x.pension_id = p.id AND x.effective_from <= greatest(current_date, p.start_on)
    ORDER BY effective_from DESC, id DESC LIMIT 1) a ON true;

-- ===== عزل البيانات على مستوى الصفوف =====
ALTER TABLE lawyers ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON lawyers FOR SELECT USING (is_central() OR (app_role()='branch' AND branch_id = app_branch()) OR (app_role()='lawyer' AND id = app_lawyer()));
CREATE POLICY ins ON lawyers FOR INSERT WITH CHECK (is_central() OR (app_role()='branch' AND branch_id = app_branch()));
CREATE POLICY upd ON lawyers FOR UPDATE USING (is_central() OR (app_role()='branch' AND branch_id = app_branch())) WITH CHECK (is_central() OR (app_role()='branch' AND branch_id = app_branch()));
DO $$ DECLARE t text; staff text := '(is_central() OR app_role()=''branch'') AND lawyer_id IN (SELECT id FROM lawyers)'; BEGIN
  FOREACH t IN ARRAY ARRAY['applications','documents','document_requests','messages','pensions','suspensions','payments'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY see ON %I FOR SELECT USING (%s)', t, CASE t
      WHEN 'messages' THEN staff
      WHEN 'documents' THEN 'lawyer_id IN (SELECT id FROM lawyers) AND (app_role() <> ''lawyer'' OR lawyer_visible)'
      ELSE 'lawyer_id IN (SELECT id FROM lawyers)' END);
    IF t IN ('pensions','suspensions','payments') THEN staff := 'is_central()'; END IF;
    EXECUTE format('CREATE POLICY ins ON %I FOR INSERT WITH CHECK (%s)', t, staff);
    EXECUTE format('CREATE POLICY upd ON %I FOR UPDATE USING (%s) WITH CHECK (%s)', t, staff, staff);
  END LOOP;
END $$;
ALTER TABLE application_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON application_events FOR SELECT USING (application_id IN (SELECT id FROM applications));
CREATE POLICY ins ON application_events FOR INSERT WITH CHECK (app_role() <> 'lawyer' AND application_id IN (SELECT id FROM applications));
ALTER TABLE pension_amounts ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON pension_amounts FOR SELECT USING (pension_id IN (SELECT id FROM pensions));
CREATE POLICY ins ON pension_amounts FOR INSERT WITH CHECK (is_central());
ALTER TABLE payment_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON payment_events FOR SELECT USING (payment_id IN (SELECT id FROM payments));
CREATE POLICY ins ON payment_events FOR INSERT WITH CHECK (is_central());
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON audit_log FOR SELECT USING (is_central());
ALTER TABLE import_batches ENABLE ROW LEVEL SECURITY;
CREATE POLICY allc ON import_batches USING (is_central()) WITH CHECK (is_central());
ALTER TABLE notifications ENABLE ROW LEVEL SECURITY;
CREATE POLICY see ON notifications FOR SELECT USING (user_id = app_user());
CREATE POLICY upd ON notifications FOR UPDATE USING (user_id = app_user());

-- إرسال إشعار لمجموعة مستلمين دون منح المرسل حق قراءة إشعارات غيره
CREATE FUNCTION notify_users(p_lawyer bigint, p_targets text[], p_event text, p_title text, p_body text, p_link text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE ch jsonb := coalesce((SELECT value FROM settings WHERE key = 'external_channels'), '[]');
BEGIN
  WITH n AS (
    INSERT INTO notifications(user_id, event, title, body, link)
    SELECT u.id, p_event, p_title, p_body, CASE WHEN u.role = 'lawyer' THEN '/portal' ELSE p_link END
    FROM users u, lawyers l WHERE l.id = p_lawyer AND u.active AND u.id IS DISTINCT FROM app_user() AND (
      ('lawyer' = ANY(p_targets) AND u.lawyer_id = l.id) OR
      ('branch' = ANY(p_targets) AND u.role = 'branch' AND u.branch_id = l.branch_id) OR
      ('central' = ANY(p_targets) AND u.role = 'central'))
    RETURNING id, user_id)
  INSERT INTO notification_outbox(notification_id, channel)
  SELECT n.id, c FROM n JOIN users u ON u.id = n.user_id AND u.role = 'lawyer', jsonb_array_elements_text(ch) c;
END $$;

-- ===== حساب التطبيق: بلا DELETE إطلاقاً =====
GRANT USAGE ON SCHEMA public TO sba_app;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA public TO sba_app;
GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO sba_app;
REVOKE INSERT, UPDATE ON audit_log, notifications, notification_outbox FROM sba_app;
GRANT UPDATE (read_at) ON notifications TO sba_app;
REVOKE UPDATE ON application_events, pension_amounts, payment_events, pension_values, login_attempts FROM sba_app;

-- بيانات مرجعية (ليست بيانات تجريبية)
INSERT INTO branches(code, name) VALUES ('DAM','دمشق'),('RDM','ريف دمشق'),('ALP','حلب'),('HMS','حمص'),('HMA','حماة'),('LAT','اللاذقية'),('TAR','طرطوس'),('IDL','إدلب'),('DEZ','دير الزور'),('HAS','الحسكة'),('RAQ','الرقة'),('DRA','درعا'),('SWD','السويداء'),('QUN','القنيطرة');
