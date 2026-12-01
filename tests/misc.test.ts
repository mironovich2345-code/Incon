import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadConfig } from '../src/config.js';
import { openDb } from '../src/db.js';
import { createHealthServer } from '../src/health.js';
import { redact, registerSecrets } from '../src/log.js';
import { migrate } from '../src/migrations.js';
import { OpenAiProvider, ProviderError } from '../src/providers/openai.js';
import { TREND_TTL_HOURS, trendCacheKey } from '../src/trends/cacheKey.js';

test('redact скрывает токены Telegram, ключи, Bearer и строки подключения', () => {
  registerSecrets(['my-custom-secret-value']);
  const out = redact('t=123456789:AAH-abcdefghijklmnopqrstuvwxyz012345 k=sk-abcdefghijklmnop1234 Bearer abcdefgh12345 postgresql://u:p@h:5432/db my-custom-secret-value');
  assert.doesNotMatch(out, /AAH-|sk-abc|abcdefgh12345|u:p@|custom-secret/);
  registerSecrets([]);
});

test('конфигурация: ошибки не раскрывают значения; openai требует ключ', () => {
  assert.throws(() => loadConfig({ DATABASE_URL: 'x', PORT: 'abc', TELEGRAM_BOT_TOKEN: '999:SECRET' }), (e: Error) => /PORT/.test(e.message) && !/SECRET/.test(e.message));
  assert.throws(() => loadConfig({ DATABASE_URL: 'x', LLM_PROVIDER: 'openai' }), /OPENAI_API_KEY/);
  assert.equal(loadConfig({ DATABASE_URL: 'x', OPENAI_API_KEY: '' }).LLM_PROVIDER, 'offline');
});

test('конфигурация закрытого пилота: Trendsee выключен, OpenAI включён, ключи не попадают в сообщения об ошибках', () => {
  const c = loadConfig({ DATABASE_URL: 'x', NODE_ENV: 'production', PILOT_MODE: 'true', PILOT_ADMIN_IDS: '1,2', LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-secret-123456', TRENDSEE_MODE: 'disabled', PILOT_SCRIPTS_PER_MONTH: '40' });
  assert.deepEqual([c.PILOT_MODE, c.TRENDSEE_MODE, c.LLM_PROVIDER, c.PILOT_SCRIPTS_PER_MONTH, c.ALLOW_SYNTHETIC, c.TRENDSEE_ALLOW_PAID], ['true', 'disabled', 'openai', 40, 'false', 'false']);
  assert.throws(() => loadConfig({ DATABASE_URL: 'x', LLM_PROVIDER: 'openai' }), /OPENAI_API_KEY/);
  assert.throws(() => loadConfig({ DATABASE_URL: 'x', PILOT_MODE: 'maybe', OPENAI_API_KEY: 'sk-secret-123456' }), (e: Error) => /PILOT_MODE/.test(e.message) && !/sk-secret/.test(e.message));
});

test('миграции идемпотентны, лимиты тарифов заполнены', async () => {
  const db = await openDb('pglite:memory');
  await migrate(db); await migrate(db);
  const rows = await db.query<any>("SELECT key FROM plan_limits WHERE plan='trial'");
  assert.ok(rows.some(r => r.key === 'scripts_per_month'));
  assert.equal((await db.query('SELECT 1 FROM schema_migrations')).length, 6);
});

test('healthcheck: 200 при живой базе, 503 при недоступной', async () => {
  const db = await openDb('pglite:memory');
  const server = createHealthServer(db).listen(0);
  await new Promise(r => server.once('listening', r));
  const port = (server.address() as any).port;
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  assert.equal((await fetch(`http://127.0.0.1:${port}/nope`)).status, 404);
  await db.close();
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 503);
  server.close();
});

test('OpenAI-провайдер: стоимость считается по usage; ключ уходит только в заголовок; ошибки без утечек (мок fetch)', async () => {
  let seen: { url: string; init: RequestInit } | undefined;
  const ok = new OpenAiProvider({ apiKey: 'sk-test-key-123456789', model: 'm', priceInPerMTokUsd: 0.4, priceOutPerMTokUsd: 1.6, fetchImpl: (async (url: string, init: RequestInit) => {
    seen = { url, init };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [{ category: 'services', text: 'Окна', claim: 'assumption' }] }) } }], usage: { prompt_tokens: 1000, completion_tokens: 500 } }));
  }) as any });
  const r = await ok.analyzeSite({ company: 'X', niche: 'prod', subniche: 'windows', pages: [] });
  assert.equal(r.costMicro, 1000 * 0.4 + 500 * 1.6);
  assert.equal(seen!.url, 'https://api.openai.com/v1/chat/completions');
  assert.doesNotMatch(String(seen!.init.body), /sk-test/);
  const bad = new OpenAiProvider({ apiKey: 'k', model: 'm', priceInPerMTokUsd: 1, priceOutPerMTokUsd: 1, fetchImpl: (async () => new Response(JSON.stringify({ choices: [{ message: { content: 'не json' } }], usage: { prompt_tokens: 10, completion_tokens: 10 } }))) as any });
  await assert.rejects(bad.analyzeSite({ company: 'X', niche: 'a', subniche: 'b', pages: [] }), (e: ProviderError) => e.costMicro === 20);
});

test('ключ кеша трендов не зависит от пользователя и нормализуется', () => {
  assert.equal(trendCacheKey({ niche: 'Строительство', subniche: 'Каркасные дома и бани', period: '7d' }), 'строительство:каркасные-дома-и-бани:7d:top');
  assert.equal(trendCacheKey({ niche: 'prod', subniche: 'Ёлки', period: '30d', kind: 'keyword', keyword: ' Лестница ' }), 'prod:елки:30d:keyword:лестница');
  assert.ok(TREND_TTL_HOURS['7d'] < TREND_TTL_HOURS['30d']);
});
