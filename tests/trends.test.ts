import assert from 'node:assert/strict';
import { test } from 'node:test';
import { priceFromWallet, MockTrendsee, createLiveClient, TrendseeError } from '../src/trendsee/adapter.js';
import { buildServices } from '../src/app.js';
import { occupancy, model, defaultParams } from '../src/economics.js';
import { parseInstagram } from '../src/trendsee/competitors.js';
import { cardText } from '../src/trendsee/cards.js';
import { makeEnv, type Env } from './helpers.js';
import type { Reply } from '../src/bot/engine.js';

const D0 = Date.UTC(2026, 11, 1, 5, 0); // 08:00 МСК
const cards = (r: Reply[]) => r.filter(x => x.buttons?.flat().some(b => b.data.startsWith('reel|mk:')));
const mk = (r: Reply) => r.buttons!.flat().find(b => b.data.startsWith('reel|mk:'))!.data;

/** Онбординг без сайта до подтверждения профиля. Возвращает ответы на «Всё верно». */
export async function confirmed(env: Env, tg: number, sub = 'frame', niche = 'build') {
  await env.send(tg, { text: '/start' });
  await env.send(tg, { cb: `niche|n:${niche}` });
  await env.send(tg, { cb: `subniche|s:${sub}` });
  await env.send(tg, { text: `Компания ${tg}` });
  await env.send(tg, { cb: 'site|skip' });
  await env.send(tg, { text: 'Строим каркасные дома и бани под ключ, фиксированная цена.' });
  await env.send(tg, { cb: 'region|skip' });
  await env.send(tg, { cb: 'goals|g:leads' });
  await env.send(tg, { cb: 'competitors|skip' });
  return env.send(tg, { cb: 'confirm|ok' });
}
const calls = (env: Env) => (env.adapter as MockTrendsee).calls;
const charges = (env: Env) => (env.adapter as MockTrendsee).charges;

test('онбординг → первая подборка: десять карточек с нужными полями и честными пометками', async () => {
  const env = await makeEnv({ now: () => D0 });
  const r = await confirmed(env, 1);
  const c = cards(r);
  assert.equal(c.length, 10);
  const first = c[0].text;
  for (const part of [/@example_\d/, /Тема:/, /📅/, /👁/, /Виральность/, /Почему подходит вам:/, /Гипотеза \(не проверена\)/, /Ссылка на оригинал недоступна/]) assert.match(first, part);
  assert.match(c[0].buttons![0][0].text, /Создать сценарий на основе ролика/);
  assert.match(env.all(r), /Тестовый режим: данные синтетические/);
  assert.match(env.all(r), /Реальную причину популярности мы не знаем/);
  assert.equal(calls(env).evidence, 2, 'два общих запроса, а не десять');
  assert.equal(charges(env), 30);
  assert.equal(r.at(-1)!.buttons!.length, 8, 'после подборки показано меню');
});

test('показатели не выдумываются: отсутствующие лайки/комментарии пропускаются, виральность требует подписчиков', async () => {
  const env = await makeEnv({ now: () => D0 });
  const r = await confirmed(env, 2);
  const texts = cards(r).map(x => x.text);
  assert.ok(texts.some(t => !t.includes('❤')), 'есть карточка без лайков');
  assert.ok(texts.some(t => !t.includes('💬')), 'есть карточка без комментариев');
  assert.ok(texts.every(t => /Виральность \(по данным Trendsee\): \d/.test(t)), 'показатель поставщика (viral_coef) показан как есть');
  const bare = cardText({ ...(await (await import('../src/store.js')).getProfile(env.db, 1)) } as any, { id: 1, url: null, account: null, caption: null, taken_at: null, views: null, likes: null, comments: null, subscribers: null, evidence_reason: null }, 1, 1, D0);
  assert.match(bare, /Показатели недоступны/);
  assert.doesNotMatch(bare, /👁|❤|💬/);
});

test('недостаточно результатов: показывается фактическое число без заполнителей', async () => {
  const env = await makeEnv({ now: () => D0, adapter: new MockTrendsee({ now: () => D0, poolSize: q => (q.includes('каркас') ? 3 : 2) }) });
  const r = await confirmed(env, 3);
  const n = cards(r).length;
  assert.ok(n > 0 && n < 10, String(n));
  assert.equal(n, 3 + 2 - 2, 'первые два ролика одинаковы в обоих запросах');
  assert.match(env.all(r), /меньше 10/);
  const none = await makeEnv({ now: () => D0, adapter: new MockTrendsee({ now: () => D0, poolSize: () => 0 }) });
  const r0 = await confirmed(none, 3);
  assert.equal(cards(r0).length, 0);
  assert.match(none.all(r0), /Новых подходящих роликов сейчас нет/);
});

