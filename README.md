# RS-01 · ИИ-сценарист для строительства и производства

Telegram-бот (Node.js 22, TypeScript, PostgreSQL). Этап 1–2: бот, пошаговый онбординг, безопасный анализ сайта, профиль компании, главное меню, учёт расходов и лимитов. Разделы с трендами и сценариями помечены 🔒 и не имитируются.

## Запуск
```bash
npm ci
cp .env.example .env      # DATABASE_URL, TELEGRAM_BOT_TOKEN
npm run dev               # локально можно DATABASE_URL=pglite:./.pglite/dev
npm run typecheck && npm test && npm run build
```
`LLM_PROVIDER=offline` (по умолчанию) — анализ сайта без платных вызовов. `openai` включается только явно, с ключом и дневным/месячным лимитом расходов.

Healthcheck: `GET /health` (200 при живой БД, 503 иначе). Ошибки пишутся в stdout (JSON) и таблицу `error_log`, секреты маскируются.

## Railway
`railway.toml` задаёт сборку, старт и healthcheck. Ресурсы Railway этим репозиторием не создаются: сервис, PostgreSQL и переменные создаёт владелец после отдельного разрешения.

Этап 2 (RS-02): Trendsee (mock по умолчанию), Топ-10 Reels, ежедневная рассылка, конкуренты — `docs/rs02-report.md`, `docs/economics.md`.

Этап 3 (RS-03): сценарист, лор компании, методология продюсера — `docs/rs03-report.md`, `docs/methodology-import.md`, `docs/demo-scripts.md`.

Закрытый пилот (RS-03.1): `docs/rs03-1-report.md`, `docs/pilot-runbook.md`, `docs/pilot-test-plan.md`, `docs/methodology-protection.md`.

Документы: `docs/architecture.md`, `docs/reuse.md`, `docs/trendsee.md`, `docs/risks.md`, `docs/test-report.md`.
