import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { bad, notFound, HttpError, type Q } from "./db.ts";
import { notify, paging, route, Where, zId, zOpt, zOptDate, zText } from "./http.ts";
import { blindIndex, decText, encText, hashPassword, tempPassword } from "./security.ts";
import { HOLDER } from "./labels.ts";

const zLawyer = z.object({
  bar_number: zText(30), branch_id: zId, full_name: zText(150), father_name: zOpt(100), mother_name: zOpt(100),
  national_id: z.preprocess((v) => (v === "" ? null : v), z.string().regex(/^\d{8,14}$/, "الرقم الوطني يجب أن يكون أرقاماً فقط").nullable().optional()),
  birth_date: zOptDate, phone: zOpt(30), address: zOpt(300), enrolled_on: zOptDate, master_on: zOptDate, retired_on: zOptDate, decision_number: zOpt(60), decision_date: zOptDate,
});
const COLS = ["bar_number", "branch_id", "full_name", "father_name", "mother_name", "birth_date", "phone", "address", "enrolled_on", "master_on", "retired_on", "decision_number", "decision_date"];

export function lawyerFilter(query: any) {
  const w = new Where();
  for (const word of String(query.q ?? "").trim().split(/\s+/).filter(Boolean).slice(0, 6)) w.add("(ar_norm(l.full_name) LIKE '%'||ar_norm(?)||'%' OR l.bar_number LIKE '%'||ar_norm(?)||'%')", word.replace(/[%_\\]/g, "\\$&"));
  w.add("l.branch_id = ?::int", query.branch);
  if (query.status === "none") w.raw("p.id IS NULL"); else w.add("p.status = ?", query.status);
  w.add("l.retired_on >= ?::date", query.from).add("l.retired_on <= ?::date", query.to);
  return w;
}

