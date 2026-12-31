# نشر catmorc على Render (خطة مجانية)

هذه نسخة جاهزة لـ Render من خادم catmorc (نفس عقود `/v1` و`/bridge`).  
تخزين الجسر الافتراضي على Render: **GitHub** (بدون Postgres مدفوع).

## المتطلبات

1. حساب [Render](https://render.com) (الخطة المجانية كافية لخدمة ويب واحدة).
2. مستودع GitHub خاص للـ **كود** (مثلاً `sambossalahme-dotcom/catmorc-server`).
3. مستودع GitHub خاص للـ **تخزين** (مثلاً `sambossalahme-dotcom/catmorc-store`) — فارغ على `main` يكفي.
4. Personal Access Token بصلاحيات `repo` على مستودع التخزين.

## متغيرات البيئة

| المتغير | مطلوب | الوصف |
|---------|--------|--------|
| `STORAGE` | لا | `github` (افتراضي على Render) أو `postgres` |
| `GITHUB_TOKEN` | نعم مع github | توكن الكتابة على مستودع التخزين |
| `STORE_REPO` | نعم مع github | مثل `sambossalahme-dotcom/catmorc-store` |
| `STORE_BRANCH` | لا | افتراضي `main` |
| `GEMINI_API_KEY` | نعم للدماغ | مفتاح Gemini لمسار `/v1` |
| `BRIDGE_KEY_HASH` | لا | sha256 hex لمفتاح الجسر؛ الافتراضي هو نفس هاش Grok Build |
| `PORT` | تلقائي | Render يضبطه |
| `DATABASE_URL` | فقط مع postgres | غير مطلوب عند `STORAGE=github` |

**لا تضع مفتاح الجسر كنص صريح** — ضع فقط `sha256` في `BRIDGE_KEY_HASH`.

## خطوات النشر

1. ادفع هذا المشروع إلى مستودع GitHub الخاص بالكود.
2. في Render: **New → Blueprint** واختر المستودع (أو New Web Service يدوياً بنفس أوامر `render.yaml`).
3. املأ الأسرار (`sync: false`): `GEMINI_API_KEY`, `GITHUB_TOKEN`, `STORE_REPO`, واختيارياً `BRIDGE_KEY_HASH`.
4. انتظر البناء. فحص الصحة: `/healthz` (بدون مصادقة).
5. جرّب الجسر:
   ```bash
   curl -sS -H "X-Bridge-Key: YOUR_PLAINTEXT_KEY" https://YOUR.onrender.com/bridge/health
   ```

## ملاحظات الخطة المجانية (قد تفشل)

- الخدمة **تنام** بعد خمول ~15 دقيقة؛ أول طلب بعدها بطيء (cold start).
- الذاكرة ≈ **512 MB** — رفع ملفات كبيرة جداً دفعة واحدة قد يسبب OOM؛ ارفع على دفعات إن لزم.
- لا يوجد قرص دائم — لذلك التخزين عبر GitHub ضروري.
- حدود GitHub: حجم أصل الإصدار، ومعدّل الـ API؛ التوكن يحتاج صلاحية `repo`.
- Render Free Postgres (إن استخدمته) ينتهي بعد ~30 يوماً — لا تعتمد عليه هنا.

## أوامر البناء محلياً

```bash
npm install
npm run build
STORAGE=github GITHUB_TOKEN=… STORE_REPO=owner/store GEMINI_API_KEY=… npx next start -H 0.0.0.0 -p 3000
```

اختبارات محاكي GitHub:

```bash
node --experimental-strip-types scripts/test-bridge-github.mjs
```
