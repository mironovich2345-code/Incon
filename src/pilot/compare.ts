import { randomInt } from 'node:crypto';
import type { buildServices } from '../app.js';
import { EDITORIAL, EDITORIAL_TITLES } from '../scripts/evaluate.js';
import { OpenAiScriptProvider } from '../scripts/openai.js';
import type { ModelPrice } from './budget.js';
import { CASES, seedCases } from './cases.js';
import type { Db } from '../db.js';

/**
 * Стенд сравнения двух моделей на ОДИНАКОВЫХ входных данных. Платные вызовы — только с флагом ownerApproved и под жёстким потолком расходов.
 * Победитель автоматически НЕ выбирается: цена и скорость измеряются, качество оценивает редактор вслепую (метки A/B случайны для каждого задания).
 */
export interface Candidate { label: string; model: string; price: ModelPrice }
export interface CompareOptions { db: Db; services: ReturnType<typeof buildServices>; candidates: [Candidate, Candidate]; ceilingMicro: number; dryRun: boolean; ownerApproved?: boolean; apiKey?: string; fetchImpl?: typeof fetch; caseIds?: number[] }
export interface CompareRow { caseId: number; group: string; candidate: string; blind: 'A' | 'B'; status: 'ok' | 'skipped_ceiling' | 'skipped_questions' | 'error' | 'dry_run'; costMicro: number; estimateMicro: number; latencyMs: number; tokens: number; technicalPass: boolean | null; technicalFails: string[]; editorialFlags: string[]; readiness: string | null; words: number | null; text: string | null }

export async function runComparison(o: CompareOptions) {
  if (!o.dryRun && !o.ownerApproved) throw new Error('Платное сравнение запрещено без явного разрешения владельца (ownerApproved).');
  if (!o.dryRun && !o.apiKey) throw new Error('Нужен OPENAI_API_KEY.');
  for (const c of o.candidates) if (!(c.price.inUsd > 0 && c.price.outUsd > 0)) throw new Error(`Не задана цена модели ${c.model}: вызовы без известной цены запрещены.`);
  const { users, requests } = await seedCases(o.db);
  const providers = o.candidates.map(c => new OpenAiScriptProvider({ apiKey: o.apiKey ?? 'dry-run', model: c.model, priceInPerMTokUsd: c.price.inUsd, priceOutPerMTokUsd: c.price.outUsd, fetchImpl: o.fetchImpl }));
  const rows: CompareRow[] = []; const keys: Record<number, Record<string, 'A' | 'B'>> = {};
  let spent = 0; let stopped = false;
  const cases = CASES.filter(c => !o.caseIds || o.caseIds.includes(c.id));
  for (const c of cases) {
    const user = users[c.client]; const req = requests.get(c.id)!;
    const prep = await o.services.scripts.prepare(user, req);
    const flip = randomInt(2) === 1;
    keys[c.id] = { [o.candidates[0].label]: flip ? 'B' : 'A', [o.candidates[1].label]: flip ? 'A' : 'B' };
    if (prep.kind === 'input') continue;
    // Одинаковый вход: недостающие факты не домысливаются — задания с вопросами сравниваются как черновики с маркерами.
    const gin = o.services.scripts.generateInput(prep.P);
    for (const [i, cand] of o.candidates.entries()) {
      const provider = providers[i];
      const est = provider.estimateMicro('generate');
      const base = { caseId: c.id, group: c.group, candidate: cand.label, blind: keys[c.id][cand.label], estimateMicro: est, costMicro: 0, latencyMs: 0, tokens: 0, technicalPass: null, technicalFails: [], editorialFlags: [], readiness: null, words: null, text: null };
      if (o.dryRun) { rows.push({ ...base, status: 'dry_run' }); continue; }
      if (stopped || spent + est > o.ceilingMicro) { stopped = true; rows.push({ ...base, status: 'skipped_ceiling' }); continue; } // потолок проверяется ДО вызова по верхней оценке
      const t0 = Date.now();
      try {
        const r = await provider.generate(gin);
        spent += r.costMicro;
        const a = await o.services.scripts.assess(prep.P, r.script);
        rows.push({ ...base, status: 'ok', costMicro: r.costMicro, latencyMs: Date.now() - t0, tokens: r.units, technicalPass: a.evaluation.technical.pass,
          technicalFails: Object.entries(a.evaluation.technical.checks).filter(([, v]) => !v.pass).map(([k]) => k), editorialFlags: a.evaluation.editorial.flags.map(f => `${EDITORIAL_TITLES[f.criterion]}: ${f.note}`),
          readiness: a.doc.readiness, words: a.doc.words, text: a.doc.teleprompter });
      } catch (e) {
        // Неопределённый ответ не считаем нулевым: расход берётся по верхней оценке.
        const cost = (e as { costMicro?: number }).costMicro ?? est; spent += cost;
        rows.push({ ...base, status: 'error', costMicro: cost, latencyMs: Date.now() - t0 });
      }
    }
  }
  const per = o.candidates.map(c => { const r = rows.filter(x => x.candidate === c.label); const ok = r.filter(x => x.status === 'ok'); return {
    candidate: c.label, model: c.model, runs: r.length, ok: ok.length, costMicro: r.reduce((a, x) => a + x.costMicro, 0),
    avgLatencyMs: ok.length ? Math.round(ok.reduce((a, x) => a + x.latencyMs, 0) / ok.length) : null,
    technicalPassRate: ok.length ? ok.filter(x => x.technicalPass).length / ok.length : null, avgEditorialFlags: ok.length ? +(ok.reduce((a, x) => a + x.editorialFlags.length, 0) / ok.length).toFixed(2) : null,
    projectedMaxMicro: rows.filter(x => x.candidate === c.label).reduce((a, x) => a + x.estimateMicro, 0) }; });
  const projected = per.reduce((a, p) => a + p.projectedMaxMicro, 0);
  return { dryRun: o.dryRun, ceilingMicro: o.ceilingMicro, spentMicro: spent, projectedMaxMicro: projected, projectedFits: projected <= o.ceilingMicro, stoppedByCeiling: stopped, per, rows, keys,
    note: 'Победитель не определяется автоматически. Решение принимается по оценкам редактора (вслепую), цене и скорости вместе.' };
}