async function fullFile(q: Q, id: number, lawyer: boolean) {
  const [l] = await q("SELECT l.*, b.name branch FROM lawyers l JOIN branches b ON b.id=l.branch_id WHERE l.id=$1", [id]);
  if (!l) return notFound();
  const national_id = l.national_id_enc ? decText(l.national_id_enc) : null;
  delete l.national_id_enc; delete l.national_id_hash;
  const [apps, documents, requests, [pension], suspensions, payments] = [
    await q("SELECT id, number, status, submitted_on, status_since, decision_number, decision_date, entitlement_start FROM applications WHERE lawyer_id=$1 ORDER BY id DESC", [id]),
    await q("SELECT d.id, d.type_id, d.heir_id, (SELECT h.full_name FROM heirs h WHERE h.id=d.heir_id) heir_name, t.name type, d.file_name, d.mime, d.size, d.status, d.review_note, d.uploaded_at, d.lawyer_visible FROM documents d JOIN document_types t ON t.id=d.type_id WHERE d.lawyer_id=$1 ORDER BY d.id DESC", [id]),
    await q("SELECT r.id, r.heir_id, (SELECT h.full_name FROM heirs h WHERE h.id=r.heir_id) heir_name, t.name type, r.type_id, r.note, r.requested_at, r.due_on FROM document_requests r JOIN document_types t ON t.id=r.type_id WHERE r.lawyer_id=$1 AND r.fulfilled_at IS NULL ORDER BY r.id", [id]),
    await q("SELECT * FROM pensions_v WHERE lawyer_id=$1 AND kind='own'", [id]),
    await q(`SELECT s.id, s.pension_id, h.full_name heir_name, r.name reason, s.details, s.suspended_on, s.requested_by_party, s.reactivation_steps, s.executed_at, s.lifted_on, s.lift_note${lawyer ? "" : ", u.full_name executed_by, u2.full_name lifted_by"}
             FROM suspensions s JOIN suspension_reasons r ON r.id=s.reason_id JOIN users u ON u.id=s.executed_by LEFT JOIN users u2 ON u2.id=s.lifted_by JOIN pensions n ON n.id=s.pension_id LEFT JOIN heirs h ON h.id=n.heir_id WHERE s.lawyer_id=$1 ORDER BY s.id DESC`, [id]),
    await q(`SELECT p.id, p.month, p.amount, p.currency, p.diff, p.status, p.display_status, p.pay_by, p.approved_at, p.listed_at, p.paid_on, p.paid_ref, pl.number list_number, coalesce(p.paid_ref, pl.financial_ref) financial_ref, p.cancel_decision${lawyer ? "" : ", p.notes, p.death_hold"}
             FROM payments_v p LEFT JOIN pay_lists pl ON pl.id=p.list_id WHERE p.lawyer_id=$1 AND p.kind='own' ORDER BY p.month DESC`, [id]),
  ];
  const amounts = pension ? await q(`SELECT a.amount, a.currency, a.effective_from, a.reason, a.decision_ref, a.created_at FROM pension_amounts a WHERE pension_id=$1 ORDER BY effective_from DESC, id DESC`, [pension.id]) : [];
  const [payout] = pension ? await q("SELECT method, provider, recipient, account_last4, created_at FROM payout_methods WHERE pension_id=$1 ORDER BY id DESC LIMIT 1", [pension.id]) : [];
  const [death] = lawyer ? [] : await q("SELECT id, died_on, status FROM deaths WHERE lawyer_id=$1 AND status <> 'rejected'", [id]);
  const heirs = death ? await q("SELECT id, full_name FROM heirs WHERE lawyer_id=$1 AND removed_at IS NULL ORDER BY id", [id]) : [];
  const app = apps[0];
  const timeline = app ? await q(`SELECT e.id, e.at, e.action, e.from_status, e.to_status, e.note${lawyer ? "" : ", u.full_name actor"} FROM application_events e LEFT JOIN users u ON u.id=e.actor_id WHERE application_id=$1 ORDER BY e.id`, [app.id]) : [];
  const aids = await q("SELECT g.id, g.kind, g.amount, g.currency, g.decision_number, g.decision_date, g.details->'steps' steps, p.status, p.paid_on, p.paid_ref FROM aid_grants g JOIN aid_payees p ON p.grant_id=g.id WHERE g.lawyer_id=$1 AND g.kind<>'death' AND g.status='approved'", [id]);
  const designations = await q("SELECT id, full_name, relation, letter_ref, letter_date FROM aid_designations WHERE lawyer_id=$1 AND revoked_at IS NULL ORDER BY id", [id]);
  // شرح احتساب راتبه كما اعتُمد؛ لا يظهر قبل الاعتماد
  const [calc] = await q("SELECT calc_amount amount, calc_currency currency, calc_years years, calc_details details FROM applications WHERE lawyer_id=$1 AND status IN ('approved','completed') ORDER BY id DESC LIMIT 1", [id]);
  return { aids, designations, calc: calc ?? null, lawyer: { ...l, national_id }, applications: apps.map((a) => ({ ...a, holder: HOLDER[a.status] })), timeline, documents, requests, pension: pension ?? null, payout: payout ?? null, death: death ?? null, heirs, amounts, suspensions, payments };
}

