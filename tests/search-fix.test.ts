import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MockTrendsee } from '../src/trendsee/adapter.js';
import { DEMO_BUILD, seedClient } from '../src/demo/seed.js';
import { makeEnv } from './helpers.js';

const T0 = Date.UTC(2026, 11, 1, 5, 0);
const big = { dailyCreditsCap: 100_000, monthlyCreditsCap: 100_000 };

test('период поиска входит в ключ кеша: 30 и 90 дней — разные платные запросы', async () => {
  const env = await makeEnv({ now: () => T0, trendsee: big });
  const u = await seedClient(env.db, DEMO_BUILD);
  await env.services.trends.search(u.id, 'каркасные дома', { days: 30 });
  await env.services.trends.search(u.id, 'каркасные дома', { days: 90 });
  await env.services.trends.search(u.id, 'каркасные дома', { days: 30 });
  assert.equal((env.adapter as any).calls.evidence, 2);
});

test('пустая выдача поставщика не считается ошибкой, но и не блокирует обновление на сутки', async () => {
  let now = T0;
  const adapter = new MockTrendsee({ now: () => now, balance: 100_000, poolSize: () => 0 });
  const env = await makeEnv({ now: () => now, adapter, trendsee: big });
  const u = await seedClient(env.db, DEMO_BUILD);
  const a = await env.services.trends.search(u.id, 'редкая тема', {});
  assert.equal(a.kind, 'ok'); assert.equal((a as any).posts.length, 0);
  await env.services.trends.search(u.id, 'редкая тема', {});
  assert.equal(adapter.calls.evidence, 1, 'внутри короткого срока повтор не списывает кредиты');
  await env.db.query("UPDATE trend_cache SET fetched_at = now() - interval '7 hours', expires_at = now() - interval '1 hour' WHERE cache_key LIKE 'trend:%'");
  await env.services.trends.search(u.id, 'редкая тема', {});
  assert.equal(adapter.calls.evidence, 2, 'после срока пустой выдачи допускается контролируемое обновление');
});

test('неуспешный статус поставщика не принимается за успешную пустую выдачу', async () => {
  const adapter = new MockTrendsee({ now: () => T0, balance: 100_000 });
  const orig = adapter.evidence.bind(adapter);
  adapter.evidence = async (q, k) => ({ ...(await orig(q, k)), status: 'failed', items: [] });
  const env = await makeEnv({ now: () => T0, adapter, trendsee: big });
  const u = await seedClient(env.db, DEMO_BUILD);
  const out = await env.services.trends.search(u.id, 'кровля', {});
  assert.equal(out.kind, 'unavailable');
});

test('AI-поиск выключен по умолчанию и не вызывает платный метод', async () => {
  const env = await makeEnv({ now: () => T0, trendsee: big });
  assert.equal(env.services.trends.aiEnabled(), false);
  assert.equal((env.adapter as any).calls.aiCreate, 0);
});

test('/trendsee_status доступна только администратору пилота', async () => {
  const env = await makeEnv({ now: () => T0, trendsee: big });
  const r = await env.send(9_700_000_001, { text: '/trendsee_status' });
  assert.ok(!/кредит/i.test(r.map(x => x.text).join('\n')));
});
