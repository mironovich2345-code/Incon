import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEMO_BUILD, seedClient } from '../src/demo/seed.js';
import { budgetTable, defaultPilotBudget, pilotBudget } from '../src/pilot/budget.js';
import { CASES, CLIENTS, seedCases } from '../src/pilot/cases.js';
import { comparisonMarkdown, editorSheet, runComparison } from '../src/pilot/compare.js';
import { exportPilot } from '../src/pilot/export.js';
import { DENIED, PAUSED, parseIds, type PilotConfig } from '../src/pilot.js';
import { OfflineScriptProvider } from '../src/scripts/offline.js';
import type { GenerateInput, ModelScript } from '../src/scripts/types.js';
import { makeEnv } from './helpers.js';

const ADMIN = 1_000_001; const MEMBER = 2_000_002; const STRANGER = 3_000_003;
const pilot = (over: Partial<PilotConfig> = {}): PilotConfig => ({ enabled: true, adminIds: new Set([ADMIN]), paused: false, ...over });
class Counting extends OfflineScriptProvider { calls = 0; override async generate(i: GenerateInput) { this.calls++; return super.generate(i); } }
const onboard = async (env: Awaited<ReturnType<typeof makeEnv>>, tg: number) => {
  for (const t of [{ text: '/start' }, { cb: 'niche|n:build' }, { cb: 'subniche|s:frame' }, { text: 'ПилотТест' }, { cb: 'site|skip' }, { text: 'Строим каркасные дома под ключ, смета фиксируется в договоре.' }, { cb: 'region|skip' }, { cb: 'goals|g:leads' }, { cb: 'competitors|skip' }]) await env.send(tg, t);
  return env.send(tg, { cb: 'confirm|ok' });
};

test('закрытый пилот: посторонние не создают записей, не расходуют API и не видят данных; управление списком — только админ', async () => {
  const provider = new Counting();
  const env = await makeEnv({ pilot: pilot(), scriptProvider: provider });
  // посторонний: все типы обновлений
  for (const t of [{ text: '/start' }, { cb: 'niche|n:build' }, { text: 'любой текст' }, { text: '/pilot list' }, { text: '/pilot add 3000003' }]) assert.equal(env.all(await env.send(STRANGER, t)), DENIED);
  assert.match(env.all(await env.send(STRANGER, { text: '/id' })), /Ваш Telegram ID: 3000003/);
  assert.equal((await env.db.query('SELECT 1 FROM users')).length, 0);
  assert.equal((await env.db.query('SELECT 1 FROM usage_ledger')).length, 0);
  assert.equal((await env.db.query('SELECT 1 FROM processed_updates')).length, 0, 'посторонние обновления не пишутся в БД');
  assert.equal(provider.calls, 0); assert.equal((env.adapter as any).calls.evidence, 0);
  // админ управляет списком
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot add 2000002 продюсер' })), /добавлен/);
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot list' })), /2000002 — продюсер/);
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot add abc' })), /Формат/);
  // участник работает, но админ-команды ему недоступны и не раскрываются
  assert.match(env.all(await env.send(MEMBER, { text: '/start' })), /Привет/);
  const denied = await env.send(MEMBER, { text: '/pilot list' });
  assert.doesNotMatch(env.all(denied), /Участники|2000002/);
  assert.equal((await env.db.query<any>('SELECT plan FROM users WHERE tg_id = $1', [MEMBER]))[0].plan, 'pilot');
  // удаление закрывает доступ сразу, данные остаются
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot remove 2000002' })), /доступ закрыт/);
  assert.equal(env.all(await env.send(MEMBER, { text: '/start' })), DENIED);
  assert.equal((await env.db.query('SELECT 1 FROM users WHERE tg_id = $1', [MEMBER])).length, 1);
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot stats' })), /Пользователей: 1/);
});

test('пауза пилота: ничего не обрабатывается, платные вызовы не выполняются; админ остаётся', async () => {
  const env = await makeEnv({ pilot: pilot({ paused: true }) });
  await env.db.query('INSERT INTO pilot_users (tg_id) VALUES ($1)', [MEMBER]);
  assert.equal(env.all(await env.send(MEMBER, { text: '/start' })), PAUSED);
  assert.equal(env.all(await env.send(STRANGER, { text: '/start' })), DENIED);
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot list' })), /Участники/);
  assert.equal((await env.db.query('SELECT 1 FROM users')).length, 0);
  assert.deepEqual([...parseIds('1, 2 x 3')], [1, 2, 3]);
});

