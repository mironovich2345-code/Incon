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
/**
 * Общие запросы по поднишам: фиксированные и одинаковые для всех клиентов (общий кеш, без персональных данных). Формулировки — живая лексика
 * ниши, а не названия категорий. Услуги конкретной компании учитываются при ранжировании и фильтрации, а не в платных запросах.
 */
const SUB_QUERY: Record<string, string> = {
  houses: 'строительство частных домов под ключ', frame: 'каркасный дом строительство баня', repair: 'ремонт квартиры под ключ отделка', roof: 'монтаж кровли и фасад дома',
  engineering: 'отопление водоснабжение электрика в частном доме', design: 'проект дома архитектура планировка', furniture: 'мебель на заказ изготовление кухни шкафы',
  metal: 'металлоконструкции изготовление сварка металл', windows: 'пластиковые окна двери установка производство', concrete: 'бетон железобетонные изделия завод производство',
  wood: 'столярная мастерская деревообработка изделия из дерева', materials: 'строительные материалы обзор выбор',
};
const CATEGORY_QUERY: Record<CategoryId, string> = {
  homes: 'как строят дом этапы стройки', repair: 'ремонт и отделка помещений', production: 'производство цех изготовление на заказ',
  materials: 'строительные материалы обзор сравнение', engineering: 'инженерные системы монтаж отопление вентиляция',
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

// ---------- релевантность найденных публикаций ----------
/** Лексика категорий: префиксы (≥4 букв) и точные короткие слова. Нужна, чтобы не показывать публикации не по теме ради заполнения подборки. */
const VOCAB: Record<CategoryId, { prefixes: string[]; exact: string[] }> = {
  homes: { prefixes: ['строител', 'строит', 'стройк', 'каркас', 'фундамент', 'кровл', 'коттедж', 'застрой', 'бригад', 'участок', 'отделк', 'брус', 'газобетон', 'ипотек', 'проект'], exact: ['дом', 'дома', 'доме', 'домов', 'баня', 'бани', 'бане', 'стен', 'стена'] },
  repair: { prefixes: ['ремонт', 'отделк', 'плитк', 'штукатур', 'обои', 'потол', 'ламинат', 'стяжк', 'сантехник', 'демонтаж', 'перепланир', 'квартир', 'дизайн', 'интерьер'], exact: ['пол', 'полы', 'кухня', 'кухни'] },
  production: { prefixes: ['производств', 'изготовл', 'станок', 'станк', 'завод', 'заготовк', 'свар', 'металл', 'мебел', 'раскро', 'сборк', 'лазер', 'чпу', 'оборудован', 'деталь', 'детал'], exact: ['цех', 'цеха', 'цеху', 'заказ'] },
  materials: { prefixes: ['материал', 'кирпич', 'бетон', 'газоблок', 'пеноблок', 'утеплител', 'цемент', 'гипсокартон', 'фасад', 'плитк', 'доск', 'пиломатериал'], exact: [] },
  engineering: { prefixes: ['отоплен', 'водоснабж', 'электрик', 'вентиляц', 'канализац', 'котел', 'котёл', 'насос', 'скважин', 'септик', 'теплый', 'тёплый', 'кондиционер'], exact: [] },
};
const tokens = (t: string) => t.toLowerCase().replace(/ё/g, 'е').split(/[^a-zа-я0-9]+/).filter(Boolean);
export interface Relevance { ok: boolean; matched: string[]; reason: 'keywords' | 'verified' | 'no_text' | 'off_topic' }
export function judgeRelevance(profile: Profile, post: { caption?: string | null; transcript?: string | null; context_status?: string | null }): Relevance {
  const text = `${post.caption ?? ''} ${post.transcript ?? ''}`.trim();
  const toks = tokens(text);
  const cat = VOCAB[categoryOf(profile)];
  const own = profileKeywords(profile).map(w => w.replace(/ё/g, 'е').slice(0, 5));
  const matched = new Set<string>();
  for (const t of toks) {
    for (const p of cat.prefixes) if (t.startsWith(p.replace(/ё/g, 'е'))) matched.add(p);
    if (cat.exact.includes(t)) matched.add(t);
    for (const k of own) if (k.length >= 4 && t.startsWith(k)) matched.add(k);
  }
  if (matched.size) return { ok: true, matched: [...matched].slice(0, 5), reason: 'keywords' };
  // «verified» от провайдера — лексический сигнал совпадения с запросом: допускаем, только если у публикации есть хоть какой-то текст.
  if (post.context_status === 'verified' && text) return { ok: true, matched: [], reason: 'verified' };
  return { ok: false, matched: [], reason: text ? 'off_topic' : 'no_text' };
}

/** Запрос для расширенного AI-поиска: лексика ниши + реальные услуги компании (без названия компании и персональных данных), до 300 символов. */
export function aiQueryFor(p: Profile): string {
  const base = SUB_QUERY[p.subniche ?? ''] ?? CATEGORY_QUERY[categoryOf(p)];
  const services = p.knowledge.facts.filter(f => f.category === 'services' || f.category === 'products').map(f => f.text.replace(/[^\p{L}\p{N}\s-]/gu, ' ').replace(/\s+/g, ' ').trim()).filter(t => t.length >= 4 && t.length <= 60).slice(0, 2);
  return normalizeQuery([base, ...services].join(' ')).slice(0, 300);
}