test('дедупликация внутри подборки и между подборками (просмотренные не приходят как новые)', async () => {
  const env = await makeEnv({ now: () => D0 });
  const r = await confirmed(env, 4);
  const ids = cards(r).map(mk);
  assert.equal(new Set(ids).size, ids.length);
  const tops = await env.db.query<any>('SELECT post_id FROM digest_items WHERE user_id = (SELECT id FROM users WHERE tg_id = 4)');
  assert.equal(tops.length, 10);
  // Сегодняшний «Топ-10» из меню показывает ту же подборку и не добавляет новых.
  const again = cards(await env.send(4, { cb: 'menu|top' }));
  assert.deepEqual(again.map(mk), ids);
  assert.equal(calls(env).evidence, 2);
});

test('общий кеш: второй пользователь той же поднищи не вызывает платный API; персонализация сохраняется', async () => {
  const env = await makeEnv({ now: () => D0 });
  await confirmed(env, 5);
  const before = charges(env);
  const r = await confirmed(env, 6);
  assert.equal(charges(env), before);
  assert.equal(calls(env).evidence, 2);
  assert.equal(cards(r).length, 10);
  const hits = await env.db.query<any>("SELECT count(*)::int n FROM trendsee_ops WHERE kind = 'cache_hit'");
  assert.equal(hits[0].n, 2);
  // Другая поднища — новые общие запросы; та же поднища у третьего — снова без расходов.
  await confirmed(env, 7, 'furniture', 'prod');
  assert.equal(calls(env).evidence, 4);
  await confirmed(env, 8, 'furniture', 'prod');
  assert.equal(calls(env).evidence, 4);
});

test('параллельный первый запуск пяти клиентов: по одному платному запросу на нормализованный запрос', async () => {
  const env = await makeEnv({ now: () => D0 });
  for (const tg of [21, 22, 23, 24, 25]) {
    await env.send(tg, { text: '/start' }); await env.send(tg, { cb: 'niche|n:build' }); await env.send(tg, { cb: 'subniche|s:frame' });
    await env.send(tg, { text: 'К' + tg }); await env.send(tg, { cb: 'site|skip' }); await env.send(tg, { text: 'Описание компании для проверки.' });
    await env.send(tg, { cb: 'region|skip' }); await env.send(tg, { cb: 'goals|skip' }); await env.send(tg, { cb: 'competitors|skip' });
  }
  const out = await Promise.all([21, 22, 23, 24, 25].map(tg => env.send(tg, { cb: 'confirm|ok' })));
  assert.equal(calls(env).evidence, 2);
  assert.ok(out.every(r => cards(r).length === 10));
});

test('изоляция: чужой ролик нельзя передать в сценарист, персональные списки не пересекаются', async () => {
  const env = await makeEnv({ now: () => D0 });
  const ra = await confirmed(env, 30);
  const rb = await confirmed(env, 31, 'furniture', 'prod');
  const onlyA = ra.filter(x => x.buttons?.flat().some(b => b.data.startsWith('reel|mk:'))).map(mk);
  const onlyB = new Set(rb.filter(x => x.buttons?.flat().some(b => b.data.startsWith('reel|mk:'))).map(mk));
  const foreign = onlyA.find(id => !onlyB.has(id))!;
  assert.match(env.all(await env.send(31, { cb: foreign })), /недоступен/);
  assert.equal((await env.db.query('SELECT 1 FROM script_requests WHERE user_id = (SELECT id FROM users WHERE tg_id = 31)')).length, 0);
  const ok = await env.send(30, { cb: foreign });
  assert.match(env.all(ok), /Формула:/);
  const [req] = await env.db.query<any>('SELECT status, context FROM script_requests');
  assert.equal(req.status, 'generated');
  assert.equal(req.context.company, 'Компания 30');
  assert.ok(req.context.post.caption);
  // повторное нажатие не плодит записи
  await env.send(30, { cb: foreign });
  assert.equal((await env.db.query('SELECT 1 FROM script_requests')).length, 1);
  assert.equal((await env.db.query('SELECT 1 FROM scripts')).length, 1, 'повторное нажатие не создаёт второй сценарий');
  assert.equal((await env.db.query("SELECT 1 FROM usage_ledger WHERE action = 'script'")).length, 1, 'и не создаёт второго списания');
});