test('индивидуальная квота участника пилота перекрывает тариф и считается в генерациях', async () => {
  const env = await makeEnv({ pilot: pilot() });
  await env.db.query('INSERT INTO pilot_users (tg_id) VALUES ($1)', [MEMBER]);
  await onboard(env, MEMBER);
  assert.match(env.all(await env.send(ADMIN, { text: `/pilot quota ${MEMBER} 1` })), /Квота пользователя/);
  const [u] = await env.db.query<any>('SELECT id::int AS id, plan FROM users WHERE tg_id = $1', [MEMBER]);
  const svc = env.services.scripts;
  const user = { id: u.id, tg_id: MEMBER, chat_id: MEMBER, plan: u.plan };
  const r1 = await svc.generate(user, { kind: 'idea', idea: 'Хочу рассказать про кровлю' });   // первая бесплатная
  const r2 = await svc.generate(user, { kind: 'idea', idea: 'Хочу рассказать про окна' });     // 1-я из квоты
  const r3 = await svc.generate(user, { kind: 'idea', idea: 'Хочу рассказать про отделку' });
  assert.deepEqual([r1.kind, r2.kind, r3.kind], ['ok', 'ok', 'limit']);
  assert.match(env.all(await env.send(ADMIN, { text: '/pilot quota 999 5' })), /ещё не заходил/);
});

test('без Trendsee: онбординг, лор, сценарий на свою тему и история работают; тренды не показываются и не тратят', async () => {
  const env = await makeEnv({ adapter: null, trendsee: { mode: 'disabled' } });
  const r = await onboard(env, 5001);
  assert.match(env.all(r), /Профиль сохранён/); assert.doesNotMatch(env.all(r), /Подбираю первую подборку|Реels|тестов/i);
  const menu = r.at(-1)!;
  assert.match(menu.buttons!.flat().map(b => b.text).join('|'), /Топ-10 Reels 🔒/);
  assert.match(env.all(await env.send(5001, { cb: 'menu|top' })), /источник трендов не подключён/);
  await env.send(5001, { cb: 'menu|create' }); await env.send(5001, { cb: 'create|idea' });
  const s = await env.send(5001, { text: 'Хочу рассказать, почему нельзя экономить на фундаменте' });
  assert.match(env.all(s), /Формула:/);
  assert.match(env.all(await env.send(5001, { cb: 'menu|scripts' })), /Мои сценарии/);
  // рассылка без источника трендов ничего не отправляет и не создаёт попыток
  const sent: unknown[] = [];
  assert.equal(await env.services.scheduler(async (_c, rr) => { sent.push(rr); }).tick(), 0);
  assert.equal((await env.db.query('SELECT 1 FROM digest_deliveries')).length, 0);
});

test('сценарий по вручную предоставленному описанию в диалоге; вопросы вместо выдумок и «продолжить без ответов»', async () => {
  const env = await makeEnv({ adapter: null, trendsee: { mode: 'disabled' } });
  await onboard(env, 5002);
  await env.send(5002, { cb: 'menu|create' });
  await env.send(5002, { cb: 'create|mdesc' });
  const out = await env.send(5002, { text: 'Мастер показывает, как собирает каркас стены за один день и объясняет, почему важна геометрия.' });
  assert.match(env.all(out), /вручную предоставленное описание/);
  assert.match(env.all(out), /Видео мы не скачивали/);
  // своя тема: маркеры и готовность
  const [{ id }] = await env.db.query<any>('SELECT id::int FROM users WHERE tg_id = 5002');
  void id;
  assert.match(env.all(out), /Технические проверки пройдены|ЧЕРНОВИК|замечания/);
});

