import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { config } from "./config.ts";

const kdf = promisify(scrypt) as (p: string, s: Buffer, n: number, o: object) => Promise<Buffer>;
const P = { N: 1 << 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const sub = (info: string) => Buffer.from(hkdfSync("sha256", config.dataKey, "", info, 32));
const encKey = sub("enc"), macKey = sub("mac");

export async function hashPassword(pw: string) {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString("base64")}$${(await kdf(pw.normalize("NFKC"), salt, 32, P)).toString("base64")}`;
}
export async function verifyPassword(pw: string, stored: string) {
  const [, s, h] = stored.split("$");
  return timingSafeEqual(await kdf(pw.normalize("NFKC"), Buffer.from(s, "base64"), 32, P), Buffer.from(h, "base64"));
}
export const passwordProblem = (pw: string) =>
  pw.length < 10 ? "كلمة المرور يجب ألا تقل عن 10 محارف" : !/\p{L}/u.test(pw) || !/\d/.test(pw) ? "كلمة المرور يجب أن تحتوي حروفاً وأرقاماً" : null;
export const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex");
export const token = () => randomBytes(32).toString("base64url");
export function tempPassword() {
  const a = "abcdefghjkmnpqrstuvwxyz23456789";
  return Array.from({ length: 12 }, (_, i) => (i && i % 4 === 0 ? "-" : "") + a[randomInt(a.length)]).join("") + randomInt(10);
}
export function encrypt(data: Buffer) {
  const iv = randomBytes(12), c = createCipheriv("aes-256-gcm", encKey, iv);
  const body = Buffer.concat([c.update(data), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]);
}
export function decrypt(b: Buffer) {
  const d = createDecipheriv("aes-256-gcm", encKey, b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]);
}
export const encText = (s: string) => encrypt(Buffer.from(s)).toString("base64");
export const decText = (s: string) => decrypt(Buffer.from(s, "base64")).toString();
export const blindIndex = (s: string) => createHmac("sha256", macKey).update(s).digest("hex");
