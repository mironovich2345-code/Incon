# Инструкция запуска закрытого пилота

Отдельный сервис ИИ-сценариста + отдельная PostgreSQL. Старый Python-сервис `incon-production` (ветка `claude/happy-sagan-yvzs26`, Dockerfile на Python, том `/data`) **не затрагивается** и не перенастраивается. Ничего из перечисленного ниже я не создавал: все шаги выполняет владелец.

## 1. Telegram-бот (BotFather)
1. В Telegram откройте @BotFather → `/newbot` → имя и username (оканчивается на `bot`).
2. Скопируйте токен. Положите его **только** в Railway Variables (`TELEGRAM_BOT_TOKEN`); не отправляйте в чат и не коммитьте. Если токен утёк — `/revoke` у BotFather.
3. `/setprivacy` не нужен (бот работает в личных чатах). `/setjoingroups` → Disable. `/setdescription` — короткое описание. `/setcommands`: `start`, `menu`, `help`, `id` (команду `/pilot` в публичный список **не добавляйте**: она только для админов).
4. Узнайте свой Telegram ID: отправьте боту `/id` после запуска (он ответит числом даже посторонним). Это число — в `PILOT_ADMIN_IDS`.

## 2. Railway: отдельный сервис и PostgreSQL
1. Создайте **новый** проект Railway (или новый сервис в отдельном проекте), не меняя `incon-production`.
2. Добавьте PostgreSQL (New → Database → PostgreSQL).
3. Добавьте сервис из GitHub-репозитория `mironovich2345-code/Incon`, ветка пилота (на момент пилота — `claude/confident-hypatia-kya05o`; **не** ветка старого сервиса). Сборка по `Dockerfile` (задано в `railway.toml`), healthcheck `/health`, реплика одна.
4. В Variables сервиса: `DATABASE_URL` = ссылка на переменную PostgreSQL (`${{Postgres.DATABASE_URL}}`), остальные — из `.env.pilot.example`. Публичный домен сервису не нужен (бот работает через long polling).
5. Миграции применяются автоматически при старте. Проверка: логи `listening`, `GET /health` → `{"status":"ok"}` (внутри Railway).

## 3. Переменные окружения
Полный список имён — `.env.pilot.example`. Обязательные: `DATABASE_URL`, `TELEGRAM_BOT_TOKEN`, `PILOT_MODE=true`, `PILOT_ADMIN_IDS`, `LLM_PROVIDER=openai`, `OPENAI_API_KEY`, `OPENAI_MODEL`, цены `OPENAI_PRICE_*`, `TRENDSEE_MODE=disabled`, `NODE_ENV=production`, `ALLOW_SYNTHETIC=false`, `SCHEDULER_ENABLED=false`. Лимиты: `PILOT_SCRIPTS_PER_MONTH`, `PILOT_MONTHLY_COST_MICRO_USD`, `GLOBAL_DAILY_COST_MICRO_USD`.
Гарантии конфигурации: Trendsee выключен и платные операции запрещены (`TRENDSEE_ALLOW_PAID=false`); синтетические тренды и тестовый генератор в production недоступны; приложение не стартует с `LLM_PROVIDER=openai` без ключа.

## 4. Список участников
В боте (от админа): `/pilot add <id> [заметка]`, `/pilot remove <id>`, `/pilot list`, `/pilot quota <id> <число генераций в месяц>`, `/pilot stats`. Альтернатива из консоли: `npm run admin -- pilot:add|pilot:remove|pilot:list`. Посторонние не могут пройти онбординг, использовать платные API, видеть данные и получать сценарии; админ-функции им недоступны и не раскрываются.

## 5. Загрузка методологии (приватно)
1. Файл-пакет `producer-v1.json` лежит у владельца вне Git. Структура: `{version, source, formulas:[…], rules:[{id, origin:"producer"|"adapted", text}]}`.
2. С вашего компьютера, используя **публичный** адрес PostgreSQL из Railway (Variables → `DATABASE_PUBLIC_URL`; содержит пароль — храните как секрет):
   `DATABASE_URL='<public url>' npm run admin -- methodology:load producer-v1.json` — проверка (ничего не пишет);
   `DATABASE_URL='<public url>' npm run admin -- methodology:load producer-v1.json --apply` — запись.
3. Проверка: `npm run admin -- formulas:list`. Формулы продюсера получают приоритет, когда у клиента есть нужные данные (подтверждённый проект или список «мотив → решение»).
4. Разрешите внешний доступ к базе только на время загрузки и затем отключите TCP-прокси.

## 6. Расходы инфраструктуры (оценка, значения не подтверждены)
Актуальные тарифы Railway проверьте на их странице цен — они меняются. Ориентир для малой нагрузки: сервис Node.js + PostgreSQL ≈ **$5–15 в месяц** суммарно (план с включённым месячным кредитом использования покрывает часть). Пилот на 2 недели ≈ **$3–8**.
OpenAI: тест — не более **$1** (жёсткий потолок, `docs/pilot-test-plan.md`); работа участников — по расчёту ≈ $0,006 за сценарий; потолки: на участника `PILOT_MONTHLY_COST_MICRO_USD` (по умолчанию $1,5 в месяц), суточный общий `GLOBAL_DAILY_COST_MICRO_USD` ($1 в сутки). Для 5 участников верхняя граница ≈ $7,5 в месяц, типичный расход — в разы меньше.
Trendsee: $0 (отключён).

## 7. Остановка пилота и отключение платных API
Быстрая остановка (в порядке срочности):
1. **Отключить платные API.** В панели OpenAI отзовите/удалите ключ проекта (или выставьте лимит $0) — это мгновенно прекращает расходы независимо от сервиса. Trendsee и так выключен.
2. **Остановить обработку.** В Railway сервис → Deployments → Remove/Stop; или `PILOT_PAUSED=true` + перезапуск (все, кроме админа, получают «на паузе», платных вызовов нет).
3. **Отключить бота.** BotFather → `/revoke` (токен перестаёт работать) или удалите переменную `TELEGRAM_BOT_TOKEN`.
4. **Данные.** Выгрузка: `npm run admin -- export:pilot --out private/export.json`. Удаление — снимите PostgreSQL в Railway (необратимо) или удалите пользователей через «Настройки → Удалить мои данные».
Неподтверждённые операции после остановки: `npm run admin -- reconcile:list`.

## 8. Что не проверено
Docker-образ в этой среде собрать нельзя (нет запущенного демона); шаги сборки (`npm ci`, `npm run build`, `npm prune --omit=dev`, запуск `node dist/index.js`) проверены вручную. Railway, Telegram и OpenAI не вызывались.
