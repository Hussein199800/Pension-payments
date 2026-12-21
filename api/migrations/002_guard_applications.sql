-- الفرع لا يستطيع اتخاذ قرارات مركزية حتى لو تجاوز طبقة الـAPI
CREATE FUNCTION guard_application() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE k text[] := ARRAY['status','status_since','notes'];
BEGIN
  IF OLD.status IN ('completed','rejected') THEN RAISE EXCEPTION 'الطلب مغلق ولا يمكن تعديله' USING ERRCODE='insufficient_privilege'; END IF;
  IF app_role() = 'branch' AND (
     (to_jsonb(NEW) - k) IS DISTINCT FROM (to_jsonb(OLD) - k)
     OR (OLD.status, NEW.status) NOT IN (('registered','registered'),('registered','initial_review'),('initial_review','sent'),('returned','sent')))
  THEN RAISE EXCEPTION 'هذا الإجراء من صلاحية المركزية' USING ERRCODE='insufficient_privilege'; END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard BEFORE UPDATE ON applications FOR EACH ROW EXECUTE FUNCTION guard_application();