test('конкуренты: добавление по ссылке, лимит пять, удаление, сортировка, передача ролика', async () => {
  const env = await makeEnv({ now: () => D0 });
  await confirmed(env, 40);
  await env.send(40, { cb: 'menu|competitors' });
  await env.send(40, { cb: 'comp|add' });
  assert.match(env.all(await env.send(40, { text: 'https://example.com/x' })), /Пришлите ссылку на профиль Instagram/);
  assert.match(env.all(await env.send(40, { text: 'https://www.instagram.com/reel/abc/' })), /Пришлите ссылку/);
  const added = env.all(await env.send(40, { text: 'https://www.instagram.com/rival_one/' }));
  assert.match(added, /@rival_one \(1 из 5\)|rival_one/);
  for (const n of ['two', 'three', 'four', 'five']) { await env.send(40, { cb: 'comp|add' }); await env.send(40, { text: `@rival_${n}` }); }
  const list = await env.send(40, { cb: 'comp|home' }).then(() => env.send(40, { cb: 'menu|competitors' }));
  assert.match(env.all(list), /5 из 5/);
  assert.ok(!list[0].buttons!.flat().some(b => b.data === 'comp|add'), 'кнопки добавления нет при заполненном списке');
  const full = await env.db.query<any>("SELECT count(*)::int n FROM competitors WHERE user_id = (SELECT id FROM users WHERE tg_id = 40)");
  assert.equal(full[0].n, 5);
  // просмотр и сортировка
  const rowId = list[0].buttons![0][0].data.split(':')[1];
  const byViews = await env.send(40, { cb: `comp|v:${rowId}` });
  const viewsList = cards(byViews).map(c => Number(/👁 ([\d\s  ]+)/.exec(c.text)![1].replace(/\D/g, '')));
  assert.equal(viewsList.length, 5);
  assert.deepEqual(viewsList, [...viewsList].sort((a, b) => b - a));
  const byDate = await env.send(40, { cb: 'comp_view|sort:date' });
  const dates = cards(byDate).map(c => /📅 (\d+)\.(\d+)\.(\d+)/.exec(c.text)!.slice(1).reverse().join('-'));
  assert.deepEqual(dates, [...dates].sort().reverse());
  assert.doesNotMatch(cards(byDate)[0].text, /Почему подходит вам/);
  // передача в сценарист
  assert.match(env.all(await env.send(40, { cb: mk(cards(byDate)[0]) })), /Основано на: @/);
  // удаление только из личного списка
  await env.send(40, { cb: 'comp_view|back' });
  const afterDel = await env.send(40, { cb: `comp|d:${rowId}` });
  assert.match(env.all(afterDel), /удалён из вашего списка/);
  assert.equal((await env.db.query('SELECT 1 FROM provider_bloggers')).length, 1, 'ключ провайдера остаётся общим');
});

test('общий аккаунт подключается у провайдера один раз для разных компаний; списки изолированы', async () => {
  const env = await makeEnv({ now: () => D0 });
  await confirmed(env, 41); await confirmed(env, 42);
  for (const tg of [41, 42]) { await env.send(tg, { cb: 'menu|competitors' }); await env.send(tg, { cb: 'comp|add' }); await env.send(tg, { text: 'instagram.com/Shared_Rival' }); }
  assert.equal(calls(env).addBlogger, 1);
  assert.equal(charges(env), 30 + 50);
  await env.send(42, { cb: 'comp|home' }); await env.send(42, { cb: 'menu|competitors' });
  const rows = await env.db.query<any>('SELECT u.tg_id::int tg, c.username FROM competitors c JOIN users u ON u.id = c.user_id ORDER BY 1');
  assert.deepEqual(rows.map(r => [r.tg, r.username]), [[41, 'shared_rival'], [42, 'shared_rival']]);
  const [{ id }] = await env.db.query<any>("SELECT c.id::int FROM competitors c JOIN users u ON u.id=c.user_id WHERE u.tg_id=41");
  await env.send(42, { cb: `comp|d:${id}` }); // чужой id не удаляет запись первой компании
  assert.equal((await env.db.query('SELECT 1 FROM competitors')).length, 2);
  // просмотр постов вторым пользователем использует кеш публикаций
  await env.send(41, { cb: 'comp|home' });
});

