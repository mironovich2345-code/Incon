import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TrendseeError, createLiveClient, type Added, type Blogger, type EvidenceQuery, type Reel, type Search, type TrendseeAdapter, type Wallet } from '../src/trendsee/adapter.js';
import { formatStatus } from '../src/trendsee/status.js';
import type { PilotConfig } from '../src/pilot.js';
import { DEMO_BUILD, seedClient } from '../src/demo/seed.js';
import { getProfile } from '../src/store.js';
import { makeEnv } from './helpers.js';

const KEY = 'sk-live-key-0123456789abcdef';
const BASE = 'https://api.example.test/public';
const client = (fx: (url: string, init: RequestInit) => Promise<Response> | Response) => createLiveClient(BASE, KEY, (async (u: string, i: RequestInit) => fx(u, i)) as any);
const failure = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e as TrendseeError; } throw new Error('ожидалась ошибка'); };
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
const netErr = (name: string, code?: string, message = 'fetch failed') => Object.assign(new TypeError(message), { name, cause: code ? { code, message: code } : undefined });

test('классификация ответов: авторизация, запрос, баланс, лимит, 404, 5xx; ключ и значения в диагностику не попадают', async () => {
  const cases: [number, string, 'no' | 'maybe'][] = [[401, 'auth', 'no'], [403, 'auth', 'no'], [400, 'bad_request', 'no'], [422, 'bad_request', 'no'], [402, 'balance', 'no'], [404, 'not_found', 'no'], [429, 'rate_limit', 'no'], [500, 'provider_error', 'maybe'], [502, 'provider_error', 'maybe'], [503, 'provider_error', 'maybe']];
  for (const [status, kind, charged] of cases) {
    const e = await failure(client(() => json({ message: `Invalid token Bearer ${KEY} for ${KEY}`, secret_field: 'значение-не-для-логов' }, status, status === 429 ? { 'Retry-After': '45' } : {})).wallet());
    assert.deepEqual([e.status, e.diag.kind, e.charged], [status, kind, charged], String(status));
    const dump = JSON.stringify(e.diag);
    assert.ok(!dump.includes(KEY) && !dump.includes('значение-не-для-логов'), 'ни ключа, ни значений поля в диагностике');
    assert.deepEqual(Object.keys((e.diag.shape as object) ?? {}).sort(), ['message', 'secret_field'], 'в форме только имена полей');
    if (status === 429) assert.equal(e.retryAfter, 45);
  }
});

