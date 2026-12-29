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
export const PENSION_STATUS: Record<string, string> = { active: "فعّال", suspended: "موقوف", cancelled: "ملغى", ended: "منتهٍ" };
export const RELATION: Record<string, string> = { spouse: "زوج/زوجة", son: "ابن", daughter: "ابنة", father: "أب", mother: "أم", sister: "أخت" };
export const HEIR_STOP: Record<string, string> = { married: "زواج", hasIncome: "عمل أو مورد يكفي", remarried: "زواج الأرمل أو الأرملة", study: "انتهاء الدراسة أو انقطاعها", died: "وفاة الوارث", other: "سبب آخر" };
export const PAYOUT: Record<string, string> = { bank: "حساب مصرفي", post: "السورية للبريد أو خدمة حوالات", branch: "مقر الفرع", other: "طريقة أخرى" };
/** صلات كتاب التخصيص أوسع من صلات المعاش: الأشقاء والأقارب حتى الدرجة الرابعة */
export const AID_RELATION: Record<string, string> = { ...RELATION, brother: "أخ", other: "قريب حتى الدرجة الرابعة" };
export const AID_KIND: Record<string, string> = { retirement: "معونة تقاعد", death: "معونة وفاة", lump: "تعويض لمرة واحدة" };
export const AID_STATUS: Record<string, string> = { calculated: "محتسبة وتنتظر الاعتماد", approved: "معتمدة ولم تُصرف", part: "صُرف بعضها", paid: "صُرفت", cancelled: "ملغاة" };