/** Лист для вслепую-оценки редактором: метки A/B, пустые столбцы 1–5. Какая модель за какой меткой — в отдельном ключе. */
export function editorSheet(rep: Awaited<ReturnType<typeof runComparison>>): string {
  const head = ['Задание', 'Вариант', ...EDITORIAL.map(c => EDITORIAL_TITLES[c]), 'Комментарий', 'Текст'];
  const esc = (s: string) => `"${s.replace(/"/g, '""')}"`;
  return [head.map(esc).join(','), ...[...rep.rows].filter(r => r.status === 'ok').sort((a, b) => a.caseId - b.caseId || a.blind.localeCompare(b.blind))
    .map(r => [String(r.caseId), r.blind, ...EDITORIAL.map(() => ''), '', r.text ?? ''].map(esc).join(','))].join('\n');
}
export function comparisonMarkdown(rep: Awaited<ReturnType<typeof runComparison>>): string {
  const usd = (m: number) => `$${(m / 1e6).toFixed(4)}`;
  return ['# Сравнение моделей', '', `Режим: ${rep.dryRun ? 'ПЛАН (без вызовов)' : 'реальные вызовы'}. Потолок: ${usd(rep.ceilingMicro)}; потрачено: ${usd(rep.spentMicro)}; верхняя оценка плана: ${usd(rep.projectedMaxMicro)} (${rep.projectedFits ? 'укладывается' : 'НЕ укладывается'}).`, '',
    '| Модель | Прогонов | Успешно | Стоимость | Ср. скорость, мс | Тех. проверки пройдены | Ср. число редакторских флагов |', '|---|---|---|---|---|---|---|',
    ...rep.per.map(p => `| ${p.candidate} (${p.model}) | ${p.runs} | ${p.ok} | ${usd(p.costMicro)} | ${p.avgLatencyMs ?? '—'} | ${p.technicalPassRate === null ? '—' : Math.round(p.technicalPassRate * 100) + '%'} | ${p.avgEditorialFlags ?? '—'} |`), '',
    '**Победитель не определяется автоматически.** Технические проверки не подтверждают редакторское качество; сила хука, естественность, методология, соответствие компании, конкретика, оригинальность и пригодность к съёмке оцениваются редактором вслепую по листу (`editorSheet`).'].join('\n');
}
