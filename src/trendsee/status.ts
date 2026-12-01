import { TECH_NOTE } from './statusNotes.js';

const KIND: Record<string, string> = {
  auth: 'авторизация (401/403): ключ неверный, отозван или не имеет прав',
  network: 'сеть: адрес не разрешается, TLS, соединение или таймаут',
  balance: 'баланс (402): кредиты закончились',
  rate_limit: 'лимит запросов (429)',
  bad_request: 'запрос отклонён (400/422 и др.): неверные параметры или адрес',
  not_found: 'не найдено (404): неверный путь или адрес',
  provider_error: 'ошибка поставщика (5xx)',
  format: 'формат ответа не совпал со схемой адаптера',
  redirect: 'перенаправление: базовый адрес указывает не туда',
};

/** Человекочитаемый отчёт /trendsee_status. Ключа, заголовков и значений из ответов поставщика здесь нет. */
export function formatStatus(st: any): string {
  const L: string[] = ['🔌 Trendsee: диагностика (платных запросов не выполняется)'];
  L.push(`Режим: ${st.mode}${st.available.ok ? '' : ` — недоступно: ${st.available.reason}`}`);
  L.push(`Адрес (хост): ${st.baseHost ?? 'не задан'} · ключ задан: ${st.keyPresent ? 'да' : 'нет'}`);
  L.push(`Платные операции разрешены: ${st.allowPaid ? 'да' : 'нет'} · хранение и кеш разрешены: ${st.allowCache ? 'да' : 'нет'}`);
  if (st.blocked) L.push(`⏸ Блокировка повторов: ${st.blocked.reason}, ещё ≈${st.blocked.retryAfterSec} с (сброс: /trendsee_status reset)`);
  const a = st.account;
  if (!a) L.push('GET /v1/account: не выполнялся (режим disabled).');
  else if (a.ok) {
    L.push(`✅ GET /v1/account: HTTP 200, формат совпал со схемой, ${a.ms} мс`);
    L.push(`Баланс: ${a.balance} кредитов ≈ ${(a.balance * st.creditRub).toFixed(2)} ₽ (1 кредит = ${st.creditRub.toFixed(2)} ₽)`);
    L.push(`Цены: ${a.prices.map((p: any) => `${p.operation}${p.max_results ? ` ≤${p.max_results}` : ''} = ${p.price_units}`).join('; ') || 'нет'}`);
    L.push(`Поиск на ${'12'} результатов обойдётся в ${a.evidenceQuote ?? 'цена не определена'} кредитов; подключение аккаунта — ${a.addQuote ?? '—'}`);
    if (a.balance < (a.evidenceQuote ?? 0)) L.push('⚠️ Баланса не хватает на один поиск.');
  } else {
    const d = a.diag;
    L.push(`❌ GET /v1/account: ${KIND[d.kind] ?? d.kind}`);
    L.push(`HTTP: ${d.status || 'ответа нет'}${d.network ? ` · сеть: ${d.network}` : ''}${d.contentType ? ` · тип: ${d.contentType}` : ''}${d.bodyKind ? ` · тело: ${d.bodyKind}` : ''} · ${a.ms} мс`);
    if (d.code) L.push(`Код ошибки поставщика: ${d.code}`);
    if (d.fields?.length) L.push('Поля запроса, отклонённые поставщиком:\n' + d.fields.map((f: any) => `• ${f.field}: ${f.type}${f.message ? ` (${f.message})` : ''}`).join('\n'));
    if (d.message) L.push(`Сообщение поставщика: ${d.message}`);
    if (d.issues?.length) L.push('Несовпадения со схемой:\n' + d.issues.map((x: string) => `• ${x}`).join('\n'));
    if (d.shape) L.push(`Форма ответа (только ключи и типы): ${JSON.stringify(d.shape).slice(0, 500)}`);
    L.push(`Что проверить: ${TECH_NOTE[d.kind] ?? 'логи сервиса, scope trendsee.account'}`);
  }
  L.push(`Расход кредитов: сегодня ${st.spent.day} из ${st.caps.daily} (≈${(st.spent.day * st.creditRub).toFixed(2)} ₽), месяц ${st.spent.month} из ${st.caps.monthly} (≈${(st.spent.month * st.creditRub).toFixed(2)} ₽)`);
  L.push(`Неподтверждённых операций: ${st.unconfirmed.n} (≈${st.unconfirmed.c} кредитов в резерве бюджета)`);
  if (st.cache?.length) L.push('Результаты поиска (кеш):\n' + st.cache.map((c: any) => { const m = c.meta ?? {}; return `• «${c.q}» ${m.days ?? '?'} дн.: вернулось ${m.returned ?? '—'} (кандидатов ${m.candidate_count ?? '—'}, result_count ${m.result_count ?? '—'}), сохранено ${m.stored ?? '—'}, уровень ${m.evidence_level ?? '—'}, статус ${m.status ?? '—'}${c.empty ? ', ПУСТО' : ''}${m.mismatch ? ', ⚠ счётчик ≠ числу элементов' : ''}, попыток сегодня ${c.attempts}, до ${c.exp}`; }).join('\n'));
  if (st.ai?.length) L.push('AI-поиски: ' + st.ai.map((a: any) => `${a.status} ×${a.n}${a.res ? ` (результатов ${a.res})` : ''}`).join(', '));
  if (st.errors?.length) L.push('Последние ошибки:\n' + st.errors.map((e: any) => `• ${e.at} [${e.error_kind}]${e.code ? ` ${e.code}` : ''}${e.http_status ? ` HTTP ${e.http_status}` : ''}${e.fields?.length ? ' поля: ' + e.fields.map((f: any) => f.field).join(', ') : ''}`).join('\n'));
  L.push(`Публикаций в общей базе: ${st.posts}. Отчёт по подборкам: /trendsee_status report`);
  if (st.recent.length) L.push('Последние операции (UTC):\n' + st.recent.map((r: any) => `#${r.id} ${r.at} ${r.op} ${r.status}${r.http_status ? ` HTTP ${r.http_status}` : ''}${r.error_kind ? ` [${r.error_kind}]` : ''}${r.credits ? ` ${r.credits}кр` : ''}`).join('\n'));
  return L.join('\n').slice(0, 3900);
}

