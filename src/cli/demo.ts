/** Демонстрационные сценарии. Провайдер — ТЕСТОВЫЙ (offline, шаблоны), реальная модель и платные запросы не используются. */
import { readFileSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { buildServices } from '../app.js';
import { openDb } from '../db.js';
import { importProducerProfile } from '../methodology/importProducer.js';
import { loadBundle, syncMethodology } from '../methodology/bundle.js';
import { seedSampleFormulas } from '../methodology/sample.js';
import { migrate } from '../migrations.js';
import { OfflineScriptProvider } from '../scripts/offline.js';
import { syncPreliminary } from '../scripts/library.js';
import { EDITORIAL_TITLES, TECHNICAL, TECH_TITLES } from '../scripts/evaluate.js';
import type { GenRequest } from '../scripts/service.js';
import { DEMO_BUILD, DEMO_PROD, seedClient, seedPost } from '../demo/seed.js';
import { TrendseeService, defaultTrendseeConfig } from '../trendsee/service.js';
import type { User } from '../store.js';

const POINTS_BUILD = 'Решения для каркасного дома, которые я бы выбрал себе\nне люблю мёрзнуть зимой → ставил бы тёплый пол на первом этаже\nне хочу слушать ветер в стенах → выбирал бы ветрозащиту стен\nне хочу переплачивать за отопление → считал бы теплопотери до начала работ\n → проверял бы приёмку работ по этапам';
const POINTS_PROD = 'Решения для заказа металлоконструкций, которые я бы выбрал себе\nне люблю сюрпризы на площадке → просил бы сборку крупными узлами в цехе\nне хочу ждать недостающие детали → заказывал бы отгрузку комплектом по этапам\nне доверяю словам → требовал бы контроль швов на каждом изделии';

async function main() {
  const karinaPath = process.argv.find(a => a.endsWith('.md'));
  const db = await openDb('pglite:memory');
  await migrate(db); await syncPreliminary(db); await syncMethodology(db); await seedSampleFormulas(db);
  const analyzer = { providerName: 'none', estimateMicro: () => 0, analyze: async () => { throw new Error('не используется'); } };
  const svc = buildServices({ db, analyzer, adapter: null, trendsee: { ...defaultTrendseeConfig, mode: 'disabled' }, globalDailyCapMicro: 1e9, scriptProvider: new OfflineScriptProvider() });
  void TrendseeService;
  const out: Record<string, string[]> = { build: [], prod: [], karina: [] };

  const run = async (bucket: string, user: User, label: string, req: GenRequest, s = svc) => {
    const res = await s.scripts.generate(user, req);
    if (res.kind !== 'ok') { out[bucket].push(`### ${label}\nНе создан: ${res.message}\n`); return; }
    const ev = (await s.scripts.evaluate(user, res.scriptId))!;
    const d = res.doc;
    out[bucket].push([`### ${label}`, `Режим: ${req.kind === 'idea' ? 'своя тема' : req.kind === 'trend' ? 'на основе тренда' : 'на основе конкурента'} · Формула: ${d.formulaTitle} (${d.formulaStatus === 'approved' ? 'утверждённая' : 'резервная'}) · ≈${d.durationSec} с, ${d.words} слов · Источник: ${d.source.level}`,
      `Готовность: **${{ ready: 'технические проверки пройдены', incomplete: 'ЧЕРНОВИК (есть незаполненные данные)', needs_fixes: 'есть замечания автопроверки' }[d.readiness]}**`,
      '', `**Хук:** ${d.hook}`, '', '**Текст для телесуфлёра:**', `> ${d.teleprompter}`, '',
      ...(d.unfilled.length ? [`**Не заполнено:** ${d.unfilled.join('; ')}`, ''] : []),
      `**CTA:** ${d.finale.cta}`, '', '**Технические проверки:** ' + TECHNICAL.map(c => `${TECH_TITLES[c]} — ${ev.technical.checks[c].pass ? 'да' : 'НЕТ'}`).join('; '),
      ...(ev.technical.pass ? [] : ['Замечания: ' + TECHNICAL.filter(c => !ev.technical.checks[c].pass).map(c => ev.technical.checks[c].note).join(' ')]),
      '', `**Редакторская оценка: не выполнена.** Автоматические предупреждения (эвристики, не оценка качества): ${ev.editorial.flags.length ? ev.editorial.flags.map(f => `${EDITORIAL_TITLES[f.criterion]}: ${f.note}`).join('; ') : 'нет'}`, ''].join('\n'));
  };

  const build = await seedClient(db, DEMO_BUILD);
  const bt = await seedPost(db, build.id, 'trend', 1, 'Сколько стоит построить дом в 2026 году: честный расчёт', 'example_1');
  const bc = await seedPost(db, build.id, 'competitor', 2, 'Три ошибки при выборе подрядчика', 'rival_builder');
  await run('build', build, '1. Разбор проекта (тестовая формула «разбор проекта»)', { kind: 'idea', idea: 'Разобрать проект: дом 120 м² в Раменском' });
  await run('build', build, '2. Решения, которые я бы выбрал себе (тестовая формула «список решений»)', { kind: 'idea', idea: POINTS_BUILD });
  await run('build', build, '3. Своя тема', { kind: 'idea', idea: 'Хочу рассказать, почему нельзя экономить на фундаменте' });
  await run('build', build, '4. На основе тренда', { kind: 'trend', postId: bt });
  await run('build', build, '5. На основе конкурента', { kind: 'competitor', postId: bc });

  const prod = await seedClient(db, DEMO_PROD);
  const pt = await seedPost(db, prod.id, 'trend', 3, 'Закулисье производства: как варят каркасы', 'example_2');
  const pc = await seedPost(db, prod.id, 'competitor', 4, 'Металл против бетона: что выгоднее', 'rival_metal');
  await run('prod', prod, '1. Разбор проекта (тестовая формула «разбор проекта»)', { kind: 'idea', idea: 'Разобрать заказ: каркас склада 600 м²' });
  await run('prod', prod, '2. Решения, которые я бы выбрал себе (тестовая формула «список решений»)', { kind: 'idea', idea: POINTS_PROD });
  await run('prod', prod, '3. Своя тема', { kind: 'idea', idea: 'Хочу рассказать, почему чертёж заказчика важнее красивого коммерческого предложения' });
  await run('prod', prod, '4. На основе тренда', { kind: 'trend', postId: pt });
  await run('prod', prod, '5. На основе конкурента', { kind: 'competitor', postId: pc });

  if (karinaPath && existsSync(karinaPath)) {
    // Приватный прогон: отдельная БД, авторские формулы из приватного пакета (если он есть), публичные тестовые формулы не подключаются.
    const kdb = await openDb('pglite:memory');
    await migrate(kdb); await syncPreliminary(kdb); await syncMethodology(kdb);
    const bundlePath = process.argv.find(a => a.endsWith('.json') && a.includes('methodology'));
    if (bundlePath && existsSync(bundlePath)) await loadBundle(kdb, JSON.parse(readFileSync(bundlePath, 'utf8')), { apply: true, actor: 'demo' });
    else await seedSampleFormulas(kdb);
    const ksvc = buildServices({ db: kdb, analyzer, adapter: null, trendsee: { ...defaultTrendseeConfig, mode: 'disabled' }, globalDailyCapMicro: 1e9, scriptProvider: new OfflineScriptProvider() });
    const { userId } = await importProducerProfile(kdb, readFileSync(karinaPath, 'utf8'), { tgId: 9_100_000_003, clientKey: 'karina', company: 'Тестовый профиль К.' });
    const k: User = { id: userId, tg_id: 9_100_000_003, chat_id: 9_100_000_003, plan: 'trial' };
    // Темы приватного профиля берутся из private/karina-topics.json (не коммитится): [{"label": "...", "idea": "..."}]; запись с "trend" — подпись трендового ролика.
    const topics: { label: string; idea?: string; trend?: string }[] = existsSync('private/karina-topics.json') ? JSON.parse(readFileSync('private/karina-topics.json', 'utf8')) : [];
    for (const t of topics) {
      if (t.trend) await run('karina', k, t.label, { kind: 'trend', postId: await seedPost(kdb, userId, 'trend', 5, t.trend, 'example_3') }, ksvc);
      else await run('karina', k, t.label, { kind: 'idea', idea: t.idea ?? '' }, ksvc);
    }
    await kdb.close();
  }

  const note = '> **Все сценарии получены тестовым (offline) провайдером по шаблонам. Это НЕ результат языковой модели и не проверка качества OpenAI.** Компании вымышленные, цифры и факты тестовые.\n';
  mkdirSync('docs', { recursive: true }); mkdirSync('private', { recursive: true });
  writeFileSync('docs/demo-scripts.md', `# Демонстрационные сценарии (строительство и производство)\n\n${note}\n## Строительная компания «СтройТест» (вымышленная)\n\n${out.build.join('\n')}\n## Производственная компания «МеталлТест» (вымышленная)\n\n${out.prod.join('\n')}`);
  if (out.karina.length) writeFileSync('private/karina-demos.md', `# ПРИВАТНО: сценарии для эталонного профиля\n\n${note}\n${out.karina.join('\n')}`);
  console.log(JSON.stringify({ build: out.build.length, prod: out.prod.length, karina: out.karina.length }));
  await db.close();
}
main().catch(e => { console.error(e); process.exit(1); });