test('отзыв продюсера: оценка 1–5, комментарий, части, своя версия, сравнение; версии не затираются; связь с моделью, промптом и формулой', async () => {
  const env = await makeEnv();
  const b = await seedClient(env.db, DEMO_BUILD);
  const other = await seedClient(env.db, { ...DEMO_BUILD, tgId: 9_800_000_002, company: 'ДругаяКомпания' });
  const svc = env.services.scripts;
  const r = await svc.generate(b, { kind: 'idea', idea: 'Хочу рассказать про кровлю' });
  assert.equal(r.kind, 'ok'); if (r.kind !== 'ok') return;
  assert.equal(await svc.review(b.id, r.scriptId, { rating: 6 }), false);
  assert.equal(await svc.review(b.id, r.scriptId, { rating: 4, comment: 'Хук слабый, звонить +7 999 123-45-67, сайт https://x.ru, ДемоКомпания' }), true);
  await svc.review(b.id, r.scriptId, { toggle: { part: 'hook', mark: 'bad' } }); await svc.review(b.id, r.scriptId, { toggle: { part: 'b1', mark: 'good' } });
  await svc.review(b.id, r.scriptId, { toggle: { part: 'hook', mark: 'good' } });  // переключение: из «неудачных» в «удачные»
  assert.equal(await svc.review(b.id, r.scriptId, { toggle: { part: 'nonsense', mark: 'good' } }), false);
  const rv = await svc.getReview(b.id, r.scriptId);
  assert.deepEqual([rv!.rating, rv!.good.sort(), rv!.bad], [4, ['b1', 'hook'], []]);
  const [row] = await env.db.query<any>('SELECT formula_id, prompt_version, model, synthetic FROM script_reviews');
  assert.deepEqual([row.prompt_version, row.model, row.synthetic, Boolean(row.formula_id)], ['rs03-p1', 'offline-templates', true, true]);
  // чужой пользователь не может оценивать и читать
  assert.equal(await svc.review(other.id, r.scriptId, { rating: 5 }), false); assert.equal(await svc.getReview(other.id, r.scriptId), null);
  // своя версия
  assert.equal(await svc.saveEdit(b.id, r.scriptId, 'коротко'), null);
  const edited = await svc.saveEdit(b.id, r.scriptId, 'Моя версия текста: кровля — это не про красоту, а про воду. Проверьте уклоны до приёмки. Вот и всё, что нужно знать.');
  assert.equal(edited!.version, 2);
  const vs = await svc.versions(b.id, r.scriptId);
  assert.deepEqual(vs.map(v => v.kind), ['generate', 'manual_edit']);
  assert.equal((await svc.get(b.id, r.scriptId, 1))!.doc.teleprompter, r.doc.teleprompter, 'исходная версия не изменена');
  assert.equal((await svc.get(b.id, r.scriptId))!.doc.edited, true);
  assert.equal((await env.db.query("SELECT 1 FROM usage_ledger WHERE action = 'script'")).length, 1, 'правка бесплатна');
  const cmp = await svc.compare(b.id, r.scriptId);
  assert.ok(cmp && cmp.from === 1 && cmp.to === 2 && cmp.added.length > 0 && cmp.removed.length > 0);
  // переработка поверх ручной версии запрещена, чтобы не затереть текст пользователя
  const blocked = await svc.refine(b, r.scriptId, { kind: 'hook' });
  assert.equal(blocked.kind, 'input');
  assert.match((blocked as any).message, /исправлена вручную/);
  assert.ok(await svc.restore(b.id, r.scriptId, 1) && (await svc.refine(b, r.scriptId, { kind: 'hook' })).kind === 'ok');
  // диалог: кнопки отзыва
  const act = (await env.engine.handle({ updateId: 91001, tgUserId: b.tg_id, chatId: 1, callback: `scr|rv:${r.scriptId}` }));
  assert.match(act[0].buttons!.flat().map(x => x.text).join('|'), /1⭐.*5⭐|Моя версия|Сравнить/);
});

test('экспорт обезличенных результатов: без Telegram ID, названий компаний, ссылок и телефонов; комментарии и тексты — только по флагам', async () => {
  const env = await makeEnv();
  const b = await seedClient(env.db, DEMO_BUILD);
  const svc = env.services.scripts;
  const r = await svc.generate(b, { kind: 'idea', idea: 'Хочу рассказать про кровлю' });
  if (r.kind !== 'ok') throw new Error('x');
  await svc.evaluate(b, r.scriptId);
  await svc.review(b.id, r.scriptId, { rating: 3, comment: 'Звоните +7 999 123-45-67, mail me@x.ru, https://x.ru, СтройТест, @someone' });
  const plain = JSON.stringify(await exportPilot(env.db));
  assert.doesNotMatch(plain, /9100000001|СтройТест|x\.ru|999|someone|Звоните/);
  assert.match(plain, /"rating":3/); assert.match(plain, /offline-templates/); assert.match(plain, /"synthetic":true/);
  const withC = JSON.stringify(await exportPilot(env.db, { includeComments: true, includeTexts: true }));
  assert.doesNotMatch(withC, /9100000001|СтройТест|x\.ru|me@|999 123|@someone/);
  assert.match(withC, /\[телефон\]/); assert.match(withC, /\[ссылка\]/); assert.match(withC, /\[компания\]/);
  const a = await exportPilot(env.db, { salt: 'a' }), c = await exportPilot(env.db, { salt: 'c' });
  assert.notEqual(a.items[0].script, c.items[0].script, 'разные соли дают несопоставимые идентификаторы');
});

