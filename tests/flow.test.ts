import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LimitError } from '../src/costs.js';
import { OfflineProvider } from '../src/providers/offline.js';
import type { LlmProvider } from '../src/site/types.js';
import { makeEnv, onboardWithSite } from './helpers.js';

test('регистрация: /start создаёт пользователя, профиль и состояние диалога', async () => {
  const env = await makeEnv();
  const r = await env.send(1, { text: '/start' });
  assert.match(env.all(r), /Привет/);
  assert.equal((await env.db.query('SELECT 1 FROM users WHERE tg_id = 1')).length, 1);
  assert.equal(await env.state(1), 'niche');
  assert.ok(r[1].buttons!.flat().some(b => b.data === 'niche|n:build'));
});

test('онбординг с сайтом: анализ, подтверждение и главное меню', async () => {
  const env = await makeEnv();
  const r = await onboardWithSite(env, 1);
  const text = env.all(r);
  assert.match(text, /Изучил страниц сайта: 6/);
  assert.match(text, /Подтверждено источниками/);
  assert.match(text, /Предположения ИИ/);
  assert.doesNotMatch(text, /промпт/i);
  assert.equal(await env.state(1), 'region');
  await env.send(1, { text: 'Москва и область' });
  await env.send(1, { cb: 'goals|g:leads' });
  await env.send(1, { text: 'https://instagram.com/rival1\nСтройКом' });
  assert.equal(await env.state(1), 'confirm');
  const summary = env.all(await env.send(1, { cb: 'competitors|skip', updateId: 99999 })); // устаревшая кнопка
  assert.match(summary, /неактуальна/);
  const done = await env.send(1, { cb: 'confirm|ok' });
  assert.match(env.all(done), /Профиль сохранён/);
  assert.equal(await env.state(1), 'menu');
  const labels = done.at(-1)!.buttons!.flat().map(b => b.text).join(' ');
  for (const s of ['Топ-10 Reels', 'Создать сценарий', 'Разобрать Reels', 'Мои конкуренты', 'Мои сценарии', 'Моя компания', 'Подписка', 'Настройки']) assert.match(labels, new RegExp(s));
  // Факты имеют источники; предположения отделены.
  const [p] = await env.db.query<any>('SELECT knowledge, status, site_status FROM profiles');
  assert.equal(p.status, 'confirmed');
  assert.ok(p.knowledge.facts.length > 0 && p.knowledge.facts.every((f: any) => f.source.startsWith('https://stroydom.ru')));
  assert.ok(p.knowledge.assumptions.length > 0 && p.knowledge.assumptions.every((a: any) => !('source' in a)));
  assert.equal(p.knowledge.sources.length, 6);
});

test('онбординг без сайта: ручное описание сохраняется как сведение «со слов владельца»', async () => {
  const env = await makeEnv();
  await env.send(2, { text: '/start' });
  await env.send(2, { cb: 'niche|n:prod' });
  await env.send(2, { cb: 'subniche|custom' });
  await env.send(2, { text: 'стальные лестницы' });
  await env.send(2, { text: 'МеталлПро' });
  await env.send(2, { cb: 'site|skip' });
  assert.equal(await env.state(2), 'manual');
  assert.match(env.all(await env.send(2, { text: 'коротко' })), /подробнее/);
  await env.send(2, { text: 'Изготавливаем стальные лестницы на заказ, монтаж за 3 дня.' });
  await env.send(2, { cb: 'region|skip' });
  await env.send(2, { cb: 'goals|skip' });
  const r = await env.send(2, { cb: 'competitors|skip' });
  assert.match(env.all(r), /со слов владельца/);
  assert.match(env.all(r), /Предположения ИИ/);
  const [p] = await env.db.query<any>("SELECT website, subniche, knowledge FROM profiles p JOIN users u ON u.id=p.user_id WHERE u.tg_id=2");
  assert.equal(p.website, null);
  assert.equal(p.subniche, 'custom:стальные лестницы');
  assert.equal(env.requested.length, 0, 'без сайта сетевых запросов нет');
});