test('ошибки провайдера при добавлении конкурента: не найден, нет баланса, лимит запросов', async () => {
  const env = await makeEnv({ now: () => D0 });
  await confirmed(env, 43);
  await env.send(43, { cb: 'menu|competitors' }); await env.send(43, { cb: 'comp|add' });
  assert.match(env.all(await env.send(43, { text: '@missing' })), /не найден/);
  assert.equal((await env.db.query('SELECT 1 FROM competitors')).length, 0);
  const noBalance = env.all(await env.send(43, { text: '@no_balance' }));
  assert.match(noBalance, /Баланс у поставщика/);
  assert.equal((await env.db.query('SELECT 1 FROM competitors')).length, 1, 'аккаунт сохранён как ожидающий');
  const before = calls(env).addBlogger;
  await env.send(43, { cb: 'comp|add' }); assert.match(env.all(await env.send(43, { text: '@someone' })), /Баланс у поставщика/);
  assert.equal(calls(env).addBlogger, before, 'после 402 платные вызовы приостановлены');
});

test('парсинг ссылок Instagram', () => {
  assert.equal(parseInstagram('https://www.instagram.com/Some.Name/?hl=ru'), 'some.name');
  assert.equal(parseInstagram('@abc_1'), 'abc_1');
  for (const bad of ['https://instagram.com/p/xyz/', 'https://evil.com/instagram.com/x', 'https://instagram.com/a/b', 'https://u:p@instagram.com/x', 'просто текст', 'http://instagram.com:81/x']) assert.equal(parseInstagram(bad), null, bad);
});

test('ежедневная рассылка в 09:00 по Москве: один раз, без повторов после перезапуска, без просмотренных', async () => {
  let t = D0; // 08:00 МСК, 1 декабря
  const env = await makeEnv({ now: () => t });
  await confirmed(env, 50);
  const sent: { chat: number; replies: Reply[] }[] = [];
  const mkSched = () => env.services.scheduler(async (chat, replies) => { sent.push({ chat, replies }); });
  let sched = mkSched();
  t = Date.UTC(2026, 11, 2, 5, 59); // 08:59 МСК следующего дня
  assert.equal(await sched.tick(), 0);
  t = Date.UTC(2026, 11, 2, 6, 0); // 09:00 МСК
  assert.equal(await sched.tick(), 1);
  const day2 = sent[0].replies;
  const ids2 = cards(day2).map(mk);
  assert.match(day2[0].text, /доброе утро/);
  const day1 = await env.db.query<any>("SELECT count(*)::int n FROM digest_items WHERE user_id = (SELECT id FROM users WHERE tg_id = 50)");
  assert.equal(day1[0].n, 10 + ids2.length);
  // Первая подборка была из 10 из 12+12 уникальных; вторая содержит только новые.
  const all = new Set((await env.db.query<any>('SELECT post_id::int p FROM digest_items')).map(r => r.p));
  assert.equal(all.size, 10 + ids2.length, 'повторов нет');
  // Повторный тик и «перезапуск» (новый планировщик) не отправляют второй раз.
  assert.equal(await sched.tick(), 0);
  sched = mkSched();
  assert.equal(await sched.tick(), 0);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].chat, 50);
});

