import { findNiche, subTitle } from '../niches.js';
import type { Profile } from '../store.js';

export type CategoryId = 'homes' | 'repair' | 'production' | 'materials' | 'engineering';
export const CATEGORY_TITLES: Record<CategoryId, string> = {
  homes: 'Строительство домов', repair: 'Ремонт и отделка', production: 'Производство',
  materials: 'Строительные материалы', engineering: 'Инженерные системы',
};
const SUB_CATEGORY: Record<string, CategoryId> = {
  houses: 'homes', frame: 'homes', design: 'homes', repair: 'repair', roof: 'repair', engineering: 'engineering',
  furniture: 'production', metal: 'production', windows: 'production', concrete: 'production', wood: 'production', materials: 'materials',
};
/** Базовые запросы по поднишам: фиксированные и общие для всех клиентов, чтобы кеш работал. */
const SUB_QUERY: Record<string, string> = {
  houses: 'строительство частных домов', frame: 'каркасные дома и бани', repair: 'ремонт и отделка квартир', roof: 'кровля и фасады дома',
  engineering: 'инженерные системы дома отопление водоснабжение', design: 'проектирование и архитектура домов',
  furniture: 'производство мебели на заказ', metal: 'металлоконструкции изготовление и монтаж', windows: 'производство окон и дверей',
  concrete: 'бетон и железобетонные изделия производство', wood: 'деревообработка и столярное производство', materials: 'строительные материалы',
};
const CATEGORY_QUERY: Record<CategoryId, string> = {
  homes: 'как строят дом', repair: 'ремонт и отделка', production: 'производство цех на заказ',
  materials: 'строительные материалы обзор', engineering: 'инженерные системы монтаж',
};

export const normalizeQuery = (q: string) => q.toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9\s]+/g, ' ').replace(/\s+/g, ' ').trim();

export function categoryOf(p: Pick<Profile, 'niche' | 'subniche'>): CategoryId {
  return SUB_CATEGORY[p.subniche ?? ''] ?? (p.niche === 'prod' ? 'production' : 'homes');
}
/** Не более двух общих запросов на профиль. Свободный текст пользователя в запросы к провайдеру не попадает. */
export function queriesFor(p: Pick<Profile, 'niche' | 'subniche'>): string[] {
  const cat = categoryOf(p);
  const list = [SUB_QUERY[p.subniche ?? ''], CATEGORY_QUERY[cat]].filter((q): q is string => Boolean(q));
  return [...new Set(list.map(normalizeQuery))];
}

const STOP = new Set(['под', 'ключ', 'для', 'или', 'при', 'как', 'что', 'это', 'наш', 'ваш', 'также', 'более']);
const stem = (w: string) => w.slice(0, 5);
export function profileKeywords(p: Profile): string[] {
  const sub = p.subniche?.startsWith('custom:') ? p.subniche.slice(7) : subTitle(p.niche ?? undefined, p.subniche ?? undefined) ?? '';
  const source = [sub, ...p.knowledge.facts.filter(f => f.category === 'services' || f.category === 'products').map(f => f.text), p.description ?? '', p.goals ?? ''];
  const words = source.join(' ').toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(w => w.length >= 4 && !STOP.has(w));
  return [...new Set(words)].slice(0, 30);
}

export interface Scored { score: number; matched: string[] }
export function relevance(p: Profile, caption: string, views: number | null): Scored {
  const text = caption.toLowerCase().replace(/ё/g, 'е');
  const matched = profileKeywords(p).filter(w => text.includes(stem(w)));
  const unique = [...new Map(matched.map(w => [stem(w), w])).values()];
  return { score: unique.length * 3 + (views ? Math.log10(views + 1) : 0), matched: unique.slice(0, 4) };
}

export function relevanceText(p: Profile, matched: string[], query?: string | null): string {
  const niche = findNiche(p.niche ?? undefined)?.title.replace(/^\S+\s/, '') ?? '';
  const sub = p.subniche?.startsWith('custom:') ? p.subniche.slice(7) : subTitle(p.niche ?? undefined, p.subniche ?? undefined) ?? '';
  const parts = [matched.length ? `Совпадает с вашим профилем (${niche} · ${sub}): ${matched.join(', ')}.` : `Найден по теме вашей ниши (${niche} · ${sub}); прямых совпадений со словами вашего профиля нет.`];
  if (p.goals) parts.push(`Ваша цель контента: ${p.goals.toLowerCase()}.`);
  return parts.join(' ');
}

/** Гипотеза — предположение по тексту подписи, а не установленная причина популярности. */
export function hypothesis(caption: string | null): string {
  const t = (caption ?? '').toLowerCase();
  const rules: [RegExp, string][] = [
    [/сколько стоит|цен|стоимост|дорого|расч[её]т/, 'тема цены и честного расчёта обычно интересна заказчикам'],
    [/ошибк|не делайте|что скрывают|почему/, 'интрига или предупреждение об ошибках привлекают внимание в начале ролика'],
    [/до и после|было|стало|результат/, 'наглядное сравнение «до/после»'],
    [/за \d+ (дн|час|мин)|за день|быстро|\d+ дня/, 'конкретный срок делает обещание понятным'],
    [/экскурс|как мы делаем|процесс|закулис|внутри/, 'показ процесса изнутри вызывает доверие'],
    [/\?|вопрос/, 'вопрос в заголовке вовлекает зрителя'],
    [/сравнил|vs|лучше/, 'сравнение вариантов помогает принять решение'],
  ];
  const hit = rules.find(([re]) => re.test(t));
  return hit ? `Гипотеза (не проверена): ${hit[1]}. Реальную причину популярности мы не знаем.` : 'Гипотеза не сформирована: по подписи недостаточно данных.';
}