test('недоступный сайт: понятное сообщение, повтор и переход к ручному вводу', async () => {
  const env = await makeEnv({ pages: {} });
  const r = await onboardWithSite(env, 3, 'down-site.ru');
  assert.equal(await env.state(3), 'site_failed');
  assert.match(env.all(r), /Не удалось получить данные с сайта/);
  const again = await env.send(3, { cb: 'site_failed|retry' });
  assert.equal(await env.state(3), 'site_failed');
  assert.match(env.all(again), /HTTP 404|недоступен/);
  await env.send(3, { cb: 'site_failed|manual' });
  assert.equal(await env.state(3), 'manual');
  const ledger = await env.db.query<any>("SELECT status FROM usage_ledger WHERE action='site_analysis'");
  assert.deepEqual(ledger.map(l => l.status), ['failed', 'failed']);
});

test('закрытые адреса вместо сайта отклоняются сразу, без анализа', async () => {
  const env = await makeEnv();
  await env.send(4, { text: '/start' }); await env.send(4, { cb: 'niche|n:build' }); await env.send(4, { cb: 'subniche|s:houses' }); await env.send(4, { text: 'Ко' });
  for (const u of ['http://127.0.0.1', 'localhost', '169.254.169.254', 'http://site.ru:22']) {
    assert.match(env.all(await env.send(4, { text: u })), /Пришлите ссылку/, u);
  }
  assert.equal(await env.state(4), 'site');
  assert.equal(env.requested.length, 0);
});

test('редактирование профиля: смена названия возвращает на подтверждение, повторный вход показывает меню', async () => {
  const env = await makeEnv();
  await onboardWithSite(env, 5);
  await env.send(5, { cb: 'region|skip' }); await env.send(5, { cb: 'goals|skip' }); await env.send(5, { cb: 'competitors|skip' }); await env.send(5, { cb: 'confirm|ok' });
  await env.send(5, { cb: 'menu|company' });
  await env.send(5, { cb: 'confirm|edit' });
  await env.send(5, { cb: 'edit|company' });
  assert.equal(await env.state(5), 'company');
  const r = await env.send(5, { text: 'СтройДом Плюс' });
  assert.equal(await env.state(5), 'confirm');
  assert.match(env.all(r), /Компания: СтройДом Плюс/);
  await env.send(5, { cb: 'confirm|drop' });
  assert.equal((await env.db.query<any>("SELECT knowledge FROM profiles p JOIN users u ON u.id=p.user_id WHERE u.tg_id=5"))[0].knowledge.assumptions.length, 0);
  await env.send(5, { cb: 'confirm|ok' });
  const again = await env.send(5, { text: '/start' });
  assert.equal(again[0].buttons!.length, 8);
  void 0;
});

test('восстановление незавершённого онбординга после «перезапуска» (новый движок, та же база)', async () => {
  const env = await makeEnv();
  await env.send(6, { text: '/start' }); await env.send(6, { cb: 'niche|n:build' }); await env.send(6, { cb: 'subniche|s:roof' });
  const { buildServices } = await import('../src/app.js');
  const fresh = buildServices({ db: env.db, analyzer: env.analyzer, adapter: env.adapter, trendsee: env.services.trends.cfg, globalDailyCapMicro: 1e9 }).engine;
  const r = await fresh.handle({ updateId: 5000, tgUserId: 6, chatId: 6, text: '/start' });
  assert.match(env.all(r), /С возвращением/);
  assert.match(env.all(r), /Как называется ваша компания/);
});

test('изоляция пользователей: данные, состояния и расходы не пересекаются', async () => {
  const env = await makeEnv();
  await onboardWithSite(env, 10);
  await env.send(10, { cb: 'region|skip' });
  await env.send(11, { text: '/start' });
  await env.send(11, { cb: 'niche|n:prod' });
  await env.send(11, { text: 'Секрет второго' });
  const rows = await env.db.query<any>('SELECT u.tg_id::int AS tg, p.company_name, p.niche, p.website FROM profiles p JOIN users u ON u.id = p.user_id ORDER BY u.tg_id');
  assert.deepEqual(rows.map(r => [r.tg, r.company_name, r.niche]), [[10, 'СтройДом', 'build'], [11, null, 'prod']]);
  // Кнопка первого пользователя не меняет второго, а его конкуренты не видны первому.
  await env.send(11, { cb: 'niche|n:build' });
  assert.equal(await env.state(10), 'goals');
  assert.doesNotMatch(env.all(await env.send(10, { text: '/start' })), /Секрет второго/);
  const ledger = await env.db.query<any>('SELECT DISTINCT user_id FROM usage_ledger');
  assert.equal(ledger.length, 1);
});

