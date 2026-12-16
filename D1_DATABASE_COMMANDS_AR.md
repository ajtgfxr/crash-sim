# أوامر قاعدة بيانات D1

نفّذ الأوامر من داخل مجلد `crash_web`. تحتاج Node.js 20 أو أحدث، وnpm، وحساب Cloudflare.

## إنشاء قاعدة D1 على Cloudflare

```bash
npm install
npx wrangler login
npm run cf:db:create
```

انسخ UUID الذي يعرضه أمر الإنشاء، وافتح `wrangler.jsonc`. استبدل قيمة `database_id` التجريبية بالـUUID الحقيقي. احتفظ باسم القاعدة `crash-lab-db` أو حدّث أسماء الأوامر إذا غيّرته.

## إنشاء الجداول على قاعدة Cloudflare

بعد تحديث `database_id`، طبّق ملفات الترحيل على القاعدة البعيدة:

```bash
npm run cf:db:migrate:remote
```

أنشئ حساب المدير في قاعدة Cloudflare. أدخل اسم المدير وكلمة مروره في الطرفية؛ كلمة المرور لا تظهر أثناء الكتابة:

```bash
npm run cf:admin:remote
```

انشر التطبيق بعد نجاح الترحيل وإنشاء المدير:

```bash
npm run cf:deploy
```

## اختبار قاعدة محلية منفصلة

قاعدة Wrangler المحلية لا تغيّر قاعدة Cloudflare ولا تنسخ بياناتها:

```bash
npm run cf:db:migrate:local
npm run cf:admin:local
npm run cf:dev
```

افتح `http://localhost:8787` لاختبار اللعبة. بيانات قاعدة Wrangler المحلية تُحفظ داخل `.wrangler/state/`، وهذا المجلد مستبعد من ZIP.

## تشغيل أوامر Wrangler مباشرة

هذه هي الأوامر المكافئة عند الحاجة:

```bash
npx wrangler d1 create crash-lab-db
npx wrangler d1 migrations apply crash-lab-db --local
npx wrangler d1 migrations apply crash-lab-db --remote
npx wrangler d1 execute crash-lab-db --local --command "SELECT name FROM sqlite_master WHERE type='table';"
npx wrangler d1 execute crash-lab-db --remote --command "SELECT name FROM sqlite_master WHERE type='table';"
```

طبّق migrations قبل إنشاء حساب المدير. حدّث `database_id` قبل أي أمر بعيد. لا تستخدم أوامر `--remote` إذا لم تكن قد تحققت من حساب Cloudflare ومعرّف القاعدة.

## ملف قاعدة البيانات

مخطط D1 موجود في `migrations/0001_cloudflare_d1.sql`. Wrangler يتتبع تطبيق الترحيلات ولا يعيد تطبيق الترحيل المنفّذ. بيانات SQLite المحلية المستخدمة مع `npm start` لا تُنقل تلقائيًا إلى D1؛ قاعدة D1 تبدأ ببيانات جديدة.