test('рассылка: восстановление после сбоя отправки (та же подборка), лимит попыток, отключение и смена времени', async () => {
  let t = D0;
  const env = await makeEnv({ now: () => t });
  await confirmed(env, 51);
  t = Date.UTC(2026, 11, 2, 6, 0);
  let fail = true; const got: Reply[][] = [];
  const sched = env.services.scheduler(async (_c, r) => { if (fail) throw new Error('telegram down'); got.push(r); });
  assert.equal(await sched.tick(), 0);
  const [row] = await env.db.query<any>("SELECT status, items, attempts FROM digest_deliveries WHERE local_date = '2026-12-02'");
  assert.equal(row.status, 'failed');
  const planned = row.items;
  assert.equal(await sched.tick(), 0, 'сразу повторять нельзя: подождать 10 минут');
  await env.db.query("UPDATE digest_deliveries SET claimed_at = now() - interval '11 minutes' WHERE local_date = '2026-12-02'");
  fail = false;
  assert.equal(await sched.tick(), 1);
  assert.deepEqual(cards(got[0]).map(c => Number(mk(c).split(':')[1])), planned, 'отправлена та же подборка');
  assert.ok((await env.db.query<any>("SELECT attempts FROM digest_deliveries WHERE local_date = '2026-12-02'"))[0].attempts === 2);
  // отключение
  t = Date.UTC(2026, 11, 3, 6, 0);
  await env.send(51, { cb: 'menu|settings' });
  await env.send(51, { cb: 'settings|toggle' });
  assert.equal(await sched.tick(), 0);
  // включение и новое время: 12:00 — до этого времени не шлём
  await env.send(51, { cb: 'settings|toggle' });
  await env.send(51, { cb: 'settings|time' });
  assert.match(env.all(await env.send(51, { text: '25:99' })), /Не понял время/);
  await env.send(51, { text: '12:30' });
  assert.equal(await sched.tick(), 0);
  t = Date.UTC(2026, 11, 3, 9, 30);
  assert.equal(await sched.tick(), 1);
});

test('смена времени на уже прошедшее не отправляет подборку задним числом', async () => {
  let t = Date.UTC(2026, 11, 2, 8, 0); // 11:00 МСК
  const env = await makeEnv({ now: () => t });
  await confirmed(env, 52);
  t = Date.UTC(2026, 11, 3, 8, 0);
  await env.send(52, { cb: 'menu|settings' }); await env.send(52, { cb: 'settings|time' }); await env.send(52, { cb: 'settings_time|t:07:00' });
  const n: Reply[][] = [];
  assert.equal(await env.services.scheduler(async (_c, r) => { n.push(r); }).tick(), 0);
});

test('если новых релевантных меньше десяти или нет — рассылка отправляет факт и не повторяется', async () => {
  let t = D0;
  const env = await makeEnv({ now: () => t, adapter: new MockTrendsee({ now: () => t, poolSize: () => 12 }) });
  await confirmed(env, 53);
  const sent: Reply[][] = [];
  const sched = env.services.scheduler(async (_c, r) => { sent.push(r); });
  for (const day of [2, 3, 4]) { t = Date.UTC(2026, 11, day, 6, 0); await env.db.query("UPDATE trend_cache SET expires_at = now() + interval '1 day'"); await sched.tick(); }
  assert.deepEqual(sent.map(r => cards(r).length), [10, 2, 0], 'всего 22 уникальных ролика: 10 + 10 (первая подборка) + 2, затем пусто');
  assert.match(sent[1][0].text, /меньше 10/);
  assert.match(sent[2][0].text, /Новых подходящих роликов сейчас нет/);
  assert.equal(sent.length, 3);
});

test('исчерпание бюджета: платный вызов не выполняется, пользователь получает объяснение', async () => {
  const env = await makeEnv({ now: () => D0, trendsee: { dailyCreditsCap: 20 } });
  const r = await confirmed(env, 60);
  // первый запрос (15) укладывается, второй (ещё 15) превысил бы 20 → только один запрос выполнен
  assert.equal(calls(env).evidence, 1);
  assert.ok(cards(r).length > 0);
  const env2 = await makeEnv({ now: () => D0, trendsee: { dailyCreditsCap: 10 } });
  const r2 = await confirmed(env2, 61);
  assert.equal(calls(env2).evidence, 0);
  assert.match(env2.all(r2), /бюджет на запросы к источнику трендов исчерпан/);
  assert.equal(cards(r2).length, 0);
  const month = await makeEnv({ now: () => D0, trendsee: { monthlyCreditsCap: 15 } });
  await confirmed(month, 62);
  assert.equal(calls(month).evidence, 1);
});

