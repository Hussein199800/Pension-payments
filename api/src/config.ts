const need = (k: string) => { const v = process.env[k]; if (!v) throw new Error(`متغير البيئة ${k} مطلوب`); return v; };
export const config = {
  databaseUrl: need("DATABASE_URL"),
  dataKey: Buffer.from(need("DATA_KEY"), "hex"), // 32 بايت
  storageDir: need("STORAGE_DIR"),
  secureCookies: process.env.COOKIE_SECURE !== "false",
  trustProxy: Number(process.env.TRUST_PROXY_HOPS ?? 0),
  port: Number(process.env.PORT ?? 4000),
  chromium: process.env.CHROMIUM_PATH,
  ratePerMinute: Number(process.env.RATE_PER_MINUTE ?? 600),
  loginPerMinute: Number(process.env.LOGIN_PER_MINUTE ?? 10),
  sessionHours: 10, idleMinutes: 45, maxFailures: 5, lockMinutes: 15, maxUpload: 10 * 1024 * 1024,
};
if (config.dataKey.length !== 32) throw new Error("DATA_KEY يجب أن يكون 64 خانة ست عشرية");