test('классификация сети: DNS, TLS, отказ соединения, таймаут, обрыв, перенаправление; до отправки запроса списание невозможно', async () => {
  const table: [Error, string, 'no' | 'maybe'][] = [
    [netErr('TypeError', 'ENOTFOUND'), 'dns', 'no'], [netErr('TypeError', 'EAI_AGAIN'), 'dns', 'no'], [netErr('TypeError', 'ECONNREFUSED'), 'connect', 'no'],
    [netErr('TypeError', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE'), 'tls', 'no'], [netErr('TypeError', 'DEPTH_ZERO_SELF_SIGNED_CERT'), 'tls', 'no'],
    [netErr('TimeoutError', undefined, 'The operation was aborted due to timeout'), 'timeout', 'maybe'], [netErr('TypeError', 'ECONNRESET'), 'reset', 'maybe'],
    [netErr('TypeError', undefined, 'unexpected redirect, redirect mode is set to error'), 'redirect', 'no'],
  ];
  for (const [err, network, charged] of table) {
    const e = await failure(client(() => { throw err; }).wallet());
    assert.equal(e.diag.network, network); assert.equal(e.charged, charged, network); assert.equal(e.diag.status, 0);
    assert.equal(e.diag.kind, network === 'redirect' ? 'redirect' : 'network');
  }
});

test('несовместимость формата: HTML вместо JSON и несовпадение со схемой Zod — различаются, показаны пути и форма без значений', async () => {
  const html = await failure(client(() => new Response('<!doctype html><html><body>Login</body></html>', { status: 200, headers: { 'content-type': 'text/html' } })).wallet());
  assert.deepEqual([html.diag.kind, html.diag.bodyKind, html.diag.contentType, html.charged], ['format', 'html', 'text/html', 'no']);
  const bad = await failure(client(() => json({ balance: 'много', operation_prices: [{ op: 'x', price: 'y' }], secretvalue: 'ЗНАЧЕНИЕ' })).wallet());
  assert.equal(bad.diag.kind, 'format');
  assert.ok(bad.diag.issues!.some(i => /available_balance/.test(i)), bad.diag.issues!.join('|'));
  assert.ok(bad.diag.issues!.some(i => /operation_prices\.0\.operation/.test(i)));
  assert.ok(!JSON.stringify(bad.diag).includes('ЗНАЧЕНИЕ') && !JSON.stringify(bad.diag).includes('много'));
  assert.deepEqual((bad.diag.shape as any).operation_prices, [{ op: 'string', price: 'string' }]);
  // на платный POST 200 с неразобранным ответом — провайдер мог списать
  const post = await failure(client(() => json({ result: [] })).evidence({ query: 'q', max_results: 12, freshness_days: 30, min_views: 1 }, 'idem'));
  assert.deepEqual([post.diag.kind, post.charged], ['format', 'maybe']);
  // корректный ответ проходит
  const ok = await client(() => json({ available_balance: 10, operation_prices: [{ operation: 'evidence_research', price_units: 15, max_results: 12 }] })).wallet();
  assert.equal(ok.available_balance, 10);
});

class Scripted implements TrendseeAdapter {
  readonly mode = 'live' as const;
  calls = { wallet: 0, evidence: 0, addBlogger: 0 };
  wallet_: () => Promise<Wallet> = async () => ({ available_balance: 125, operation_prices: [{ operation: 'evidence_research', price_units: 15, max_results: 12 }, { operation: 'spy_blogger_add', price_units: 50 }] });
  evidence_: () => Promise<Search> = async () => ({ status: 'succeeded', price_units: 15, items: [] });
  async wallet() { this.calls.wallet++; return this.wallet_(); }
  async evidence(_q: EvidenceQuery, _k: string) { this.calls.evidence++; return this.evidence_(); }
  async addBlogger(): Promise<Added> { this.calls.addBlogger++; throw new Error('не используется'); }
  async aiSearchCreate(): Promise<any> { throw new Error('n/a'); }
  async aiSearchGet(): Promise<any> { throw new Error('n/a'); }
  async aiSearchResults(): Promise<any> { throw new Error('n/a'); }
  async bloggers(): Promise<Blogger[]> { return []; }
  async posts(): Promise<Reel[]> { return []; }
}
const live = { mode: 'live' as const, allowPaid: true, allowCache: true, baseHost: 'api.example.test', keyPresent: true };
const ADMIN = 1_000_001;
const pilot: PilotConfig = { enabled: false, adminIds: new Set([ADMIN]), paused: false };
const ops = (env: Awaited<ReturnType<typeof makeEnv>>) => env.db.query<any>('SELECT op, status, credits::int c, credits_quoted::int q, http_status, error_kind, diag FROM trendsee_ops WHERE kind = \'api\' ORDER BY id');
const D0 = Date.UTC(2026, 11, 1, 5, 0);

test('сбой GET /v1/account больше не роняет запрос: причина классифицируется, платный поиск не выполняется, повторы блокируются', async () => {
  const adapter = new Scripted();
  adapter.wallet_ = async () => { throw new TrendseeError(401, undefined, { kind: 'auth', status: 401, contentType: 'application/json', bodyKind: 'json', path: '/v1/account', shape: { message: 'string' } }, 'no'); };
  const env = await makeEnv({ now: () => D0, adapter, trendsee: live });
  const u = await seedClient(env.db, DEMO_BUILD);
  const prof = await getProfile(env.db, u.id);
  const out = await env.services.digest.build(u.id, prof);
  assert.equal(out.kind, 'unavailable'); assert.equal((out as any).reason, 'auth');
  assert.equal(adapter.calls.evidence, 0, 'платный поиск не выполнялся');
  const rows = await ops(env);
  assert.deepEqual([rows[0].op, rows[0].status, rows[0].c, rows[0].http_status, rows[0].error_kind], ['account', 'failed', 0, 401, 'auth']);
  assert.equal(rows[0].diag.path, '/v1/account');
  const before = adapter.calls.wallet;
  await env.services.digest.build(u.id, prof);
  assert.equal(adapter.calls.wallet, before, 'блокировка после ошибки авторизации: повторов нет');
  assert.ok((await env.db.query<any>("SELECT 1 FROM error_log WHERE scope = 'trendsee.account'")).length >= 1);
  const msg = (await env.send(8001, { text: '/start' })).length; void msg;
});

test('поиск: формат ответа (200, не по схеме) → неподтверждённый расход и причина «format»; DNS → без списания; повторы не умножают резерв', async () => {
  const adapter = new Scripted();
  adapter.evidence_ = async () => { throw new TrendseeError(502, undefined, { kind: 'format', status: 200, bodyKind: 'json', contentType: 'application/json', issues: ['items: invalid_type ожидалось array, получено object'], shape: { items: { x: 'number' } }, path: '/v1/evidence-research' }, 'maybe'); };
  const env = await makeEnv({ now: () => D0, adapter, trendsee: live });
  const u = await seedClient(env.db, DEMO_BUILD); const prof = await getProfile(env.db, u.id);
  const r = await env.services.digest.build(u.id, prof);
  assert.equal((r as any).reason, 'format');
  let rows = (await ops(env)).filter(x => x.op === 'evidence_research');
  assert.deepEqual([rows[0].status, rows[0].c, rows[0].error_kind], ['unconfirmed', 15, 'format']);
  assert.deepEqual(rows[0].diag.issues, ['items: invalid_type ожидалось array, получено object']);
  // три повтора после снятия блокировки: резерв по одному ключу остаётся один
  for (let i = 0; i < 3; i++) { await env.services.trends.clearBlock(); await env.services.digest.build(u.id, prof); }
  rows = (await ops(env)).filter(x => x.op === 'evidence_research' && x.status === 'unconfirmed');
  assert.equal(rows.length, 1, 'четыре попытки по одному ключу дают одну неподтверждённую запись, а не четыре');
  assert.equal(adapter.calls.evidence, 4, 'после первой же ошибки блокировка останавливает остальные запросы профиля');
  assert.equal((await env.services.trends.status()).spent.day, 15, 'в бюджете учтён один возможный платёж');
  // DNS: запрос не отправлялся, списание невозможно
  const dnsAdapter = new Scripted();
  dnsAdapter.evidence_ = async () => { throw new TrendseeError(503, undefined, { kind: 'network', status: 0, network: 'dns' }, 'no'); };
  const env2 = await makeEnv({ now: () => D0, adapter: dnsAdapter, trendsee: live });
  const u2 = await seedClient(env2.db, DEMO_BUILD);
  const r2 = await env2.services.digest.build(u2.id, await getProfile(env2.db, u2.id));
  assert.equal((r2 as any).reason, 'network');
  const row2 = (await ops(env2)).find(x => x.op === 'evidence_research')!;
  assert.deepEqual([row2.status, row2.c, row2.error_kind], ['failed', 0, 'network']);
});

test('/trendsee_status: только для администратора, без списаний, с классификацией; ключ не показывается; reset снимает блокировку', async () => {
  const adapter = new Scripted();
  const env = await makeEnv({ now: () => D0, adapter, trendsee: live, pilot });
  // администратор: успешная диагностика
  const ok = env.all(await env.send(ADMIN, { text: '/trendsee_status' }));
  assert.match(ok, /GET \/v1\/account: HTTP 200/); assert.match(ok, /Баланс: 125/); assert.match(ok, /api\.example\.test/); assert.match(ok, /ключ задан: да/);
  assert.match(ok, /Поиск на 12 результатов обойдётся в 15/);
  assert.equal(adapter.calls.evidence, 0); assert.equal(adapter.calls.addBlogger, 0);
  assert.ok(!ok.includes('sk-'), 'значение ключа не показывается');
  // обычный пользователь не получает диагностику
  const other = env.all(await env.send(5555, { text: '/trendsee_status' }));
  assert.doesNotMatch(other, /Trendsee|баланс|api\.example/i);
  // авторизация
  adapter.wallet_ = async () => { throw new TrendseeError(403, undefined, { kind: 'auth', status: 403, contentType: 'application/json', bodyKind: 'json', message: 'forbidden: missing scope', shape: { message: 'string' } }, 'no'); };
  const bad = env.all(await env.send(ADMIN, { text: '/trendsee_status' }));
  assert.match(bad, /авторизация \(401\/403\)/); assert.match(bad, /HTTP: 403/); assert.match(bad, /missing scope/); assert.match(bad, /TRENDSEE_API_KEY/);
  assert.equal(adapter.calls.evidence, 0);
  // формат
  adapter.wallet_ = async () => { throw new TrendseeError(502, undefined, { kind: 'format', status: 200, bodyKind: 'json', contentType: 'application/json', issues: ['available_balance: invalid_type ожидалось number, получено undefined'], shape: { balance: 'number' } }, 'no'); };
  const fmt = env.all(await env.send(ADMIN, { text: '/trendsee_status' }));
  assert.match(fmt, /формат ответа не совпал/); assert.match(fmt, /available_balance/); assert.match(fmt, /Форма ответа/);
  // сеть
  adapter.wallet_ = async () => { throw new TrendseeError(503, undefined, { kind: 'network', status: 0, network: 'dns' }, 'no'); };
  assert.match(env.all(await env.send(ADMIN, { text: '/trendsee_status' })), /сеть: dns/);
  // журнал операций виден, платных списаний нет
  const out = env.all(await env.send(ADMIN, { text: '/trendsee_status' }));
  assert.match(out, /account failed HTTP 403 \[auth\]/); assert.match(out, /Неподтверждённых операций: 0/);
  // блокировка и сброс
  await env.db.query("INSERT INTO provider_state (key, value, until) VALUES ('blocked', '{\"reason\":\"auth\"}'::jsonb, now() + interval '10 minutes')");
  assert.match(env.all(await env.send(ADMIN, { text: '/trendsee_status' })), /Блокировка повторов: auth/);
  assert.doesNotMatch(env.all(await env.send(ADMIN, { text: '/trendsee_status reset' })), /Блокировка повторов/);
  assert.equal((await env.db.query("SELECT 1 FROM provider_state WHERE key = 'blocked'")).length, 0);
});

test('сообщение пользователю различает причины и не раскрывает технические детали', async () => {
  const { UNAVAILABLE_TEXT } = await import('../src/trendsee/digest.js');
  for (const k of ['auth', 'network', 'bad_request', 'format', 'balance', 'rate_limit', 'provider_error'] as const) { assert.ok(UNAVAILABLE_TEXT[k].length > 10); assert.doesNotMatch(UNAVAILABLE_TEXT[k], /sk-|Bearer|api\.|HTTP \d/); }
  assert.equal(new Set(['auth', 'network', 'bad_request', 'format', 'provider_error'].map(k => (UNAVAILABLE_TEXT as any)[k])).size, 5);
  const text = formatStatus({ mode: 'live', available: { ok: true }, baseHost: 'h', keyPresent: true, allowPaid: true, allowCache: true, blocked: null, caps: { daily: 1, monthly: 1 }, spent: { day: 0, month: 0 }, unconfirmed: { n: 0, c: 0 }, recent: [], account: null });
  assert.match(text, /не выполнялся/);
});