test('защита от повторов: то же обновление и двойное нажатие обрабатываются один раз', async () => {
  const env = await makeEnv();
  await env.send(20, { text: '/start' }); await env.send(20, { cb: 'niche|n:build' }); await env.send(20, { cb: 'subniche|s:houses' }); await env.send(20, { text: 'Ко' });
  const first = await env.send(20, { text: 'stroydom.ru', updateId: 777 });
  const dup = await env.send(20, { text: 'stroydom.ru', updateId: 777 });
  assert.ok(first.length > 0);
  assert.deepEqual(dup, []);
  assert.equal((await env.db.query("SELECT 1 FROM usage_ledger WHERE action='site_analysis'")).length, 1);
  // Конкурентные нажатия, обработанные двумя независимыми экземплярами бота (без общей очереди): выигрывает один.
  await env.send(21, { text: '/start' }); await env.send(21, { cb: 'niche|n:build' }); await env.send(21, { cb: 'subniche|s:houses' }); await env.send(21, { text: 'Ко' });
  await env.send(21, { text: 'down.ru' });
  const count = async () => (await env.db.query<any>("SELECT count(*)::int n FROM usage_ledger WHERE user_id=(SELECT id FROM users WHERE tg_id=21)"))[0].n;
  const before = await count();
  const { buildServices } = await import('../src/app.js');
  const second = buildServices({ db: env.db, analyzer: env.analyzer, adapter: env.adapter, trendsee: env.services.trends.cfg, globalDailyCapMicro: 1e9 }).engine;
  const ev = (id: number) => ({ updateId: id, tgUserId: 21, chatId: 21, callback: 'site_failed|retry' });
  await Promise.all([env.engine.handle(ev(9001)), second.handle(ev(9002))]);
  assert.equal(await count() - before, 1);
});

test('восстановление после ошибки: сбой провайдера не блокирует диалог и пишется в журнал', async () => {
  const broken: LlmProvider = { name: 'broken', estimateMicro: () => 0, analyzeSite: async () => { throw new Error('boom Bearer sk-supersecretsecretkey123'); } };
  const env = await makeEnv({ llm: broken });
  const r = await onboardWithSite(env, 30);
  assert.equal(await env.state(30), 'site_failed');
  assert.match(env.all(r), /внутренняя ошибка/);
  const [log] = await env.db.query<any>("SELECT message FROM error_log WHERE scope='site.analyze'");
  assert.match(log.message, /boom/);
  assert.doesNotMatch(log.message, /supersecret/);
  assert.equal((await env.db.query<any>("SELECT status FROM usage_ledger"))[0].status, 'failed');
  await env.send(30, { cb: 'site_failed|manual' });
  assert.equal(await env.state(30), 'manual');
});

test('ошибка в обработчике: пользователь получает кнопку «Продолжить», состояние сохранено', async () => {
  const env = await makeEnv();
  await env.send(31, { text: '/start' });
  await env.db.exec('ALTER TABLE profiles RENAME TO profiles_x');
  const r = await env.send(31, { cb: 'niche|n:build' });
  await env.db.exec('ALTER TABLE profiles_x RENAME TO profiles');
  assert.match(env.all(r), /Что-то пошло не так/);
  assert.ok((await env.db.query('SELECT 1 FROM error_log WHERE scope = $1', ['bot.handle'])).length >= 1);
  const resumed = await env.send(31, { cb: 'resume|go' });
  assert.match(env.all(resumed), /В какой сфере/);
});

test('зависший анализ (процесс упал на шаге analyzing) снимается по таймауту', async () => {
  let now = Date.now();
  const env = await makeEnv({ now: () => now });
  await env.send(32, { text: '/start' });
  const [{ id }] = await env.db.query<any>('SELECT id::int FROM users WHERE tg_id = 32');
  await env.db.query("UPDATE dialog_state SET step='analyzing', data=$2::jsonb WHERE user_id=$1", [id, JSON.stringify({ analysisStartedAt: new Date(now).toISOString() })]);
  assert.match(env.all(await env.send(32, { text: 'привет' })), /ещё идёт/);
  now += 130_000;
  assert.match(env.all(await env.send(32, { text: 'привет' })), /Не удалось получить данные/);
  assert.equal(await env.state(32), 'site_failed');
});

