export const APP_STATUS: Record<string, string> = {
  registered: "مسجّل في الفرع", initial_review: "تدقيق أولي", sent: "أُرسل إلى المركزية", received: "مستلم في المركزية",
  under_study: "قيد الدراسة", returned: "ينتظر استكمال الوثائق", calculated: "تم احتساب الراتب", approved: "معتمد", completed: "مكتمل", rejected: "مرفوض",
};
/** الجهة المسؤولة تُشتق من الحالة كي لا يتناقضا */
export const HOLDER: Record<string, "branch" | "central" | "none"> = {
  registered: "branch", initial_review: "branch", returned: "branch", sent: "central", received: "central", under_study: "central", calculated: "central", approved: "central", completed: "none", rejected: "none",
};
export const PAY_STATUS: Record<string, string> = {
  due: "مستحق", approved: "معتمد للصرف", listed: "مدرج في قائمة الصرف", paid: "تم الصرف", late: "متأخر عن الصرف", suspended: "موقوف", cancelled: "ملغى بقرار",
};
export const PENSION_STATUS: Record<string, string> = { active: "فعّال", suspended: "موقوف", cancelled: "ملغى" };
