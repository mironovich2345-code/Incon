/** Инструменты закрытого пилота без платных вызовов: прогон 20 заданий тестовым провайдером, расчёт бюджета и план сравнения моделей (dry-run). Реальное сравнение — только с --owner-approved. */
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { buildServices } from '../app.js';
import { openDb } from '../db.js';
import { loadBundle, syncMethodology } from '../methodology/bundle.js';
import { seedSampleFormulas } from '../methodology/sample.js';
import { migrate } from '../migrations.js';
import { OfflineScriptProvider } from '../scripts/offline.js';
import { syncPreliminary } from '../scripts/library.js';
import { budgetTable, defaultPilotBudget, pilotBudget } from '../pilot/budget.js';
import { CASES, seedCases } from '../pilot/cases.js';
import { comparisonMarkdown, editorSheet, runComparison } from '../pilot/compare.js';
import { defaultTrendseeConfig } from '../trendsee/service.js';

const [cmd = 'help', ...args] = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const num = (v: string | undefined) => (v === undefined || v === '' ? NaN : Number(v));

async function env(provider: ConstructorParameters<typeof Object> | null = null) {
  void provider;
  const db = await openDb('pglite:memory');
  await migrate(db); await syncPreliminary(db); await syncMethodology(db);
  const bundle = opt('bundle');
  if (bundle && existsSync(bundle)) await loadBundle(db, JSON.parse(readFileSync(bundle, 'utf8')), { apply: true, actor: 'pilot-cli' }); else await seedSampleFormulas(db);
  const analyzer = { providerName: 'none', estimateMicro: () => 0, analyze: async () => { throw new Error('не используется'); } };
  const services = buildServices({ db, analyzer, adapter: null, trendsee: { ...defaultTrendseeConfig, mode: 'disabled' }, globalDailyCapMicro: 1e12, scriptProvider: new OfflineScriptProvider() });
  return { db, services };
}

async function main() {
  if (cmd === 'cost') {
    const p = { ...defaultPilotBudget, quality: { inUsd: num(process.env.OPENAI_QUALITY_PRICE_IN_USD_PER_MTOK) || defaultPilotBudget.quality.inUsd, outUsd: num(process.env.OPENAI_QUALITY_PRICE_OUT_USD_PER_MTOK) || defaultPilotBudget.quality.outUsd } };
    console.log(budgetTable(p)); console.log(`\nЦена качественной модели: $${p.quality.inUsd}/$${p.quality.outUsd} за 1 млн токенов (${process.env.OPENAI_QUALITY_PRICE_IN_USD_PER_MTOK ? 'из окружения' : 'ПРИМЕРНОЕ значение, не подтверждено'}).`);
    process.exit(pilotBudget(p).fits ? 0 : 1);
  } else if (cmd === 'cases') {
    const { db, services } = await env();
    const { users, requests } = await seedCases(db);
    const lines = ['| № | Группа | Клиент | Задание | Результат | Формула | Готовность | Тех. проверки | Флаги редактора |', '|---|---|---|---|---|---|---|---|---|'];
    for (const c of CASES) {
      const user = users[c.client]; const req = requests.get(c.id)!;
      let res = await services.scripts.generate(user, req);
      if (res.kind === 'needs_info') res = await services.scripts.generate(user, { ...req, skipQuestions: true });
      if (res.kind !== 'ok') { lines.push(`| ${c.id} | ${c.group} | ${c.client} | ${c.title} | ${res.kind} | | | | |`); continue; }
      const ev = (await services.scripts.evaluate(user, res.scriptId))!;
      lines.push(`| ${c.id} | ${c.group} | ${c.client} | ${c.title} | ok | ${res.doc.formulaTitle} | ${res.doc.readiness} | ${ev.technical.pass ? 'да' : 'нет: ' + Object.entries(ev.technical.checks).filter(([, v]) => !v.pass).map(([k]) => k).join(', ')} | ${ev.editorial.flags.length} |`);
    }
    console.log(lines.join('\n')); await db.close();
  } else if (cmd === 'compare') {
    const { db, services } = await env();
    const A = { label: 'Экономичная', model: process.env.OPENAI_MODEL ?? 'gpt-4.1-mini', price: { inUsd: num(process.env.OPENAI_PRICE_IN_USD_PER_MTOK), outUsd: num(process.env.OPENAI_PRICE_OUT_USD_PER_MTOK) } };
    const B = { label: 'Качественная', model: process.env.OPENAI_MODEL_QUALITY ?? '', price: { inUsd: num(process.env.OPENAI_QUALITY_PRICE_IN_USD_PER_MTOK), outUsd: num(process.env.OPENAI_QUALITY_PRICE_OUT_USD_PER_MTOK) } };
    if (!B.model) throw new Error('Задайте OPENAI_MODEL_QUALITY и цены OPENAI_QUALITY_PRICE_*.');
    const ceilingUsd = num(opt('ceiling-usd')) || 1;
    const rep = await runComparison({ db, services, candidates: [A, B], ceilingMicro: Math.round(ceilingUsd * 1e6), dryRun: !flag('run'), ownerApproved: flag('owner-approved'), apiKey: process.env.OPENAI_API_KEY,
      caseIds: opt('cases')?.split(',').map(Number) });
    mkdirSync('private/compare', { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    writeFileSync(`private/compare/${stamp}.json`, JSON.stringify(rep, null, 2)); writeFileSync(`private/compare/${stamp}.md`, comparisonMarkdown(rep)); writeFileSync(`private/compare/${stamp}-sheet.csv`, editorSheet(rep));
    console.log(comparisonMarkdown(rep)); console.log(`\nФайлы: private/compare/${stamp}.*`);
    await db.close();
  } else console.log('Команды: cost | cases [--bundle файл] | compare [--run --owner-approved] [--ceiling-usd 1] [--cases 1,2,3]  (по умолчанию compare — план без вызовов)');
}
main().catch(e => { console.error(String(e instanceof Error ? e.message : e).slice(0, 300)); process.exit(1); });