test('лимит анализов сайта в сутки настраивается в plan_limits', async () => {
  const env = await makeEnv({ pages: {} });
  await env.db.query("UPDATE plan_limits SET value = 1 WHERE plan='trial' AND key='site_analyses_per_day'");
  await env.send(40, { text: '/start' }); await env.send(40, { cb: 'niche|n:build' }); await env.send(40, { cb: 'subniche|s:houses' }); await env.send(40, { text: 'Ко' });
  await env.send(40, { text: 'down.ru' });
  const r = await env.send(40, { cb: 'site_failed|retry' });
  assert.match(env.all(r), /Лимит действия исчерпан/);
  assert.equal((await env.send(40, { text: '/start' }))[1].buttons!.flat().some(b => b.data === 'site_failed|retry'), false);
});

test('глобальный дневной потолок расходов и месячный бюджет пользователя блокируют платный вызов', async () => {
  const paid: LlmProvider = { name: 'paid', estimateMicro: () => 400_000, analyzeSite: async () => ({ items: [], costMicro: 300_000, units: 1000 }) };
  const env = await makeEnv({ llm: paid, cap: 500_000 });
  const r = await onboardWithSite(env, 50);
  assert.doesNotMatch(env.all(r), /перегружен/);
  const [row] = await env.db.query<any>("SELECT status, cost_micro::float8 c, est_cost_micro::float8 e, provider FROM usage_ledger");
  assert.deepEqual([row.status, row.c, row.e, row.provider], ['done', 300_000, 400_000, 'paid']);
  await env.send(51, { text: '/start' }); await env.send(51, { cb: 'niche|n:build' }); await env.send(51, { cb: 'subniche|s:houses' }); await env.send(51, { text: 'Ко' });
  assert.match(env.all(await env.send(51, { text: 'stroydom.ru' })), /перегружен/);
});

test('лимит конкурентов берётся из тарифа', async () => {
  const env = await makeEnv();
  await onboardWithSite(env, 60);
  await env.send(60, { cb: 'region|skip' }); await env.send(60, { cb: 'goals|skip' });
  const r = await env.send(60, { text: 'a1\na2\na3\na4\na5\na6\na7' });
  assert.match(env.all(r), /первых 5/);
});

test('будущие разделы честно помечены недоступными и не показывают данные', async () => {
  const env = await makeEnv();
  await onboardWithSite(env, 70);
  await env.send(70, { cb: 'region|skip' }); await env.send(70, { cb: 'goals|skip' }); await env.send(70, { cb: 'competitors|skip' }); await env.send(70, { cb: 'confirm|ok' });
  for (const id of ['review']) assert.match(env.all(await env.send(70, { cb: `menu|${id}` })), /пока недоступен|пока недоступно|Сценариев пока нет/);
  assert.match(env.all(await env.send(70, { cb: 'menu|sub' })), /Оплата пока не подключена/);
  assert.match(env.all(await env.send(70, { cb: 'menu|create' })), /Как создать сценарий/);
  assert.match(env.all(await env.send(70, { cb: 'create|home' }).then(() => env.send(70, { cb: 'menu|scripts' }))), /Мои сценарии/);
  await env.send(70, { cb: 'scripts|home' });
  assert.match(env.all(await env.send(70, { cb: 'menu|competitors' })), /Мои конкуренты/);
});

test('удаление данных: пользователь стирается, учёт расходов обезличивается', async () => {
  const env = await makeEnv();
  await onboardWithSite(env, 80);
  await env.send(80, { cb: 'region|skip' }); await env.send(80, { cb: 'goals|skip' }); await env.send(80, { cb: 'competitors|skip' }); await env.send(80, { cb: 'confirm|ok' });
  await env.send(80, { cb: 'menu|settings' });
  await env.send(80, { cb: 'settings|delete' });
  assert.match(env.all(await env.send(80, { cb: 'delete_confirm|yes' })), /удалены/);
  assert.equal((await env.db.query('SELECT 1 FROM users')).length, 0);
  assert.equal((await env.db.query('SELECT 1 FROM profiles')).length, 0);
  assert.deepEqual((await env.db.query<any>('SELECT user_id FROM usage_ledger')).map(r => r.user_id), [null]);
  assert.match(env.all(await env.send(80, { text: '/start' })), /Привет/);
});

test('провайдер OfflineProvider не тратит деньги: в журнале нулевая стоимость', async () => {
  const env = await makeEnv({ llm: new OfflineProvider() });
  await onboardWithSite(env, 90);
  const [row] = await env.db.query<any>('SELECT cost_micro::float8 c, provider FROM usage_ledger');
  assert.deepEqual([row.c, row.provider], [0, 'offline']);
  void LimitError;
});
