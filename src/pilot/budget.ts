import { scriptCostUsd } from '../economics.js';

/** План расходов реального теста OpenAI с жёстким потолком. Все цены — параметры: цену «качественной» модели нужно взять из актуального прайса. */
export interface ModelPrice { inUsd: number; outUsd: number }
export interface PilotBudgetParams {
  ceilingUsd: number; economical: ModelPrice; quality: ModelPrice;
  /** Верхняя оценка токенов (как в резервировании бюджета): генерация и анализ сайта. */
  gen: { inTok: number; outTok: number }; site: { inTok: number; outTok: number }; refine: { inTok: number; outTok: number };
  siteAnalyses: number; compareCases: number; extraGenerations: number; refinements: number; repairShare: number;
}
export const defaultPilotBudget: PilotBudgetParams = {
  ceilingUsd: 1, economical: { inUsd: 0.4, outUsd: 1.6 }, quality: { inUsd: 2.5, outUsd: 10 },
  gen: { inTok: 3800, outTok: 2600 }, site: { inTok: 13500, outTok: 1600 }, refine: { inTok: 3000, outTok: 1800 },
  siteAnalyses: 5, compareCases: 12, extraGenerations: 8, refinements: 8, repairShare: 0.2,
};
const cost = (m: ModelPrice, t: { inTok: number; outTok: number }) => (t.inTok * m.inUsd + t.outTok * m.outUsd) / 1e6;

export interface BudgetLine { stage: string; calls: number; unitUsd: number; maxUsd: number }
export function pilotBudget(p: PilotBudgetParams = defaultPilotBudget) {
  const lines: BudgetLine[] = [
    { stage: 'A. Анализ сайтов (экономичная модель)', calls: p.siteAnalyses, unitUsd: cost(p.economical, p.site), maxUsd: 0 },
    { stage: 'B. Сравнение моделей: экономичная', calls: p.compareCases, unitUsd: cost(p.economical, p.gen), maxUsd: 0 },
    { stage: 'B. Сравнение моделей: качественная', calls: p.compareCases, unitUsd: cost(p.quality, p.gen), maxUsd: 0 },
    { stage: 'C. Остальные генерации (экономичная)', calls: p.extraGenerations, unitUsd: cost(p.economical, p.gen), maxUsd: 0 },
    { stage: 'C. Переработки (экономичная)', calls: p.refinements, unitUsd: cost(p.economical, p.refine), maxUsd: 0 },
    { stage: 'D. Возможные исправления после автопроверки', calls: Math.ceil((p.compareCases * 2 + p.extraGenerations) * p.repairShare), unitUsd: cost(p.economical, p.gen), maxUsd: 0 },
  ];
  for (const l of lines) l.maxUsd = l.calls * l.unitUsd;
  const total = lines.reduce((a, l) => a + l.maxUsd, 0);
  return { lines, totalMaxUsd: total, ceilingUsd: p.ceilingUsd, fits: total <= p.ceilingUsd, headroomUsd: p.ceilingUsd - total, typicalScriptUsd: scriptCostUsd({ inTokens: 3500, outTokens: 1800, priceInUsd: p.economical.inUsd, priceOutUsd: p.economical.outUsd }) };
}
export function budgetTable(p: PilotBudgetParams = defaultPilotBudget): string {
  const b = pilotBudget(p);
  const f = (x: number) => `$${x.toFixed(4)}`;
  return ['| Этап | Вызовов | Макс. за вызов | Макс. итого |', '|---|---|---|---|', ...b.lines.map(l => `| ${l.stage} | ${l.calls} | ${f(l.unitUsd)} | ${f(l.maxUsd)} |`),
    `| **Итого (верхняя оценка)** | | | **${f(b.totalMaxUsd)}** из потолка ${f(b.ceilingUsd)} (${b.fits ? 'укладывается' : 'НЕ укладывается'}) |`].join('\n');
}
