import cookie from "@fastify/cookie";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import Fastify from "fastify";
import { ZodError } from "zod";
import { admin } from "./admin.ts";
import { aids } from "./aids.ts";
import { applications } from "./applications.ts";
import { auth } from "./auth.ts";
import { config } from "./config.ts";
import { HttpError, pool } from "./db.ts";
import { files } from "./files.ts";
import { heirs } from "./heirs.ts";
import { importer } from "./import.ts";
import { lawyers } from "./lawyers.ts";
import { payroll } from "./payroll.ts";
import { reports } from "./reports.ts";

export async function build(logger = true) {
  const app = Fastify({ logger: logger ? { redact: ["req.headers.cookie"] } : false, trustProxy: config.trustProxy ? (_a: string, hop: number) => hop <= config.trustProxy : false, bodyLimit: 2 * 1024 * 1024 });
  await app.register(helmet); await app.register(cookie);
  await app.register(rateLimit, { max: config.ratePerMinute, timeWindow: "1 minute" });
  await app.register(multipart, { limits: { fileSize: config.maxUpload, files: 1, fields: 10 } });
  app.setErrorHandler((e: any, req, reply) => {
    if (e instanceof HttpError) return reply.code(e.status).send({ error: e.message });
    if (e instanceof ZodError) return reply.code(400).send({ error: e.issues[0]?.message ?? "بيانات غير صالحة", fields: Object.fromEntries(e.issues.map((i) => [i.path.join("."), i.message])) });
    const pg: Record<string, [number, string]> = { "23505": [409, "هذا السجل موجود مسبقاً (رقم نقابي أو رقم وطني أو اسم أو طلب مكرر)"], "23503": [400, "مرجع غير موجود"], "23514": [400, "البيانات لا تحقق القيود المعتمدة"], "42501": [403, "هذا الإجراء غير مسموح لحماية السجلات"], "22P02": [400, "قيمة غير صالحة"], "22007": [400, "تاريخ غير صالح"], "22008": [400, "تاريخ غير صالح"], "22003": [400, "رقم خارج النطاق"] };
    if (pg[e.code]) { req.log.warn(e); return reply.code(pg[e.code][0]).send({ error: pg[e.code][1] }); }
    if (e.statusCode === 429) return reply.code(429).send({ error: "محاولات كثيرة، انتظر دقيقة ثم أعد المحاولة" });
    if (e.statusCode === 413) return reply.code(413).send({ error: "حجم الملف يتجاوز 10 ميغابايت" });
    if (e.statusCode && e.statusCode < 500) return reply.code(e.statusCode).send({ error: "طلب غير صالح" });
    req.log.error(e); return reply.code(500).send({ error: "حدث خطأ غير متوقع" });
  });
  app.setNotFoundHandler((_, r) => r.code(404).send({ error: "المسار غير موجود" }));
  app.addHook("onSend", async (_, r) => { if (!r.getHeader("cache-control")) r.header("cache-control", "no-store"); });
  await app.register(async (api) => {
    await auth(api);
    for (const m of [admin, lawyers, applications, files, payroll, heirs, aids, reports, importer]) await m(api);
    api.get("/health", async () => { await pool.query("SELECT 1"); return { ok: true }; });
  }, { prefix: "/api" });
  return app;
}
