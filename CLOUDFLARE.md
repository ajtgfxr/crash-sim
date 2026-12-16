# نشر Crash Lab على Cloudflare

هذه النسخة مهيأة كـCloudflare Worker مع Static Assets للواجهة، وقاعدة D1 للأرصدة والحسابات والجولات، وDurable Object واحد لتنسيق دورة الجولة والمؤقتات والسحب التلقائي. شاشة اللعب والإدارة وCrash Math نفسها؛ تغيّر التخزين والتشغيل الخلفي فقط. المشروع تعليمي بنقاط افتراضية، وليس نظام أموال حقيقية.

## المتطلبات

ثبّت Node.js 20 أو أحدث وnpm، وسجّل الدخول إلى حساب Cloudflare الذي ستنشر عليه. تعمل أوامر Wrangler من مجلد `crash_web`:

```bash
npm install
npx wrangler login
```

إذا كنت تستخدم Cloudflare API Token بدل تسجيل الدخول التفاعلي، اضبطه في بيئة تشغيل آمنة ولا تضعه في ملفات المشروع أو ZIP.

## إنشاء قاعدة D1 وربطها

أنشئ قاعدة D1 من الطرفية:

```bash
npm run cf:db:create
```

انسخ `database_id` (UUID) الذي يعرضه Wrangler إلى خاصية `database_id` في `wrangler.jsonc` بدل القيمة التجريبية `00000000-0000-0000-0000-000000000000`. لا تغيّر اسم قاعدة البيانات `crash-lab-db` إلا إذا مررت الاسم الجديد إلى أوامر قاعدة البيانات وأداة المدير أيضًا.

نفّذ migrations البعيدة بعد ربط المعرّف:

```bash
npm run cf:db:migrate:remote
```

أنشئ حساب المدير على قاعدة D1 البعيدة:

```bash
npm run cf:admin:remote
```

الأداة تطلب اسم المدير وكلمة مرور من الطرفية، وتخفي إدخال كلمة المرور، ثم تخزن hash فقط. استخدم كلمة مرور فريدة وطويلة. لا توجد كلمة مرور مدير افتراضية، وحساب المدير لا يحصل على رصيد لعب.

## اختبار محلي قبل النشر

قاعدة Wrangler المحلية منفصلة تمامًا عن قاعدة D1 البعيدة. تطبيق migration وإنشاء المدير محليًا لا يغيّران أي بيانات في حساب Cloudflare:

```bash
npm run cf:db:migrate:local
npm run cf:admin:local
npm run cf:dev
```

افتح `http://localhost:8787`. صفحة الإدارة متاحة على `/admin` (وقد يحوّل Static Assets مسار `/admin.html` تلقائيًا). Wrangler يحتفظ ببيانات D1 المحلية داخل `.wrangler/state/` في نسخة المشروع على جهاز التطوير.

أوامر D1 المحلية والبعيدة محددة عمدًا بوضوح: `cf:db:migrate:local` و`cf:admin:local` تستخدمان `--local`، بينما `cf:db:migrate:remote` و`cf:admin:remote` تستخدمان `--remote`. لا تستخدم `--remote` إلا بعد التأكد من `database_id` والحساب الصحيح.

## النشر

بعد نجاح الاختبار المحلي وإعداد `database_id`:

```bash
npm run cf:db:migrate:remote
npm run cf:admin:remote
npm run cf:deploy
```

يعرض Wrangler عنوان `workers.dev` بعد النشر. يمكن ربط نطاق مخصص لاحقًا من إعدادات Cloudflare Workers Routes/Custom Domains. لم تُنفّذ هذه الخطوات البعيدة ضمن إعداد الحزمة؛ تحتاج حساب Cloudflare الخاص بك، قاعدة D1 تُنشأ فيه، ومعرّفها الحقيقي.

لمتابعة السجلات وقت التشغيل:

```bash
npm run cf:tail
```

لا يحتاج هذا المشروع إلى `.env` أو سر `SESSION_SECRET` عند تشغيل Cloudflare؛ جلسات الدخول تنشأ عشوائيًا ويُخزن hash الجلسة في D1. لا ترفع ملفات `.dev.vars` أو رموز Cloudflare أو كلمات المرور إلى Git.

## قاعدة البيانات والترحيلات

الترحيل `migrations/0001_cloudflare_d1.sql` ينشئ الحسابات والجولات والرهانات والجلسات وسجل الأرصدة والتدقيق والإعدادات وحدود الطلبات، مع مشغلات محاسبية تحافظ على الخزنة الافتراضية. رصيد البداية التجريبي 5,000 CR لكل حساب لاعب يأتي من الخزنة، والخزنة الابتدائية 1,000,000 CR. حساب المدير لا يصدر نقاطًا.

SQLite التي تُستخدم مع `npm start` محلية فقط، ولا تنتقل تلقائيًا إلى D1. قاعدة D1 البعيدة تبدأ ببيانات جديدة عند تطبيق أول migration؛ حسابات المستخدمين والجلسات والجولات والأرصدة المحلية لا تُستورد. كما أن صيغة hash كلمات المرور في النسخة المحلية مختلفة، لذا أنشئ حسابات جديدة في D1 بدل نسخ قاعدة SQLite القديمة مباشرة.

## ملاحظات تشغيل مهمة

تُقدَّم ملفات `public/` كـStatic Assets، وتُوجَّه `/api/*` إلى Worker. يحافظ Worker على مسارات API الحالية. يتولى Durable Object واحد جولات Crash ويستخدم alarms قابلة للاستعادة؛ توصيل alarm قد يتأخر أو يُعاد، لذلك التسويات محمية بشرط الحالة وتُنفّذ مرة واحدة محاسبيًا، لكن المؤقت ليس ضمان توقيت لحظي دقيق. استخدم اللعبة للتوعية والتجربة فقط، ولا تعتبر النتائج أو الأرصدة أموالًا حقيقية.

تأكد قبل النشر من أن مديرًا واحدًا على الأقل أُنشئ على **قاعدة D1 البعيدة**، وأن طلبات `/api/health` و`/api/game/state` وصفحة `/admin` تعمل بعد النشر. استخدم HTTPS، وراجع صلاحيات Cloudflare ونسخ D1 الاحتياطية وسياسات الخصوصية قبل إتاحة الموقع للعامة.

## مراجع Cloudflare الرسمية

- [Workers Static Assets](https://developers.cloudflare.com/workers/static-assets/)
- [إعداد Wrangler](https://developers.cloudflare.com/workers/wrangler/configuration/)
- [بدء استخدام D1](https://developers.cloudflare.com/d1/get-started/)
- [D1 migrations](https://developers.cloudflare.com/d1/reference/migrations/)
- [D1 Worker API](https://developers.cloudflare.com/d1/worker-api/d1-database/)
- [Durable Object alarms](https://developers.cloudflare.com/durable-objects/api/alarms/)
