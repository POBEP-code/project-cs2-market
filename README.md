# CS2 Market Tracker v2 (Apple Liquid Glass + Steam OpenID + AI Forecast by Gemini)

Повнофункціональне оновлення вашого проєкту для моніторингу цін CS2 зі збереженням усього попереднього функціоналу (точна комісія Steam 5%+10%, валюти USD/EUR/UAH, локальний кеш та міграція зі старої версії `cs2_market_widget_state_v1`, імпорт `line1` / `pricehistory`, Cloudflare Worker, генератор iOS Scriptable).

## Структура проєкту

```text
├── index.html                  # Основний інтерфейс (Apple Liquid Glass, 6 розділів, графіки)
├── package.json                # Залежності (лише pg для PostgreSQL)
├── vercel.json                 # Заголовки безпеки, maxDuration, Vercel Cron
├── .env.example                # Шаблон змінних середовища
├── db/
│   └── schema.sql              # Схема PostgreSQL (Neon / Supabase / Railway)
├── api/
│   ├── _lib/
│   │   ├── db.js               # Пул PostgreSQL та безпечні параметризовані запити
│   │   ├── security.js         # CORS, rate limit, парсинг та валідація Steam
│   │   ├── session.js          # Підписані HttpOnly cookie (HMAC-SHA256)
│   │   └── stats.js            # Статистика ряду, волатильність, SMA, 24H/7D/30D
│   ├── status.js               # Безпечна діагностика конфігурації (без секретів)
│   ├── steam.js                # Проксі Steam Market + автозбереження історії у БД
│   ├── steam-auth.js           # Офіційна авторизація Steam OpenID 2.0
│   ├── inventory.js            # Публічний інвентар CS2 (730/2) + групування xN
│   ├── history.js              # Історія цін із БД та пакетне обчислення 24H/7D/30D
│   ├── watchlist.js            # Синхронізація Watchlist для авторизованих користувачів
│   ├── ai-forecast.js          # Серверний AI Forecast by Gemini (gemini-3.8-flash)
│   └── cron-refresh.js         # Автоматичне фонове оновлення цін (Vercel Cron)
└── scriptable/
    └── CS2-Market-Widget.js    # Оновлений iPhone-віджет (Варіант 2 + повний бейдж + фікс фото)
```

## Швидкий деплой на Vercel

1. **Завантажте файли у ваш GitHub-репозиторій** (розпакуйте архів у корінь репозиторію та зробіть commit/push).
2. **Підключіть PostgreSQL** (рекомендовано безкоштовний [Neon](https://neon.tech) або [Supabase](https://supabase.com)):
   - Створіть базу даних і виконайте SQL із файлу `db/schema.sql`.
   - Скопіюйте рядок підключення у змінну `DATABASE_URL`.
3. **Отримайте Gemini API Key**:
   - Створіть ключ у [Google AI Studio](https://aistudio.google.com/apikey).
   - Додайте змінну `GEMINI_API_KEY` у **Vercel → Project Settings → Environment Variables**.
   - За замовчуванням використовується стабільна модель **`gemini-3.8-flash`** (`GEMINI_MODEL`).
4. **Згенеруйте `SESSION_SECRET`** (мінімум 32 символи):
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
   ```
5. **Вкажіть `APP_URL`** — точну адресу вашого сайту на Vercel (напр. `https://my-cs2-tracker.vercel.app`, без `/` в кінці) — це необхідно для перевірки `openid.return_to` у Steam OpenID.
6. *(Необов’язково)* Додайте `STEAM_WEB_API_KEY` (для імені/аватара через Steam Web API; якщо порожньо — використовується публічний XML-профіль) та `CRON_SECRET` (для захисту `/api/cron-refresh`).
7. Виконайте **Redeploy** на Vercel і відкрийте вкладку **Settings**, щоб перевірити статус усіх сервісів (`Gemini API`, `PostgreSQL`, `Session Secret`).

## Про авторизацію Steam та інвентар

- Авторизація виконується **виключно** через офіційний **Steam OpenID 2.0** (`https://steamcommunity.com/openid/login`).
- Сайт **ніколи** не запитує і не зберігає пароль Steam.
- Сесія зберігається в підписаному `HttpOnly; SameSite=Lax; Secure` cookie (`cs2_session`).
- Якщо інвентар не відображається через приватність, у Steam відкрийте: **Профіль → Редагувати профіль → Налаштування приватності → Інвентар → Відкритий**.

## Повідомлення про AI Forecast by Gemini

- Прогноз генерується **виключно на сервері** (`api/ai-forecast.js`), ключ `GEMINI_API_KEY` ніколи не потрапляє у frontend.
- Сервер спершу рахує реальну статистику (тренд, ковзні середні, волатильність, нахил, обсяг продажів).
- Якщо реальних точок цін менше 3 — Gemini **не вигадує прогноз**, а сайт чесно повідомляє про нестачу історії.

## UI-референси Apple Liquid Glass

Інтерфейс написано з нуля без копіювання стороннього коду. Як концептуальні референси для оптичної рамки, багатошарового розмиття, м’яких відблисків і градієнтних відтінків використано відкриті **MIT**-проєкти:
- `DevBehindYou/LiquidLens` (MIT License) — принцип оптичної лінзової рамки
- `iFarouqDev/iFarouqCSS` (MIT License) — градієнтні скляні відтінки та стани кнопок
