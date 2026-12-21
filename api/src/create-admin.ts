import { pool, tx } from "./db.ts";
import { hashPassword, tempPassword } from "./security.ts";
const [username, ...name] = process.argv.slice(2);
if (!username || !name.length) { console.error("npm run create-admin -- <username> <الاسم الكامل>"); process.exit(1); }
const password = tempPassword(), hash = await hashPassword(password);
await tx({ userId: null, role: "system", branchId: null, lawyerId: null, ip: "cli" }, (q) => q("INSERT INTO users(username,full_name,password_hash,role) VALUES ($1,$2,$3,'admin')", [username.toLowerCase(), name.join(" "), hash]));
console.log(`أُنشئ المدير «${username}». كلمة المرور المؤقتة (تُعرض مرة واحدة): ${password}`);
await pool.end();
