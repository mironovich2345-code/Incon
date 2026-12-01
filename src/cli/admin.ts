/** Административный инструмент: импорт формул и методологии, сверка неопределённых операций. Требует прямого доступа к БД (DATABASE_URL). */
import { readFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { openDb } from '../db.js';
import { migrate } from '../migrations.js';
import { importFormulas, parseFormulasJson, parseFormulasMarkdown, setFormulaStatus, syncPreliminary } from '../scripts/library.js';
import { importProducerProfile } from '../methodology/importProducer.js';
import { loadBundle, syncMethodology } from '../methodology/bundle.js';
import { resolveLedger } from '../costs.js';
import { registerSecrets } from '../log.js';
import { exportPilot } from '../pilot/export.js';
import { loadConfig } from '../config.js';
import { createAdapter, trendseeConfig } from '../app.js';
import { TrendseeService } from '../trendsee/service.js';
import { formatStatus } from '../trendsee/status.js';
import { writeFileSync, mkdirSync } from 'node:fs';

const [cmd, ...args] = process.argv.slice(2);
const flag = (n: string) => args.includes(`--${n}`);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const actor = `cli:${userInfo().username}`;

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error('Нужен DATABASE_URL.');
  registerSecrets([url]);
  const db = await openDb(url);
  try {
    await migrate(db); await syncPreliminary(db); await syncMethodology(db);
    if (cmd === 'formulas:import') {
      const file = args.find(a => !a.startsWith('--')); if (!file) throw new Error('Укажите файл .json или .md');
      const text = readFileSync(file, 'utf8');
      const items = file.endsWith('.md') ? parseFormulasMarkdown(text) : parseFormulasJson(text);
      const r = await importFormulas(db, items, { apply: flag('apply'), approve: flag('approve'), actor });
      console.log(JSON.stringify({ mode: flag('apply') ? 'apply' : 'dry-run', valid: r.ok.map(f => `${f.id}@${f.version}:${f.status}`), errors: r.errors, written: r.written }, null, 2));
      if (r.errors.length) process.exitCode = 1;
    } else if (cmd === 'formulas:status') {
      const [id, version, status] = args; await setFormulaStatus(db, id, version, status as 'approved', actor); console.log('ok');
    } else if (cmd === 'formulas:list') {
      console.table(await db.query('SELECT id, version, status, source FROM script_formulas ORDER BY id, version'));
    } else if (cmd === 'methodology:load') {
      const file = args.find(a => !a.startsWith('--')); if (!file) throw new Error('Укажите файл пакета методологии (.json).');
      const r = await loadBundle(db, JSON.parse(readFileSync(file, 'utf8')), { apply: flag('apply'), actor });
      console.log(JSON.stringify({ mode: flag('apply') ? 'apply' : 'dry-run', ...r }, null, 2)); if (r.errors.length) process.exitCode = 1;
    } else if (cmd === 'producer:import') {
      const file = args.find(a => !a.startsWith('--')); if (!file) throw new Error('Укажите путь к документу продюсера.');
      const r = await importProducerProfile(db, readFileSync(file, 'utf8'), { tgId: Number(opt('tg-id') ?? -1), clientKey: opt('key') ?? 'test-client', company: opt('company') ?? 'Тестовый профиль' });
      console.log(JSON.stringify({ userId: r.userId, hooks: r.doc.lore.hookBank.length, references: r.doc.referenceScripts.length, prompts: r.doc.prompts.length, magnets: r.doc.magnets.length, note: 'материалы приватные, лид-магниты не подтверждены' }));
    } else if (cmd === 'trendsee:diagnose') {
      // Выполняется там, где заданы TRENDSEE_* (например, `railway run`): бесплатный GET /v1/account, платных вызовов нет.
      const cfg = loadConfig(); const tc = trendseeConfig(cfg);
      const svc = new TrendseeService(db, createAdapter({ mode: tc.mode, base: cfg.TRENDSEE_API_BASE, key: cfg.TRENDSEE_API_KEY }), tc);
      console.log(formatStatus(await svc.status()));
    } else if (cmd === 'export:pilot') {
      const out = opt('out'); const data = await exportPilot(db, { includeComments: flag('comments'), includeTexts: flag('texts') });
      if (out) { mkdirSync(out.includes('/') ? out.slice(0, out.lastIndexOf('/')) : '.', { recursive: true }); writeFileSync(out, JSON.stringify(data, null, 2)); console.log(`Записано: ${out} (${data.counts.versions} версий, оценок: ${data.counts.reviewed})`); }
      else console.log(JSON.stringify(data, null, 2));
    } else if (cmd === 'pilot:add' || cmd === 'pilot:remove' || cmd === 'pilot:list') {
      if (cmd === 'pilot:list') console.table(await db.query('SELECT tg_id::float8 AS tg_id, note, added_at FROM pilot_users ORDER BY added_at'));
      else if (cmd === 'pilot:add') { await db.query('INSERT INTO pilot_users (tg_id, note) VALUES ($1,$2) ON CONFLICT (tg_id) DO UPDATE SET note = EXCLUDED.note', [Number(args[0]), args[1] ?? null]); console.log('ok'); }
      else { await db.query('DELETE FROM pilot_users WHERE tg_id = $1', [Number(args[0])]); console.log('ok'); }
    } else if (cmd === 'reconcile:list') {
      console.table(await db.query("SELECT id, op, status, credits_quoted, cache_key, created_at FROM trendsee_ops WHERE status IN ('reserved','unconfirmed') ORDER BY id"));
      console.table(await db.query("SELECT id, action, provider, status, est_cost_micro, user_id, created_at FROM usage_ledger WHERE status IN ('reserved','unconfirmed') ORDER BY id"));
    } else if (cmd === 'reconcile:ledger') {
      await resolveLedger(db, Number(args[0]), args[1] as 'done' | 'failed', Number(args[2] ?? 0)); console.log('ok');
    } else if (cmd === 'reconcile:op') {
      await db.query("UPDATE trendsee_ops SET status = $2, credits = $3 WHERE id = $1 AND status IN ('reserved','unconfirmed')", [Number(args[0]), args[1], Number(args[2] ?? 0)]); console.log('ok');
    } else console.log('Команды: trendsee:diagnose | export:pilot [--out файл] [--comments] [--texts] | pilot:add <id> [заметка] | pilot:remove <id> | pilot:list | methodology:load <пакет.json> [--apply] | formulas:import <файл> [--apply] [--approve] | formulas:status <id> <версия> approved|archived|draft | formulas:list | producer:import <файл> --tg-id N --key K | reconcile:list | reconcile:ledger <id> done|failed [микро-USD] | reconcile:op <id> done|failed [кредиты]');
  } finally { await db.close(); }
}
main().catch(e => { console.error(String(e instanceof Error ? e.message : e).slice(0, 300)); process.exit(1); });