/** Диагностические отчёты по последним подборкам: без идентификаторов пользователей и секретов. */
export async function formatReports(db: { query: <T = any>(sql: string, p?: unknown[]) => Promise<T[]> }, limit = 4): Promise<string> {
  const rows = await db.query<{ kind: string; at: string; report: any }>("SELECT kind, to_char(created_at AT TIME ZONE 'UTC', 'MM-DD HH24:MI') AS at, report FROM digest_reports ORDER BY id DESC LIMIT " + Math.floor(limit));
  const ai = await db.query<{ status: string; n: number; res: number | null }>("SELECT status, count(*)::int AS n, sum(result_count)::int AS res FROM ai_searches GROUP BY status");
  const L = ['📋 Отчёты по подборкам (последние, UTC)'];
  if (!rows.length) L.push('Подборок ещё не было.');
  for (const r of rows) {
    const x = r.report;
    L.push(`— ${r.at} ${r.kind}, период ${x.days} дн.: вернулось ${x.returned}, уникальных ${x.unique}, не по теме ${x.excluded.irrelevant}, уже показывались ${x.excluded.seen}, дубликатов ${x.excluded.duplicate}, подходящих ${x.relevant}, показано ${x.selected}`);
    for (const q of x.queries) L.push(`   «${q.query}»: ${q.unavailable ? `недоступно (${q.unavailable})` : `${q.fromCache ? 'кеш' : 'запрос'}, статус ${q.status ?? '—'}, кандидатов ${q.candidates ?? '—'}, результатов ${q.resultCount ?? '—'}, получено ${q.returned}, сохранено ${q.stored}, уровень доказательств ${q.evidenceLevel ?? '—'}, кредитов ${q.credits}${q.mismatch ? ' ⚠ result_count ≠ числу элементов' : ''}`}`);
    if (x.shortage) L.push(`   причина нехватки: ${x.shortage}`);
  }
  L.push(ai.length ? `AI-поиски: ${ai.map(a => `${a.status} ×${a.n}${a.res ? ` (результатов ${a.res})` : ''}`).join(', ')}` : 'AI-поисков не было.');
  return L.join('\n').slice(0, 3900);
}
