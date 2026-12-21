import type { Role } from "./db.ts";
export const PERMISSIONS = {
  "lawyers.edit": "إنشاء ملفات المحامين وتعديلها",
  "apps.create": "تسجيل طلبات التقاعد وإرسالها",
  "apps.process": "استلام الطلبات ودراستها وإعادتها",
  "apps.calculate": "احتساب الراتب والمعونة",
  "apps.approve": "اعتماد قرار التقاعد أو المعونة، أو رفضه",
  "docs.upload": "رفع الوثائق",
  "docs.review": "تدقيق الوثائق وطلبها",
  "pensions.adjust": "تعديل قيمة الراتب",
  "pensions.suspend": "إيقاف الراتب",
  "pensions.reactivate": "إعادة تفعيل الراتب",
  "pensions.cancel": "إلغاء الراتب بقرار",
  "deaths.confirm": "توثيق الوفاة أو رفض بلاغها",
  "heirs.review": "مراجعة أهلية الورثة بعد اعتماد القرار",
  "payout.edit": "تسجيل طرق الصرف وأرقام الحسابات",
  "payroll.approve": "فتح الشهر واعتماد الرواتب للصرف",
  "payroll.list": "إنشاء قوائم الصرف",
  "payroll.confirm": "تأكيد الصرف الفعلي للرواتب والمعونات",
  "messages.send": "المراسلات",
  "reports.view": "التقارير والتصدير",
  "import.run": "استيراد ملفات Excel",
  "reference.manage": "إدارة أسباب الإيقاف وأنواع الوثائق وقيمة المعاش والمعونة",
  "users.manage": "إدارة المستخدمين والصلاحيات",
  "settings.manage": "إدارة الفروع والإعدادات العامة",
  "audit.view": "مراجعة سجل العمليات",
} as const;
export type Permission = keyof typeof PERMISSIONS;
export const BASE: Record<Role, Permission[]> = {
  admin: Object.keys(PERMISSIONS) as Permission[],
  central: ["lawyers.edit", "apps.process", "docs.upload", "docs.review", "messages.send", "reports.view"],
  branch: ["lawyers.edit", "apps.create", "docs.upload", "messages.send", "reports.view"],
  lawyer: [],
};
/** ما يمكن للمدير منحه لموظف مركزي فوق الصلاحيات الأساسية */
export const GRANTABLE = (Object.keys(PERMISSIONS) as Permission[]).filter((p) => !BASE.central.includes(p) && !["users.manage", "settings.manage", "apps.create"].includes(p));
export const effective = (role: Role, granted: string[]) =>
  [...new Set([...BASE[role], ...(role === "central" ? granted.filter((p) => (GRANTABLE as string[]).includes(p)) : [])])] as Permission[];