test('ошибки провайдера 402/429/503 блокируют повторы; после блокировки платных вызовов нет; устаревший кеш показывается', async () => {
  for (const [status, retry, text] of [[402, undefined, /Баланс/], [429, 120, /временно ограничил/], [503, undefined, /недоступен/]] as const) {
    const adapter = new MockTrendsee({ now: () => D0 });
    const env = await makeEnv({ now: () => D0, adapter });
    adapter.failNext(status, retry);
    const r = await confirmed(env, 70);
    assert.match(env.all(r), text, String(status));
    assert.equal(cards(r).length, 0);
    const first = adapter.calls.evidence;
    await confirmed(env, 71);
    assert.equal(adapter.calls.evidence, first, 'пока провайдер заблокирован, вызовов нет');
    assert.equal(adapter.charges, 0);
    const op = await env.db.query<any>("SELECT http_status, status, credits FROM trendsee_ops WHERE kind='api' AND op='evidence_research'");
    assert.equal(op[0].http_status, status);
    // 402/429 — провайдер точно не списал; 503 — результат неизвестен, 15 кредитов остаются в бюджете до сверки
    assert.deepEqual([op[0].status, op[0].credits], status === 503 ? ['unconfirmed', 15] : ['failed', 0]);
  }
  // устаревший кеш при сбое обновления
  const adapter = new MockTrendsee({ now: () => D0 });
  const env = await makeEnv({ now: () => D0, adapter });
  await confirmed(env, 72);
  await env.db.query("UPDATE trend_cache SET expires_at = now() - interval '1 hour'");
  adapter.failNext(503);
  const [u] = await env.db.query<any>('SELECT id::int FROM users WHERE tg_id = 72');
  await env.db.query('DELETE FROM digest_items');
  const prof = await (await import('../src/store.js')).getProfile(env.db, u.id);
  const built = await env.services.digest.build(u.id, prof);
  assert.equal(built.kind, 'ok');
  if (built.kind === 'ok') { assert.equal(built.stale, true); assert.ok(built.posts.length > 0); }
});

test('нет повторных платных операций: тот же Idempotency-Key, перезапуск, дубликаты', async () => {
  const adapter = new MockTrendsee();
  const q = { query: 'кровля', max_results: 12, freshness_days: 30, min_views: 10000 };
  await adapter.evidence(q, 'key-1'); await adapter.evidence(q, 'key-1');
  assert.equal(adapter.charges, 15);
  const a = await adapter.addBlogger('https://www.instagram.com/x/', 'k'); const b = await adapter.addBlogger('https://www.instagram.com/x/', 'k');
  assert.deepEqual([a.price_units, b.price_units, b.already_tracked], [50, 0, true]);
  // «перезапуск»: новый экземпляр сервисов на той же базе читает кеш, а не платит снова
  const env = await makeEnv({ now: () => D0 });
  await confirmed(env, 80);
  const paid = charges(env);
  const again = buildServices({ db: env.db, analyzer: env.analyzer, adapter: env.adapter, trendsee: env.services.trends.cfg, globalDailyCapMicro: 1e9, now: () => D0 });
  await again.engine.handle({ updateId: 99_001, tgUserId: 81, chatId: 81, text: '/start' });
  const [u] = await env.db.query<any>('SELECT id::int FROM users WHERE tg_id = 80');
  const prof = await (await import('../src/store.js')).getProfile(env.db, u.id);
  await env.db.query('DELETE FROM digest_items');
  await again.digest.build(u.id, prof);
  assert.equal(charges(env), paid);
  // уникальность незавершённой/выполненной операции в журнале
  await assert.rejects(env.db.query("INSERT INTO trendsee_ops (kind, op, mode, idem_key, status) SELECT kind, op, mode, idem_key, 'done' FROM trendsee_ops WHERE kind = 'api' AND idem_key IS NOT NULL LIMIT 1"));
});

test('live-режим без разрешений поставщика и платных флагов не обращается к провайдеру; disabled — тоже', async () => {
  const adapter = new MockTrendsee();
  for (const trendsee of [{ mode: 'live' as const }, { mode: 'live' as const, allowPaid: true }, { mode: 'live' as const, allowCache: true }, { mode: 'disabled' as const }]) {
    const env = await makeEnv({ now: () => D0, adapter, trendsee });
    const r = await confirmed(env, 90);
    assert.equal(cards(r).length, 0);
    assert.match(env.all(r), /Профиль сохранён/);
    assert.doesNotMatch(env.all(r), /Подбираю первую подборку/, 'без разрешённого источника подборка не запускается и не шумит');
    assert.deepEqual(adapter.calls, { wallet: 0, evidence: 0, addBlogger: 0, bloggers: 0, posts: 0, aiCreate: 0, aiGet: 0, aiResults: 0 });
  }
});

