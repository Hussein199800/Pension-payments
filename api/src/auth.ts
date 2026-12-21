import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { config } from "./config.ts";
import { bad, HttpError, tx, type Ctx } from "./db.ts";
import { route } from "./http.ts";
import { effective } from "./permissions.ts";
import { hashPassword, passwordProblem, sha256, token, verifyPassword } from "./security.ts";

const COOKIE = "sba_session";
const sys = (ip: string): Ctx => ({ userId: null, role: "system", branchId: null, lawyerId: null, ip });
const dummy = await hashPassword(token());

export async function auth(app: FastifyInstance) {
  app.decorateRequest("user", null);
  app.addHook("onRequest", async (req) => {
    const t = req.cookies[COOKIE];
    if (t) {
      const h = sha256(t);
      const [s] = await tx(sys(req.ip), (q) => q(
        `UPDATE sessions s SET last_seen_at = now() FROM users u WHERE s.token_hash=$1 AND u.id=s.user_id AND u.active AND s.revoked_at IS NULL
         AND s.expires_at > now() AND s.last_seen_at > now() - make_interval(mins => $2) RETURNING s.csrf, u.*`, [h, config.idleMinutes]));
      if (s) req.user = { id: s.id, username: s.username, full_name: s.full_name, role: s.role, branch_id: s.branch_id, lawyer_id: s.lawyer_id, must_change_password: s.must_change_password, permissions: effective(s.role, s.permissions), csrf: s.csrf, sessionHash: h };
    }
    if (req.user && req.method !== "GET" && req.headers["x-csrf-token"] !== req.user.csrf && !req.url.endsWith("/auth/login")) throw new HttpError(403, "انتهت صلاحية الصفحة، يرجى تحديثها");
  });

  app.post("/auth/login", { config: { rateLimit: { max: config.loginPerMinute, timeWindow: "1 minute" } } }, async (req, reply) => {
    const b = z.object({ username: z.string().trim().toLowerCase().min(1).max(100), password: z.string().min(1).max(200) }).parse(req.body);
    const res = await tx(sys(req.ip), async (q) => {
      const [u] = await q("SELECT * FROM users WHERE username=$1 FOR UPDATE", [b.username]);
      const ok = await verifyPassword(b.password, u?.password_hash ?? dummy);
      const locked = u?.locked_until && u.locked_until > new Date();
      const reason = !u ? "مستخدم غير معروف" : !u.active ? "حساب معطّل" : locked ? "حساب مقفل مؤقتاً" : !ok ? "كلمة مرور خاطئة" : null;
      await q("INSERT INTO login_attempts(username, ip, success, reason) VALUES ($1,$2,$3,$4)", [b.username, req.ip, !reason, reason]);
      if (u && !ok && !locked) await q(
        `UPDATE users SET failed_attempts = CASE WHEN failed_attempts+1 >= $2 THEN 0 ELSE failed_attempts+1 END,
         locked_until = CASE WHEN failed_attempts+1 >= $2 THEN now() + make_interval(mins => $3) END WHERE id=$1`, [u.id, config.maxFailures, config.lockMinutes]);
      if (reason) return null;
      const t = token();
      await q("INSERT INTO sessions(token_hash,user_id,csrf,ip,user_agent,expires_at) VALUES ($1,$2,$3,$4,$5, now() + make_interval(hours => $6))",
        [sha256(t), u.id, token(), req.ip, String(req.headers["user-agent"] ?? "").slice(0, 300), config.sessionHours]);
      await q("UPDATE users SET failed_attempts=0, locked_until=NULL, last_login_at=now() WHERE id=$1", [u.id]);
      return t;
    });
    if (!res) throw new HttpError(401, "بيانات الدخول غير صحيحة، أو أن الحساب مقفل مؤقتاً");
    reply.setCookie(COOKIE, res, { httpOnly: true, sameSite: "strict", secure: config.secureCookies, path: "/", maxAge: config.sessionHours * 3600 });
    return { ok: true };
  });

  route(app, "GET", "/auth/me", "any", async ({ q, u }) => {
    const [n] = await q("SELECT count(*)::int unread FROM notifications WHERE read_at IS NULL");
    const [b] = u.branch_id ? await q("SELECT name FROM branches WHERE id=$1", [u.branch_id]) : [null];
    const { sessionHash, ...me } = u;
    return { ...me, branch: b?.name ?? null, unread: n.unread };
  });
  route(app, "POST", "/auth/logout", "any", async ({ q, u, reply }) => {
    await q("UPDATE sessions SET revoked_at=now() WHERE token_hash=$1", [u.sessionHash]);
    reply.clearCookie(COOKIE, { path: "/" });
  });
  route(app, "POST", "/auth/password", "any", async ({ q, u, body }) => {
    const [r] = await q("SELECT password_hash FROM users WHERE id=$1", [u.id]);
    if (!(await verifyPassword(body.current, r.password_hash))) bad("كلمة المرور الحالية غير صحيحة");
    if (body.current === body.next) bad("اختر كلمة مرور مختلفة عن الحالية");
    const p = passwordProblem(body.next); if (p) bad(p);
    await q("UPDATE users SET password_hash=$2, must_change_password=false WHERE id=$1", [u.id, await hashPassword(body.next)]);
    await q("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND token_hash<>$2 AND revoked_at IS NULL", [u.id, u.sessionHash]);
  }, z.object({ current: z.string().max(200), next: z.string().max(200) }));
  route(app, "GET", "/auth/sessions", "any", ({ q, u }) =>
    q("SELECT left(token_hash,16) id, ip, user_agent, created_at, last_seen_at, token_hash=$2 AS current FROM sessions WHERE user_id=$1 AND revoked_at IS NULL AND expires_at>now() ORDER BY last_seen_at DESC", [u.id, u.sessionHash]));
  route(app, "POST", "/auth/sessions/revoke-others", "any", ({ q, u }) =>
    q("UPDATE sessions SET revoked_at=now() WHERE user_id=$1 AND token_hash<>$2 AND revoked_at IS NULL", [u.id, u.sessionHash]).then(() => ({ ok: true })));
}