function fakeFetch(log: { bodies: any[] }) {
  return (async (_u: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)); log.bodies.push(body);
    const good: ModelScript = { title: 'Тестовый заголовок', idea: 'Идея теста для стенда', audience: 'Заказчики', hook: 'Фундамент решает всё. Покажу почему.', body: [{ say: 'Грунт и нагрузка определяют основание.', show: 'Крупный план' }], finale: { say: 'Вот и всё.', cta: 'Если тема вам близка, напишите нам.' }, filming: ['Снимайте по пояс'], visuals: ['Схема'], publication: { caption: 'Фундамент', hashtags: ['#дом'] }, missingFacts: [] };
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(good) } }], usage: { prompt_tokens: 3000, completion_tokens: 1000 } }));
  }) as unknown as typeof fetch;
}
const cands = [{ label: 'Экономичная', model: 'model-a', price: { inUsd: 0.4, outUsd: 1.6 } }, { label: 'Качественная', model: 'model-b', price: { inUsd: 2.5, outUsd: 10 } }] as [any, any];

test('стенд сравнения моделей: план без вызовов, разрешение владельца, жёсткий потолок, одинаковый вход, слепые метки, без автоматического победителя', async () => {
  const env = await makeEnv();
  const log = { bodies: [] as any[] };
  const dry = await runComparison({ db: env.db, services: env.services, candidates: cands, ceilingMicro: 1e6, dryRun: true, fetchImpl: fakeFetch(log) });
  assert.equal(log.bodies.length, 0, 'dry-run не обращается к API');
  assert.equal(dry.rows.length, 40); assert.ok(dry.projectedFits);
  assert.match(comparisonMarkdown(dry), /Победитель не определяется автоматически/);
  await assert.rejects(runComparison({ db: env.db, services: env.services, candidates: cands, ceilingMicro: 1e6, dryRun: false, apiKey: 'k', fetchImpl: fakeFetch(log) }), /разрешения владельца/);
  await assert.rejects(runComparison({ db: env.db, services: env.services, candidates: [cands[0], { ...cands[1], price: { inUsd: 0, outUsd: 0 } }], ceilingMicro: 1e6, dryRun: true }), /цена модели/i);
  assert.equal(log.bodies.length, 0);
  // реальный прогон (подмена fetch): первые 3 задания
  const run = await runComparison({ db: env.db, services: env.services, candidates: cands, ceilingMicro: 1e6, dryRun: false, ownerApproved: true, apiKey: 'sk-test', fetchImpl: fakeFetch(log), caseIds: [1, 3, 8] });
  assert.equal(log.bodies.length, 6);
  // одинаковый вход для обеих моделей (различается только имя модели)
  for (let i = 0; i < 6; i += 2) { assert.equal(log.bodies[i].messages[1].content, log.bodies[i + 1].messages[1].content); assert.notEqual(log.bodies[i].model, log.bodies[i + 1].model); }
  const ok = run.rows.filter(r => r.status === 'ok');
  assert.equal(ok.length, 6);
  const a = run.per.find(p => p.candidate === 'Экономичная')!, bq = run.per.find(p => p.candidate === 'Качественная')!;
  assert.equal(a.costMicro, 3 * (3000 * 0.4 + 1000 * 1.6), 'стоимость по usage');
  assert.ok(bq.costMicro > a.costMicro * 5, 'качественная модель дороже; цена измеряется, победитель не выбирается');
  assert.ok(run.rows.every(r => r.latencyMs >= 0 && r.tokens === 4000));
  // слепые метки A/B случайны на задание, ключ хранится отдельно; лист для редактора не содержит названий моделей
  const sheet = editorSheet(run);
  assert.doesNotMatch(sheet, /model-a|model-b|Экономичная|Качественная/);
  assert.match(sheet, /Сила хука/); assert.match(sheet, /Пригодность для съёмки/);
  assert.ok(Object.values(run.keys).every(k => new Set(Object.values(k)).size === 2));
  assert.doesNotMatch(JSON.stringify(Object.keys(run)), /winner|победител/i);
});

test('жёсткий потолок расходов: стенд останавливается до превышения; неопределённый ответ считается по верхней оценке', async () => {
  const env = await makeEnv();
  const log = { bodies: [] as any[] };
  const ceiling = 30_000; // $0.03: хватит на несколько дешёвых вызовов, но не на все
  const run = await runComparison({ db: env.db, services: env.services, candidates: cands, ceilingMicro: ceiling, dryRun: false, ownerApproved: true, apiKey: 'k', fetchImpl: fakeFetch(log), caseIds: [1, 2, 3, 4, 5] });
  assert.ok(run.stoppedByCeiling && run.rows.some(r => r.status === 'skipped_ceiling'));
  assert.ok(run.spentMicro <= ceiling, `потрачено ${run.spentMicro}`);
  // сеть упала: расход неизвестен — берётся верхняя оценка, а не ноль
  const broken = (async () => { throw new Error('net'); }) as any;
  const run2 = await runComparison({ db: env.db, services: env.services, candidates: cands, ceilingMicro: 1e6, dryRun: false, ownerApproved: true, apiKey: 'k', fetchImpl: broken, caseIds: [1] });
  assert.ok(run2.rows.every(r => r.status === 'error' && r.costMicro > 0));
});

