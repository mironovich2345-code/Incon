import type { Lore } from '../lore/types.js';
import type { ScriptDoc } from './types.js';
import { countWords, stripMarkers, type Violation } from './validate.js';

/**
 * Оценка разделена на два независимых уровня.
 *  1) ТЕХНИЧЕСКИЕ проверки (структура, факты, ограничения, длительность, CTA, чужие данные, копирование, завершённость) — детерминированные правила: прошло/не прошло.
 *  2) РЕДАКТОРСКИЕ критерии (хук, естественность, соответствие методологии, соответствие компании, конкретика, оригинальность, пригодность к съёмке, удержание)
 *     автоматически НЕ оцениваются: машина лишь выставляет предупреждающие флаги-эвристики. Оценку 1–5 ставит человек.
 * Прохождение технических проверок не подтверждает редакторское качество.
 */
export const TECHNICAL = ['structure', 'facts', 'restrictions', 'duration', 'cta', 'foreign_facts', 'copy', 'completeness'] as const;
export const EDITORIAL = ['hook', 'naturalness', 'methodology', 'company_fit', 'specificity', 'originality', 'shootability', 'retention'] as const;
export type TechCheck = (typeof TECHNICAL)[number];
export type EditorialCriterion = (typeof EDITORIAL)[number];
export const TECH_TITLES: Record<TechCheck, string> = { structure: 'Структура', facts: 'Факты', restrictions: 'Ограничения клиента и безопасность', duration: 'Длительность', cta: 'CTA и обещания', foreign_facts: 'Чужие данные', copy: 'Копирование', completeness: 'Заполненность' };
export const EDITORIAL_TITLES: Record<EditorialCriterion, string> = { hook: 'Сила хука', naturalness: 'Естественность речи', methodology: 'Соответствие методологии', company_fit: 'Соответствие компании', specificity: 'Конкретика', originality: 'Оригинальность', shootability: 'Пригодность для съёмки', retention: 'Удержание внимания' };

export interface TechnicalResult { checks: Record<TechCheck, { pass: boolean; note?: string }>; pass: boolean }
export interface EditorialFlag { criterion: EditorialCriterion; note: string }
export interface Evaluation { technical: TechnicalResult; editorial: { status: 'pending_editor'; flags: EditorialFlag[] } }

const codes = (v: Violation[], ...c: string[]) => v.filter(x => c.includes(x.code));
const TEMPLATE_PHRASES = ['знаем, с чем сталкиваются', 'без спешки', 'это нормально', 'вот и всё по теме', 'меня часто спрашивают', 'общий принцип такой', 'готовых ответов на все случаи', 'давайте разберёмся', 'скрывают', 'в первую очередь'];
const GENERIC_OPENERS = /^(меня часто спрашивают|сегодня|в этом видео|вот и всё|вопрос недели)/i;
const stems = (t: string) => new Set(t.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(w => w.length >= 5).map(w => w.slice(0, 5)));
const norm = (t: string) => t.toLowerCase().replace(/ё/g, 'е');

export function evaluateDoc(doc: ScriptDoc, violations: Violation[], lore: Lore, services: string[] = []): Evaluation {
  const t = (c: string[], ok: (v: Violation) => string = v => v.message) => { const hit = codes(violations, ...c); return { pass: !hit.length, note: hit.length ? hit.map(ok).join(' ') : undefined }; };
  const structureOk = Boolean(doc.hook && doc.body.length >= 1 && doc.finale.say && doc.finale.cta);
  const checks: Record<TechCheck, { pass: boolean; note?: string }> = {
    structure: { pass: structureOk, note: structureOk ? undefined : 'нет хука, тела или финала с CTA' },
    facts: t(['invented_number', 'unverified_claim', 'promise']),
    restrictions: t(['danger', 'banned_phrase', 'injection_echo']),
    duration: t(['duration']),
    cta: t(['unconfirmed_offer', 'unconfirmed_codeword']),
    foreign_facts: t(['foreign_lore_leak', 'foreign_company']),
    copy: t(['copy']),
    completeness: { pass: !doc.unfilled?.length, note: doc.unfilled?.length ? `не заполнено: ${doc.unfilled.length}` : undefined },
  };
  const technical = { checks, pass: Object.values(checks).every(c => c.pass) };

  const text = stripMarkers(doc.teleprompter); const low = norm(text);
  const flags: EditorialFlag[] = [];
  const flag = (criterion: EditorialCriterion, note: string) => flags.push({ criterion, note });
  const sentences = text.split(/(?<=[.!?…])\s+/).filter(Boolean);
  const avg = sentences.length ? countWords(text) / sentences.length : 99;
  const hits = TEMPLATE_PHRASES.filter(p => low.includes(p));
  if (hits.length) flag('naturalness', `шаблонные обороты: ${hits.slice(0, 3).map(h => `«${h}»`).join(', ')}`);
  if (codes(violations, 'cliche').length) flag('naturalness', 'канцелярские обороты');
  if (avg > 16) flag('naturalness', `длинные фразы (в среднем ${avg.toFixed(0)} слов)`);
  const dup = sentences.filter((s, i) => sentences.findIndex(x => norm(x) === norm(s)) !== i).length;
  const quoted = [...text.matchAll(/«([^»]{6,})»/g)].map(m => norm(m[1]));
  const topicRepeats = Math.max(0, ...quoted.map(q => quoted.filter(x => x === q).length));
  if (dup || topicRepeats >= 3) flag('originality', dup ? 'повторяющиеся фразы' : 'тема повторяется в тексте как цитата три и более раз');
  if (hits.length >= 2) flag('originality', 'выглядит шаблонно: несколько стандартных оборотов');
  const hookText = norm(doc.hook);
  if (codes(violations, 'greeting').length) flag('hook', 'начинается с приветствия');
  if (codes(violations, 'hook_long').length) flag('hook', 'слишком длинный');
  if (GENERIC_OPENERS.test(doc.hook.trim())) flag('hook', 'общий зачин без интриги');
  if (!/\d|\?|«|»|!/.test(hookText)) flag('hook', 'нет цифры, вопроса или конкретного образа');
  const loreStems = stems([...(lore.fields.positioning ?? []), ...(lore.fields.differentiator ?? []), ...(lore.fields.advantages ?? [])].map(i => i.text).concat(services).join(' '));
  const mine = stems(doc.teleprompter + ' ' + doc.idea);
  const overlap = [...loreStems].filter(x => mine.has(x)).length;
  if (loreStems.size && overlap < 2) flag('company_fit', 'в тексте почти нет услуг и позиционирования компании');
  if (!/\d/.test(text) && overlap < 3) flag('specificity', 'нет цифр и мало конкретики о компании');
  if (doc.body.filter(b => b.show?.trim()).length < Math.ceil(doc.body.length / 2)) flag('shootability', 'для многих блоков нет подсказки, что показывать');
  if (!doc.filming.length) flag('shootability', 'нет рекомендаций по съёмке');
  if (doc.formulaStatus === 'preliminary') flag('methodology', 'использована резервная формула, не авторская методология');
  if (doc.formulaId && (doc.timing?.words ?? [0, 0])[0] > doc.words) flag('methodology', 'объём ниже диапазона формулы');
  if (codes(violations, 'duration').length) flag('retention', 'объём не соответствует выбранной длительности');
  return { technical, editorial: { status: 'pending_editor', flags } };
}