export async function lawyers(app: FastifyInstance) {
  route(app, "GET", "/lawyers", "staff", async ({ q, query }) => {
    const w = lawyerFilter(query), pg = paging(query);
    const sort = ({ name: "l.full_name", bar: "l.bar_number", retired: "l.retired_on DESC NULLS LAST", amount: "p.amount DESC NULLS LAST" } as any)[query.sort] ?? "l.id DESC";
    const from = "FROM lawyers l JOIN branches b ON b.id=l.branch_id LEFT JOIN pensions_v p ON p.lawyer_id=l.id AND p.kind='own'";
    const rows = await q(`SELECT l.id, l.bar_number, l.full_name, b.name branch, l.retired_on, p.status pension_status, p.amount, p.currency,
      (SELECT a.status FROM applications a WHERE a.lawyer_id=l.id ORDER BY a.id DESC LIMIT 1) app_status ${from} ${w.sql} ORDER BY ${sort}, l.id ${pg.sql}`, w.args);
    const [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { rows, total: n, page: pg.page, size: pg.size };
  });
  route(app, "POST", "/lawyers", "lawyers.edit", async ({ q, u, body }) => {
    const branch = u.role === "branch" ? u.branch_id : body.branch_id;
    const v = { ...body, branch_id: branch };
    const [l] = await q(`INSERT INTO lawyers(${COLS.join()},national_id_enc,national_id_hash) VALUES (${COLS.map((_, i) => "$" + (i + 1)).join()},$14,$15) RETURNING id`,
      [...COLS.map((c) => v[c] ?? null), v.national_id ? encText(v.national_id) : null, v.national_id ? blindIndex(v.national_id) : null]);
    return l;
  }, zLawyer);
  route(app, "PATCH", "/lawyers/:id", "lawyers.edit", async ({ q, u, id, body }) => {
    const [l] = await q("SELECT l.*, EXISTS(SELECT 1 FROM pensions p WHERE p.lawyer_id=l.id) OR EXISTS(SELECT 1 FROM applications a WHERE a.lawyer_id=l.id AND a.status NOT IN ('registered','initial_review','returned','rejected')) AS locked FROM lawyers l WHERE id=$1", [id]);
    if (!l) return notFound();
    if (u.role === "branch") {
      delete body.branch_id;
      const changed = Object.keys(body).filter((k) => !["phone", "address"].includes(k) && (k === "national_id" ? (body[k] ? blindIndex(body[k]) : null) !== l.national_id_hash : (body[k] ?? null) !== l[k]));
      if (l.locked && changed.length) throw new HttpError(403, "الملف لدى المركزية؛ يستطيع الفرع تعديل الهاتف والعنوان فقط");
    }
    const keys = COLS.filter((c) => c in body), args: unknown[] = [id, ...keys.map((k) => body[k])];
    const set = keys.map((k, i) => `${k}=$${i + 2}`);
    if ("national_id" in body) { args.push(body.national_id ? encText(body.national_id) : null, body.national_id ? blindIndex(body.national_id) : null); set.push(`national_id_enc=$${args.length - 1}`, `national_id_hash=$${args.length}`); }
    if (set.length) await q(`UPDATE lawyers SET ${set.join()}, updated_at=now() WHERE id=$1`, args);
  }, zLawyer.partial());
  route(app, "GET", "/lawyers/:id", "staff", async ({ q, id }) => {
    const f = await fullFile(q, id, false);
    const messages = await q(`SELECT m.*, u.full_name sender, d.file_name FROM messages m JOIN users u ON u.id=m.sender_id LEFT JOIN documents d ON d.id=m.document_id WHERE m.lawyer_id=$1 ORDER BY m.id`, [id]);
    const [account] = await q("SELECT username, active, last_login_at FROM users WHERE lawyer_id=$1", [id]);
    return { ...f, messages, account: account ?? null };
  });
  // إنشاء حساب البوابة أو إعادة ضبط كلمة مروره؛ تُعرض كلمة المرور المؤقتة مرة واحدة فقط
  route(app, "POST", "/lawyers/:id/account", "lawyers.edit", async ({ q, id }) => {
    const [l] = await q("SELECT l.*, b.code FROM lawyers l JOIN branches b ON b.id=l.branch_id WHERE l.id=$1", [id]);
    if (!l) return notFound();
    if ((await q("SELECT 1 FROM deaths WHERE lawyer_id=$1 AND status='confirmed'", [id])).length) bad("سُجّلت وفاة المحامي؛ لا يُصدر حساب باسمه");
    const password = tempPassword(), hash = await hashPassword(password);
    const [ex] = await q("SELECT id, username FROM users WHERE lawyer_id=$1", [id]);
    if (ex) {
      await q("UPDATE users SET password_hash=$2, must_change_password=true, failed_attempts=0, locked_until=NULL WHERE id=$1", [ex.id, hash]);
      await q("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND revoked_at IS NULL", [ex.id]);
      return { username: ex.username, password };
    }
    const username = `${l.code}-${l.bar_number}`.toLowerCase().replace(/\s+/g, "");
    await q("INSERT INTO users(username,full_name,password_hash,role,lawyer_id) VALUES ($1,$2,$3,'lawyer',$4)", [username, l.full_name, hash, id]);
    return { username, password };
  });
  route(app, "GET", "/portal", "lawyer", ({ q, u }) => fullFile(q, u.lawyer_id!, true));

  // ===== المراسلات =====
  route(app, "GET", "/messages", "staff", async ({ q, u, query }) => {
    const side = u.role === "branch" ? "branch" : "central", w = new Where();
    if (query.box === "sent") w.add("m.from_side = ?", side); else w.add("m.from_side <> ?", side);
    if (query.state === "unread") w.raw("m.read_at IS NULL"); if (query.state === "open") w.raw("m.closed_at IS NULL");
    w.add("l.branch_id = ?::int", query.branch);
    const pg = paging(query), from = "FROM messages m JOIN lawyers l ON l.id=m.lawyer_id JOIN branches b ON b.id=l.branch_id JOIN users u ON u.id=m.sender_id";
    const [{ n }] = await q(`SELECT count(*)::int n ${from} ${w.sql}`, w.args);
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT m.id, m.lawyer_id, m.kind, m.body, m.from_side, m.sent_at, m.read_at, m.closed_at, l.full_name lawyer, b.name branch, u.full_name sender ${from} ${w.sql} ORDER BY m.id DESC ${pg.sql}`, w.args) };
  });
  route(app, "POST", "/lawyers/:id/messages", "messages.send", async ({ q, u, id, body }) => {
    if (!(await q("SELECT 1 FROM lawyers WHERE id=$1", [id])).length) notFound();
    if (body.document_id && !(await q("SELECT 1 FROM documents WHERE id=$1 AND lawyer_id=$2", [body.document_id, id])).length) bad("المرفق غير موجود في هذا الملف");
    const side = u.role === "branch" ? "branch" : "central";
    const [m] = await q("INSERT INTO messages(lawyer_id,from_side,kind,body,document_id,sender_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id", [id, side, body.kind, body.body, body.document_id ?? null, u.id]);
    await notify(q, id, [side === "branch" ? "central" : "branch"], "message", side === "branch" ? "مراسلة من الفرع" : "مراسلة من المركزية", body.body.slice(0, 140), `/lawyers/${id}?tab=messages`);
    return m;
  }, z.object({ kind: z.enum(["note", "inquiry", "completion_request", "reply"]), body: zText(4000), document_id: zId.nullish() }));
  route(app, "POST", "/lawyers/:id/messages/read", "staff", ({ q, u, id }) =>
    q("UPDATE messages SET read_at=now(), read_by=$2 WHERE lawyer_id=$1 AND read_at IS NULL AND from_side <> $3", [id, u.id, u.role === "branch" ? "branch" : "central"]).then(() => ({ ok: true })));
  route(app, "POST", "/messages/:id/close", "messages.send", ({ q, u, id }) => q("UPDATE messages SET closed_at=now(), closed_by=$2 WHERE id=$1 AND closed_at IS NULL", [id, u.id]).then(() => ({ ok: true })));

  // ===== الإشعارات =====
  route(app, "GET", "/notifications", "any", async ({ q, query }) => {
    const pg = paging(query), [{ n }] = await q("SELECT count(*)::int n FROM notifications");
    return { total: n, page: pg.page, size: pg.size, rows: await q(`SELECT * FROM notifications ORDER BY id DESC ${pg.sql}`) };
  });
  route(app, "POST", "/notifications/read", "any", ({ q }) => q("UPDATE notifications SET read_at=now() WHERE read_at IS NULL").then(() => ({ ok: true })));
}