test('учёт кредитов, запросов и попаданий в кеш; себестоимость на подборку и пользователя', async () => {
  const env = await makeEnv({ now: () => D0 });
  await confirmed(env, 100); await confirmed(env, 101); await confirmed(env, 102);
  const [s] = await env.db.query<any>(`SELECT
    count(*) FILTER (WHERE kind='api' AND op='evidence_research' AND status='done')::int AS api,
    count(*) FILTER (WHERE kind='cache_hit')::int AS hits,
    COALESCE(sum(credits) FILTER (WHERE kind='api'),0)::int AS credits FROM trendsee_ops`);
  assert.deepEqual([s.api, s.hits, s.credits], [2, 4, 30]);
  const [{ digests }] = await env.db.query<any>("SELECT count(*)::int digests FROM digest_deliveries WHERE status = 'sent'");
  assert.equal(digests, 3);
  assert.equal(s.credits / digests, 10, 'кредитов на подборку');
});

test('Public API: цены из кошелька и клиент live (мок fetch): заголовки, ошибки, схема', async () => {
  const wallet = { available_balance: 90, operation_prices: [{ operation: 'spy_blogger_add', price_units: 50 }, { operation: 'evidence_research', price_units: 5, max_results: 4 }, { operation: 'evidence_research', price_units: 15, max_results: 12 }] };
  assert.equal(priceFromWallet(wallet, 'evidence_research', 12), 15);
  assert.equal(priceFromWallet(wallet, 'evidence_research', 3), 5);
  assert.equal(priceFromWallet(wallet, 'evidence_research', 20), null);
  assert.equal(priceFromWallet({ ...wallet, operation_prices: [] }, 'spy_blogger_add'), null);
  assert.throws(() => createLiveClient('http://api.example.com/public', 'k'), /HTTPS/);
  assert.throws(() => createLiveClient('https://api.example.com/other', 'k'), /HTTPS/);
  const seen: { url: string; init: RequestInit }[] = [];
  const fx = (res: () => Response) => (async (url: string, init: RequestInit) => { seen.push({ url, init }); return res(); }) as unknown as typeof fetch;
  const ok = createLiveClient('https://api.example.com/public', 'sekret-key', fx(() => new Response(JSON.stringify({ status: 'succeeded', price_units: 15, items: [{ post_id: 1, play_count: 10 }] }))));
  const res = await ok.evidence({ query: 'q', max_results: 12, freshness_days: 30, min_views: 1 }, 'idem-1');
  assert.equal(res.items[0].post_id, 1);
  const h = seen[0].init.headers as Record<string, string>;
  assert.equal(seen[0].url, 'https://api.example.com/public/v1/evidence-research');
  assert.deepEqual([h.Authorization, h['Idempotency-Key'], seen[0].init.redirect], ['Bearer sekret-key', 'idem-1', 'error']);
  const code = async (status: number, headers: Record<string, string> = {}) => createLiveClient('https://api.example.com/public', 'k', fx(() => new Response('{}', { status, headers }))).wallet().catch(e => e) as Promise<TrendseeError>;
  assert.deepEqual([(await code(402)).status, (await code(503)).status], [402, 503]);
  const limited = await code(429, { 'Retry-After': '45' });
  assert.deepEqual([limited.status, limited.retryAfter], [429, 45]);
  const broken = await createLiveClient('https://api.example.com/public', 'k', fx(() => new Response('{"x":1}'))).wallet().catch(e => e) as TrendseeError;
  assert.equal(broken.status, 502);
  const down = await createLiveClient('https://api.example.com/public', 'k', (async () => { throw new Error('net'); }) as any).wallet().catch(e => e) as TrendseeError;
  assert.equal(down.status, 503);
});

test('экономическая модель: кеш удешевляет, стоимость на пользователя падает с ростом базы', () => {
  assert.ok(Math.abs(occupancy(10, 1) - 1) < 1e-9);
  const rows = [10, 100, 500, 1000].map(n => model({ ...defaultParams, subscribers: n }));
  for (const r of rows) assert.ok(r.totalWithCache < r.totalWithoutCache);
  for (let i = 1; i < rows.length; i++) assert.ok(rows[i].perUserWithCache < rows[i - 1].perUserWithCache);
  assert.ok(rows[3].sharedQueries <= defaultParams.subQueries + defaultParams.categoryQueries);
});
