import type { Lore } from '../lore/types.js';
import { confirmed } from '../lore/lore.js';
import type { ScriptDoc } from './types.js';
import { countWords, stripMarkers, type Violation } from './validate.js';

export const CRITERIA = ['formula', 'positioning', 'naturalness', 'hook', 'facts', 'duration', 'cta', 'no_foreign_facts', 'no_copy'] as const;
export type Criterion = (typeof CRITERIA)[number];
export const CRITERIA_TITLES: Record<Criterion, string> = {
  formula: 'Соответствие формуле', positioning: 'Соответствие позиционированию', naturalness: 'Естественность речи', hook: 'Сила хука',
  facts: 'Фактическая достоверность', duration: 'Длительность', cta: 'Корректность CTA', no_foreign_facts: 'Нет чужих фактов', no_copy: 'Нет дословного копирования',
};
export interface Score { score: number | null; method: 'rule' | 'heuristic' | 'human'; note?: string }
export type Scores = Record<Criterion, Score>;

const has = (v: Violation[], ...codes: string[]) => v.some(x => codes.includes(x.code));
const stems = (t: string) => new Set(t.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(w => w.length >= 5).map(w => w.slice(0, 5)));

/**
 * Автоматическая оценка. «rule» — проверяемые правила; «heuristic» — грубые эвристики, которые НЕ заменяют оценку человека
 * (естественность, сила хука и соответствие позиционированию окончательно оценивает редактор).
 */
export function autoScores(doc: ScriptDoc, violations: Violation[], lore: Lore): Scores {
  const text = stripMarkers(doc.teleprompter);
  const sentences = text.split(/(?<=[.!?…])\s+/).filter(Boolean);
  const avg = sentences.length ? countWords(text) / sentences.length : 99;
  const cliche = violations.filter(v => v.code === 'cliche').length;
  const nat = Math.max(1, (avg <= 12 ? 5 : avg <= 16 ? 4 : avg <= 20 ? 3 : 2) - Math.min(2, cliche));
  const hookWords = countWords(doc.hook);
  const hook = has(violations, 'greeting') ? 1 : Math.min(5, 3 + (/\d|\?|«|»/.test(doc.hook) ? 1 : 0) + (hookWords <= 16 ? 1 : 0) - (hookWords > 22 ? 2 : 0));
  const pos = [...(lore.fields.positioning ?? []), ...(lore.fields.differentiator ?? [])].filter(i => i.status === 'confirmed').map(i => i.text).join(' ');
  let posScore: number | null = null;
  if (pos) { const a = stems(pos), b = stems(doc.teleprompter + ' ' + doc.idea); const n = [...a].filter(x => b.has(x)).length; posScore = n >= 2 ? 5 : n === 1 ? 3 : 2; }
  const structureOk = doc.body.length >= 1 && Boolean(doc.hook) && Boolean(doc.finale.cta);
  const formulaOk = structureOk && !has(violations, 'duration');
  const inDuration = !has(violations, 'duration');
  const dev = violations.find(v => v.code === 'duration');
  return {
    formula: { score: formulaOk ? 5 : structureOk ? 3 : 1, method: 'rule', note: doc.formulaStatus === 'approved' ? 'утверждённая формула' : 'проверка структуры и объёма' },
    positioning: { score: posScore, method: 'heuristic', note: pos ? 'пересечение слов с позиционированием' : 'позиционирование не заполнено — оценить нельзя' },
    naturalness: { score: nat, method: 'heuristic', note: `средняя длина фразы ${avg.toFixed(1)} слова` },
    hook: { score: hook, method: 'heuristic', note: `${hookWords} слов в хуке` },
    facts: { score: has(violations, 'invented_number', 'unverified_claim', 'danger', 'promise') ? 1 : 5, method: 'rule', note: violations.filter(v => ['invented_number', 'unverified_claim', 'danger', 'promise'].includes(v.code)).map(v => v.message).join(' ') || (doc.missingFacts.length ? `есть незаполненные маркеры: ${doc.missingFacts.length}` : undefined) },
    duration: { score: inDuration ? 5 : 2, method: 'rule', note: dev?.message ?? `≈${doc.durationSec} с, ${doc.words} слов` },
    cta: { score: has(violations, 'unconfirmed_offer', 'unconfirmed_codeword') ? 1 : doc.finale.cta ? 5 : 2, method: 'rule' },
    no_foreign_facts: { score: has(violations, 'foreign_lore_leak', 'foreign_company') ? 1 : 5, method: 'rule' },
    no_copy: { score: has(violations, 'copy') ? 1 : 5, method: 'rule' },
  };
}
export const bannedInLore = (lore: Lore) => confirmed(lore, 'bannedPhrases');
export const summarize = (s: Scores) => {
  const vals = CRITERIA.map(c => s[c].score).filter((x): x is number => x !== null);
  return vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
};
