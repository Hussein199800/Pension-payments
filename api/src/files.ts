import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { config } from "./config.ts";
import { bad, notFound, type Q } from "./db.ts";
import { notify, route, zId, zOpt, type User } from "./http.ts";
import { decrypt, encrypt, sha256 } from "./security.ts";

const MAGIC: [string, string][] = [["25504446", "application/pdf"], ["ffd8ff", "image/jpeg"], ["89504e470d0a1a0a", "image/png"]];
export const sniff = (b: Buffer) => MAGIC.find(([m]) => b.subarray(0, 8).toString("hex").startsWith(m))?.[1];

export async function readForm(req: FastifyRequest) {
  const fields: Record<string, string> = {}; let file: { name: string; data: Buffer } | null = null;
  for await (const p of req.parts()) {
    if (p.type === "file") file = { name: path.basename(p.filename || "file").slice(0, 200), data: await p.toBuffer() };
    else fields[p.fieldname] = String(p.value);
  }
  if (!file) bad("لم يتم إرفاق ملف");
  return { fields, file: file! };
}

export async function saveDocument(q: Q, u: User, lawyerId: number, f: { name: string; data: Buffer }, typeId: number, applicationId: number | null, visible: boolean, heirId: number | null = null) {
  const mime = sniff(f.data) ?? bad("نوع الملف غير مسموح. الأنواع المقبولة: PDF أو JPG أو PNG");
  const key = randomUUID();
  await mkdir(config.storageDir, { recursive: true });
  await writeFile(path.join(config.storageDir, key), encrypt(f.data), { mode: 0o600, flag: "wx" });
  const [d] = await q(`INSERT INTO documents(lawyer_id,application_id,type_id,file_name,mime,size,sha256,storage_key,uploaded_by,lawyer_visible,heir_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING id`,
    [lawyerId, applicationId, typeId, f.name, mime, f.data.length, sha256(f.data), key, u.id, visible, heirId]);
  await q("UPDATE document_requests SET fulfilled_by_document=$1, fulfilled_at=now() WHERE lawyer_id=$2 AND type_id=$3 AND heir_id IS NOT DISTINCT FROM $4 AND fulfilled_at IS NULL", [d.id, lawyerId, typeId, heirId]);
  return d.id as number;
}

export async function requestDocs(q: Q, u: User, lawyerId: number, types: number[], note: string | null, applicationId: number | null, suspensionId: number | null, heirId: number | null = null, dueOn: string | null = null) {
  for (const t of new Set(types)) await q("INSERT INTO document_requests(lawyer_id,application_id,suspension_id,type_id,note,requested_by,heir_id,due_on) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)", [lawyerId, applicationId, suspensionId, t, note, u.id, heirId, dueOn]);
}

export async function files(app: FastifyInstance) {
  route(app, "POST", "/lawyers/:id/documents", "docs.upload", async ({ q, u, req, id }) => {
    if (!(await q("SELECT 1 FROM lawyers WHERE id=$1", [id])).length) notFound();
    const { fields, file } = await readForm(req);
    const heir = fields.heir_id ? zId.parse(fields.heir_id) : null;
    if (heir && !(await q("SELECT 1 FROM heirs WHERE id=$1 AND lawyer_id=$2", [heir, id])).length) notFound();
    const [a] = await q("SELECT id FROM applications WHERE lawyer_id=$1 AND status NOT IN ('rejected','completed')", [id]);
    return { id: await saveDocument(q, u, id, file, zId.parse(fields.type_id), a?.id ?? null, u.role === "branch" || fields.lawyer_visible !== "false", heir) };
  });
  route(app, "GET", "/documents/:id/file", "any", async ({ q, id, reply }) => {
    const [d] = await q("SELECT * FROM documents WHERE id=$1", [id]); // RLS يحدد من يراها
    if (!d) return notFound();
    const data = decrypt(await readFile(path.join(config.storageDir, d.storage_key)));
    if (sha256(data) !== d.sha256) throw new Error("integrity check failed for document " + id);
    reply.header("content-type", d.mime).header("content-disposition", `attachment; filename*=UTF-8''${encodeURIComponent(d.file_name)}`).header("cache-control", "private, no-store");
    return reply.send(data);
  });
  route(app, "POST", "/documents/:id/review", "docs.review", async ({ q, u, id, body }) => {
    if (body.status === "rejected" && !body.note) bad("اذكر سبب رفض الوثيقة");
    const [d] = await q("UPDATE documents SET status=$2, review_note=$3, reviewed_by=$4, reviewed_at=now() WHERE id=$1 RETURNING lawyer_id, application_id, type_id, heir_id", [id, body.status, body.note ?? null, u.id]);
    if (!d) return notFound();
    if (body.status === "rejected") {
      await requestDocs(q, u, d.lawyer_id, [d.type_id], body.note, d.application_id, null, d.heir_id);
      await notify(q, d.lawyer_id, ["lawyer", "branch"], "docs_requested", "وثيقة تحتاج إلى تحديث", body.note, `/lawyers/${d.lawyer_id}`);
    }
  }, z.object({ status: z.enum(["accepted", "rejected"]), note: zOpt() }));
  route(app, "POST", "/lawyers/:id/document-requests", "docs.review", async ({ q, u, id, body }) => {
    if (!(await q("SELECT 1 FROM lawyers WHERE id=$1", [id])).length) notFound();
    await requestDocs(q, u, id, body.types, body.note ?? null, null, null);
    await notify(q, id, ["lawyer", "branch"], "docs_requested", "وثائق مطلوبة", body.note ?? "طُلبت وثائق جديدة لاستكمال ملفك.", `/lawyers/${id}`);
  }, z.object({ types: z.array(zId).min(1, "اختر وثيقة واحدة على الأقل"), note: zOpt() }));
}
