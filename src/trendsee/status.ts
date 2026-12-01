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
    L.push(`Баланс: ${a.balance} кредитов`);
    L.push(`Цены: ${a.prices.map((p: any) => `${p.operation}${p.max_results ? ` ≤${p.max_results}` : ''} = ${p.price_units}`).join('; ') || 'нет'}`);
    L.push(`Поиск на ${'12'} результатов обойдётся в ${a.evidenceQuote ?? 'цена не определена'} кредитов; подключение аккаунта — ${a.addQuote ?? '—'}`);
    if (a.balance < (a.evidenceQuote ?? 0)) L.push('⚠️ Баланса не хватает на один поиск.');
  } else {
    const d = a.diag;
    L.push(`❌ GET /v1/account: ${KIND[d.kind] ?? d.kind}`);
    L.push(`HTTP: ${d.status || 'ответа нет'}${d.network ? ` · сеть: ${d.network}` : ''}${d.contentType ? ` · тип: ${d.contentType}` : ''}${d.bodyKind ? ` · тело: ${d.bodyKind}` : ''} · ${a.ms} мс`);
    if (d.message) L.push(`Сообщение поставщика: ${d.message}`);
    if (d.issues?.length) L.push('Несовпадения со схемой:\n' + d.issues.map((x: string) => `• ${x}`).join('\n'));
    if (d.shape) L.push(`Форма ответа (только ключи и типы): ${JSON.stringify(d.shape).slice(0, 500)}`);
    L.push(`Что проверить: ${TECH_NOTE[d.kind] ?? 'логи сервиса, scope trendsee.account'}`);
  }
  L.push(`Расход кредитов: сегодня ${st.spent.day} из ${st.caps.daily}, месяц ${st.spent.month} из ${st.caps.monthly}`);
  L.push(`Неподтверждённых операций: ${st.unconfirmed.n} (≈${st.unconfirmed.c} кредитов в резерве бюджета)`);
  if (st.recent.length) L.push('Последние операции (UTC):\n' + st.recent.map((r: any) => `#${r.id} ${r.at} ${r.op} ${r.status}${r.http_status ? ` HTTP ${r.http_status}` : ''}${r.error_kind ? ` [${r.error_kind}]` : ''}${r.credits ? ` ${r.credits}кр` : ''}`).join('\n'));
  return L.join('\n').slice(0, 3900);
}
