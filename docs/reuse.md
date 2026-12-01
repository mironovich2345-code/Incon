# Переиспользованные модули

| Источник | Что взято | Как |
|---|---|---|
| Leadmen `lib/site.ts` | Схема SSRF-защиты: `lookup` всех адресов, `ipaddr.js` (unicast + 2000::/3), закрепление адреса через `lookup`, лимит размера, фильтр content-type, правила редиректов | Переписано в `src/site/safeFetch.ts` с внедряемыми зависимостями для тестов; добавлены запрет портов/логинов/суффиксов `.local` и т.п. |
| Leadmen `lib/site.ts` | robots.txt (`robots-parser`), разбор текста cheerio | `src/site/analyzer.ts` |
| Leadmen `lib/providers.ts`, `lib/db.ts` | Идея резервирования бюджета до платного вызова и учёта факта; разделение фактов и гипотез | `src/costs.ts`, `knowledge` |
| Leadmen тесты | Подход: PGlite в тестах, подмена провайдеров | `tests/helpers.ts` |
| Content Factory | В доступной копии только README — переиспользовать нечего | — |
| Growth Club | Репозиторий недоступен сессии (нет в списке доступных). Интеграция Trendsee не изучена | См. `docs/trendsee.md` |

Существующие проекты не изменялись (клонирование — только чтение).

## RS-02: Growth Club (`stroyka/growth-club`, только чтение)
| Файл | Что переиспользовано |
|---|---|
| `lib/trendsee/adapter.ts` | Контракт Public API 1.0.0: схемы `reel/blogger/wallet`, правила выбора цены из кошелька, клиент (Bearer, `Idempotency-Key`, `redirect: error`, таймаут 12 с, пагинация Spy до 250 записей), поведение mock-профилей `missing/rate_limit/no_balance/unavailable` — переписано в `src/trendsee/adapter.ts` |
| `lib/trendsee/tenant.ts` | Идеи: сверка цены с кошельком до платной операции, ключ идемпотентности на операцию и тот же ключ при повторе, `retry_after` на 429, запрет платных операций без `ALLOW_PAID`, serial платных операций — реализовано заново поверх таблиц `trendsee_ops`, `trend_cache`, `provider_state` |
| `docs/gc051-trendsee.md` | Таблица операций и цен, правила подключения live только после согласования |
| `tests/trendsee.spec.ts` | Не переносился (Playwright UI); сценарии ошибок продублированы unit-тестами |

Growth Club не изменялся, ключи и значения переменных не копировались.
