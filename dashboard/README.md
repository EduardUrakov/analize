# Дашборд UX-аудита (MVP)

Публичная страница: вставляешь адрес сайта, отмечаешь галочками проверки — и через
несколько минут получаешь готовый отчёт (HTML + PDF), собранный тем же пайплайном,
что и ручной прогон (`checks/run-audit.mjs`).

```
Браузер (dashboard/web)          Прокси (dashboard/proxy)        GitHub Actions
──────────────────────           ─────────────────────────        ─────────────
POST /api/audit ────────────────► валидация URL + rate limit ───► workflow_dispatch
                                   (Cloudflare Worker,            audit.yml:
                                    секрет GitHub live здесь)      run-audit.mjs → отчёт
GET /api/audit/:id ◄──────────── статус прогона ◄───────────────  + коммит отчёта в reports/
GET /api/runs ◄───────────────── список прогонов                 Pages деплоит UI + отчёты
```

Отчёт живёт в репозитории в `reports/<run_id>/` и публикуется через GitHub Pages:
`<PAGES_BASE>/reports/<run_id>/report.html` и `report.pdf`.

---

## Состав

| Путь | Что это |
|---|---|
| `dashboard/web/` | Статический UI: `index.html`, `styles.css`, `app.js`, `config.js` |
| `dashboard/proxy/` | Cloudflare Worker: запуск, статус, список прогонов, лимиты |
| `.github/workflows/audit.yml` | Прогон проверок на runner'е, коммит отчёта в `reports/` |
| `.github/workflows/pages.yml` | Деплой сайта (UI + отчёты) на GitHub Pages |
| `checks/run-audit.mjs` | Оркестратор: URL → targets → проверки → merge → validate → отчёт → PDF |

---

## Деплой

### 1. Репозиторий на GitHub

1. Создайте **публичный** репозиторий (например `EduardUrakov/analize`) и запушьте проект.
2. Ветка по умолчанию — `main` (её использует прокси и workflow).
3. **Settings → Pages → Source: GitHub Actions** (деплой делает workflow, не ветка).

### 2. Токен для прокси

1. [github.com/settings/personal-access-tokens](https://github.com/settings/personal-access-tokens) → **Generate new token (fine-grained)**.
2. Repository access: только нужный репозиторий.
3. Permissions: **Actions: Read and write**, **Metadata: Read** (выставится сам).
4. Скопируйте токен — он понадобится в шаге 4.

### 3. Cloudflare Worker

Нужен бесплатный аккаунт Cloudflare и [wrangler](https://developers.cloudflare.com/workers/wrangler/):

```bash
npm install -g wrangler   # если ещё не установлен
wrangler login
cd dashboard/proxy
```

1. Создайте KV-namespace для лимитов и подставьте его `id` в `wrangler.toml`:

   ```bash
   wrangler kv namespace create RATE_LIMIT
   ```

2. Проверьте `[vars]` в `wrangler.toml`:
   - `GITHUB_REPO` — `EduardUrakov/analize` (поправьте под свой репозиторий);
   - `PAGES_BASE` — `https://eduardurakov.github.io/analize` (project pages: `/<repo>`);
   - `ALLOWED_ORIGINS` — origin сайта + локальная разработка.

3. Задайте токен секретом:

   ```bash
   wrangler secret put GITHUB_TOKEN
   ```

4. Задеплойте:

   ```bash
   wrangler deploy
   ```

   Вывод даст URL вида `https://ux-audit-proxy.<аккаунт>.workers.dev`.

### 4. Подключить UI к прокси

Откройте `dashboard/web/config.js` и впишите URL Worker:

```js
window.AUDIT_CONFIG = {
  apiBase: 'https://ux-audit-proxy.<аккаунт>.workers.dev',
};
```

Запушьте — workflow `Pages` задеплоит сайт. Проверка:

```bash
curl https://ux-audit-proxy.<аккаунт>.workers.dev/api/health
# {"ok":true}
```

---

## Проверка end-to-end

1. Откройте сайт, вставьте адрес (например `https://example.com`), оставьте все галочки.
2. «Запустить аудит» → статусы: очередь → идёт проверка → публикация → готово.
3. Кнопки «Открыть отчёт» и «Скачать PDF».
4. Параллельно можно смотреть запуски: репозиторий → Actions → «Audit».

---

## Как это работает

- Прокси **не** запускает Playwright сам: он только валидирует запрос, кладёт лимит в KV
  и дёргает `workflow_dispatch`. Сам прогон — на runner'е GitHub Actions.
- `audit.yml` вызывает `checks/run-audit.mjs`: генерирует `targets.json` из URL, прогоняет
  выбранные проверки на выбранных устройствах, делает merge → validate → отчёт → PDF.
- Отчёт коммитится в `reports/<run_id>/` (только `report.html`, `report.pdf`, `screenshots/`),
  затем workflow `Pages` публикует его вместе с UI.
- Статус прогона UI узнаёт по имени запуска: workflow называется `audit <run_id>`,
  прокси ищет его в списке `workflow_dispatch`-запусков.

## Ограничения MVP

- **Очередь вместо параллелизма**: прогоны идут строго по одному (`concurrency`),
  чтобы не конкурировать за push в репозиторий. Ожидание в час пик — минуты.
- **Отчёты публичны**: они лежат в публичном репозитории и на Pages. Для клиентских
  аудитов под NDA это не подходит — для такого нужен приватный контур (S3/R2 + подписанные
  ссылки, отдельный репозиторий).
- **Лимиты**: 3 запуска в час и 60 в сутки на IP, один активный прогон на IP
  (настраивается в `worker.js`). Без KV-биндинга лимиты не работают.
- **Без проверки владения доменом**: любой может запустить аудит чужого сайта.
  Для публичного запуска стоит добавить подтверждение владения (DNS TXT или мета-тег).
- **Стоимость**: 0 ₽ при публичном репозитории (бесплатные минуты GitHub Actions),
  Cloudflare Workers/KV в бесплатном тарифе.

## Локальная разработка UI

```bash
cd dashboard/web
python -m http.server 8080
# http://localhost:8080 — при пустом apiBase UI покажет предупреждение
```

Для полного локального прогона без GitHub:

```bash
node checks/fixture/serve.js &   # стенд с заложенными дефектами
node checks/run-audit.mjs --url http://127.0.0.1:8787/landing.html \
  --out checks/runs/local-test --checks layout,touch,a11y,perf,funnel \
  --devices chromium-emu
```
