import type { Db } from '../db.js';
import { saveLore } from '../lore/lore.js';
import { emptyLore, type Lore, type LoreItem, type LoreTextKey, type Project } from '../lore/types.js';
import { emptyKnowledge, type Category } from '../site/types.js';
import { patchProfile, setDialog, upsertUser } from '../store.js';

export interface ClientSpec {
  tgId: number; company: string; niche: 'build' | 'prod'; subniche: string; region?: string; goals?: string; description?: string;
  facts?: Partial<Record<Category, string[]>>; fields?: Partial<Record<LoreTextKey, string[]>>; projects?: Project[];
  magnets?: { codeWord: string; name: string; description: string; confirmed: boolean }[]; hookBank?: string[]; gender?: 'f' | 'm';
}
const it = (text: string): LoreItem => ({ text, status: 'confirmed', source: 'user' });

/** Создаёт подтверждённый профиль для демонстрации и тестов. Только данные, переданные в spec. */
export async function seedClient(db: Db, c: ClientSpec) {
  const user = await upsertUser(db, { tgUserId: c.tgId, chatId: c.tgId, firstName: 'demo' });
  const k = emptyKnowledge();
  for (const [cat, list] of Object.entries(c.facts ?? {})) for (const t of list ?? []) k.facts.push({ category: cat as Category, text: t, source: 'user' });
  await patchProfile(db, user.id, { niche: c.niche, subniche: c.subniche, company_name: c.company, region: c.region ?? null, goals: c.goals ?? null, description: c.description ?? null, status: 'confirmed', site_status: 'skipped', knowledge: k });
  await setDialog(db, user.id, 'menu', {});
  const lore: Lore = { ...emptyLore(), projects: c.projects ?? [], hookBank: c.hookBank ?? [], speakerGender: c.gender ?? null,
    leadMagnets: (c.magnets ?? []).map(m => ({ ...m })), codeWords: (c.magnets ?? []).map(m => ({ word: m.codeWord, action: m.name })) };
  for (const [key, list] of Object.entries(c.fields ?? {})) lore.fields[key as LoreTextKey] = (list ?? []).map(it);
  await saveLore(db, user.id, lore);
  return user;
}

/** Синтетические пост-источники для демонстрации режимов «тренд» и «конкурент». Не являются реальными роликами. */
export async function seedPost(db: Db, userId: number, kind: 'trend' | 'competitor', n: number, caption: string, account: string) {
  const [p] = await db.query<{ id: number }>(
    "INSERT INTO trend_posts (provider_post_id, mode, account, caption, views, taken_at) VALUES ($1,'mock',$2,$3,24000, now() - interval '3 days') ON CONFLICT (mode, provider_post_id) DO UPDATE SET caption = EXCLUDED.caption RETURNING id::int AS id", [900000 + n, account, caption]);
  if (kind === 'trend') await db.query('INSERT INTO digest_items (user_id, post_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [userId, p.id]);
  else await db.query('INSERT INTO competitors (user_id, username, url) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, account, `https://www.instagram.com/${account}/`]);
  return p.id;
}

// Вымышленные клиенты для демонстрации (не реальные компании; все числа и факты — тестовые).
export const DEMO_BUILD: ClientSpec = {
  tgId: 9_100_000_001, company: 'СтройТест', niche: 'build', subniche: 'frame', region: 'Московская область', goals: 'Заявки и обращения',
  description: 'Строим каркасные дома под ключ. Смета фиксируется в договоре до начала работ.',
  facts: { services: ['Строительство каркасных домов под ключ', 'Монтаж кровли', 'Внутренняя отделка'], positioning: ['Каркасные дома с фиксированной сметой'], advantages: ['Собственная бригада', 'Поэтапная приёмка работ'] },
  fields: { positioning: ['Каркасные дома с фиксированной сметой'], expertiseProof: ['Мы строим каркасные дома с 2014 года'], geography: ['Московская область'] },
  projects: [{ id: 'b1', name: 'Дом 120 м² в Раменском', geography: 'Подмосковье', facts: ['120 м²', 'каркасная технология'], objection: 'Каркасный дом зимой не удержит тепло', confirmed: true,
    solutions: [{ action: 'Делаем стены толщиной 200 мм с ветрозащитой', argument: 'Ветер выдувает тепло быстрее, чем кажется', number: '200 мм' }, { action: 'Кладём тёплый пол на первом этаже', argument: 'Зимой ногам тепло без лишней нагрузки на радиаторы', number: '90 м²' }, { action: 'Ставим вентиляцию с рекуперацией', argument: 'Свежий воздух без потери тепла' }],
    result: 'Дом 120 м², зимой на отопление уходит около 7 тысяч рублей в месяц' }],
  magnets: [{ codeWord: 'смета', name: 'образец сметы на каркасный дом', description: 'Образец сметы в PDF', confirmed: true }, { codeWord: 'калькулятор', name: 'онлайн-калькулятор стоимости', description: 'Ещё не существует', confirmed: false }],
};
export const DEMO_PROD: ClientSpec = {
  tgId: 9_100_000_002, company: 'МеталлТест', niche: 'prod', subniche: 'metal', region: 'по всей России', goals: 'Продажа продукции',
  description: 'Изготавливаем металлоконструкции по чертежам заказчика на собственном производстве.',
  facts: { services: ['Металлоконструкции для складов и цехов', 'Лестницы и ограждения из металла'], products: ['Каркасы зданий', 'Металлические лестницы'], positioning: ['Металлоконструкции по чертежам заказчика'], advantages: ['Собственный цех', 'Контроль сварных швов на каждом изделии'] },
  fields: { positioning: ['Металлоконструкции по чертежам заказчика'], expertiseProof: ['Собственный цех и контроль сварных швов на каждом изделии'] },
  projects: [{ id: 'p1', name: 'Каркас склада 600 м²', facts: ['600 м²', 'сроки по договору'], objection: 'Металл дороже бетона', confirmed: true,
    solutions: [{ action: 'Считаем нагрузку по чертежам заказчика', argument: 'Лишний металл — лишние деньги', number: '600 м²' }, { action: 'Собираем крупными узлами в цехе', argument: 'На площадке меньше работы и риска ошибок' }, { action: 'Отгружаем комплектом по этапам монтажа', argument: 'Бригада не ждёт недостающие детали' }],
    result: 'Каркас склада 600 м² собран из заводских узлов, швы проверены на каждом изделии' }],
  magnets: [{ codeWord: 'чертёж', name: 'памятка по подготовке чертежей', description: 'Памятка в PDF', confirmed: true }],
};