test('20 тестовых заданий: все режимы и переработки отрабатывают без выдумок; провалы только по длительности тестового провайдера или заполненности', async () => {
  const env = await makeEnv();
  await env.db.query("UPDATE plan_limits SET value = 1000 WHERE plan = 'trial' AND key = 'scripts_per_month'");
  const { users, requests } = await seedCases(env.db);
  assert.equal(CASES.length, 20);
  assert.deepEqual(['дома', 'ремонт', 'производство', 'адаптация'].map(g => CASES.filter(c => c.group === g).length), [5, 5, 5, 5]);
  assert.ok(Object.values(CLIENTS).some(c => !c.projects && !c.facts) && Object.values(CLIENTS).some(c => c.projects?.length), 'есть клиенты с минимальной информацией и с полным лором');
  const svc = env.services.scripts;
  const modes = new Set<string>(); const stats = { ok: 0, asked: 0 };
  for (const c of CASES) {
    const user = users[c.client]; const req = requests.get(c.id)!;
    let res = await svc.generate(user, req);
    if (res.kind === 'needs_info') { stats.asked++; assert.ok(res.questions.length <= 3); res = await svc.generate(user, { ...req, skipQuestions: true }); }
    assert.equal(res.kind, 'ok', `задание ${c.id}: ${(res as any).message ?? res.kind}`);
    if (res.kind !== 'ok') continue;
    stats.ok++; modes.add(res.doc.source.kind);
    const ev = (await svc.evaluate(user, res.scriptId))!;
    const failed = Object.entries(ev.technical.checks).filter(([, v]) => !v.pass).map(([k]) => k);
    for (const k of failed) assert.ok(['duration', 'completeness'].includes(k), `задание ${c.id}: провалена проверка ${k}`);
    if (res.doc.unfilled.length) assert.notEqual(res.doc.readiness, 'ready');
    for (const arg of [{ kind: 'hook' }, { kind: 'simpler' }, { kind: 'selling' }, { kind: 'duration', duration: '60-90' }, { kind: 'variant' }] as const) {
      const rr = await svc.refine(user, res.scriptId, arg);
      assert.ok(['ok', 'limit'].includes(rr.kind), `задание ${c.id} ${arg.kind}: ${rr.kind}`);
      if (rr.kind === 'limit') break;
    }
  }
  assert.equal(stats.ok, 20);
  assert.deepEqual([...modes].sort(), ['competitor', 'idea', 'manual', 'trend']);
});

test('бюджет реального теста OpenAI: укладывается в $1 с запасом; при дорогой модели не укладывается — это видно заранее', () => {
  const b = pilotBudget(defaultPilotBudget);
  assert.ok(b.fits && b.totalMaxUsd < 0.8 && b.headroomUsd > 0.2, `${b.totalMaxUsd}`);
  assert.match(budgetTable(), /укладывается/);
  const pricey = pilotBudget({ ...defaultPilotBudget, quality: { inUsd: 15, outUsd: 60 } });
  assert.equal(pricey.fits, false);
  assert.match(budgetTable({ ...defaultPilotBudget, quality: { inUsd: 15, outUsd: 60 } }), /НЕ укладывается/);
});

test('защита методологии: в исходном коде и документации нет авторских формул продюсера и персональных данных клиентов', () => {
  const files: string[] = [];
  const walk = (d: string) => { for (const f of readdirSync(d)) { const p = join(d, f); if (f === 'node_modules' || f === 'dist' || f === '.git' || f === 'private') continue; statSync(p).isDirectory() ? walk(p) : files.push(p); } };
  for (const d of ['src', 'docs', 'tests']) walk(d);
  const forbidden = [/producer-00[12]/i, /PRODUCER[-_]00[12]/, /рубрика\s+«Планировка»/, /Красиво\s+—\s+недостаточно/, /Кремл[её]в/, /\bАнапа\b|\bАнапе\b/];
  for (const f of files.filter(f => /\.(ts|md|json)$/.test(f) && !f.endsWith('pilot.test.ts'))) {
    const text = readFileSync(f, 'utf8');
    for (const re of forbidden) assert.doesNotMatch(text, re, `${f}: ${re}`);
  }
});
