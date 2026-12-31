![منصة إدارة التقاعد](assets/banner.svg)

# منصة إدارة التقاعد — نقابة المحامين

ملفات التقاعد والرواتب التقاعدية في نظام واحد يربط المركزية بالفروع الأربعة عشر، مع بوابة لكل محامٍ متقاعد.

> المستودع عام: لا ترفع إليه أي ملف Excel حقيقي أو وثيقة أو ملف `.env`.

| المجلد | المحتوى |
| --- | --- |
| `api/` | الخادم (Fastify + TypeScript) وقاعدة PostgreSQL في `api/migrations` |
| `api/engine/` | محرّك الاحتساب من «حاسبة المحامي» كما هو، مع 30 حالة ذهبية |
| `web/` | الواجهة (React): لوحة الموظفين وبوابة المحامي |
| `design/` | ملف واحد للألوان والخط والشعار، تقرؤه الواجهة وتقارير PDF |
| `deploy/` | Docker وHTTPS والنسخ الاحتياطي والاستعادة |

**التوثيق:** [البنية والصلاحيات ومسارات العمل](docs/ARCHITECTURE.md) · [التشغيل على خادم النقابة](docs/DEPLOYMENT.md) · [الهوية](docs/DESIGN.md) · [القواعد وقرارات المالك والأسئلة المفتوحة](docs/ANALYSIS.md)

## نسخة العرض
تُنشر على GitHub Pages ببيانات تجريبية للقراءة فقط. GitHub Pages لا يشغّل خادماً ولا قاعدة بيانات، فالنظام الفعلي يحتاج خادماً لدى النقابة.

## التشغيل المحلي للتجربة
يلزم Node 22 وPostgreSQL 16.
```bash
cd api && npm ci && TEST_ADMIN_URL=postgres://postgres@localhost:5432/postgres SERVE=1 npm run demo   # خادم وبيانات تجريبية
cd web && npm ci && npm run dev                                                                    # http://localhost:5173
```
حسابات التجربة: `admin` `calc` `officer` `branch1`…`branch14` `lawyer`، وكلمة المرور `Secret-pass-1` (تعمل في قاعدة التجربة فقط).

## الاختبارات
`cd api && npm run typecheck && node engine/golden.test.cjs && npm test`
