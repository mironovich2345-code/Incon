import { z } from 'zod';

/** Текстовые поля лора (список элементов с признаком подтверждения). Услуги и продукцию берём из профиля (knowledge), а не дублируем. */
export const LORE_TEXT_KEYS = ['positioning', 'differentiator', 'advantages', 'founderExperience', 'expertiseProof', 'geography', 'audienceSegments',
  'painsObjections', 'speechStyle', 'allowedPhrases', 'bannedPhrases', 'redLines', 'desiredImpression', 'contentGoals'] as const;
export type LoreTextKey = (typeof LORE_TEXT_KEYS)[number];
export const LORE_TITLES: Record<LoreTextKey | 'projects' | 'leadMagnets' | 'codeWords' | 'services', string> = {
  positioning: 'Позиционирование', differentiator: 'Главный дифференциатор', advantages: 'Подтверждённые преимущества', founderExperience: 'Опыт основателя и спикера',
  expertiseProof: 'Доказательства экспертности', projects: 'Реальные проекты и кейсы', services: 'Услуги и продукты', geography: 'География',
  audienceSegments: 'Сегменты аудитории', painsObjections: 'Проблемы, страхи и возражения', speechStyle: 'Стиль речи', allowedPhrases: 'Допустимые выражения',
  bannedPhrases: 'Запрещённые выражения', redLines: 'Красные линии', desiredImpression: 'Желаемое впечатление', contentGoals: 'Цели контента',
  leadMagnets: 'Лид-магниты', codeWords: 'Кодовые слова',
};

export const loreItem = z.object({ text: z.string().min(1).max(500), status: z.enum(['confirmed', 'hypothesis']), source: z.enum(['user', 'site', 'producer', 'assumption']), url: z.string().optional() });
export const projectSchema = z.object({
  id: z.string().max(40), name: z.string().max(120), geography: z.string().max(120).optional(), facts: z.array(z.string().max(300)).max(12),
  /** Возражение, которое реально звучит у клиентов/в комментариях. */
  objection: z.string().max(300).optional(),
  solutions: z.array(z.object({ action: z.string().max(200), argument: z.string().max(300).optional(), number: z.string().max(60).optional() })).max(8).default([]),
  result: z.string().max(400).optional(), confirmed: z.boolean(),
});
/** confirmed=true означает, что клиент подтвердил: материал или услуга существуют и компания действительно может их отправить/оказать. */
export const leadMagnetSchema = z.object({ name: z.string().max(120), description: z.string().max(300), codeWord: z.string().max(30).optional(), confirmed: z.boolean() });
export const codeWordSchema = z.object({ word: z.string().max(30), action: z.string().max(200) });
export const loreSchema = z.object({
  fields: z.record(z.string(), z.array(loreItem)).default({}),
  projects: z.array(projectSchema).default([]), leadMagnets: z.array(leadMagnetSchema).default([]), codeWords: z.array(codeWordSchema).default([]),
  /** Банк собственных заходов клиента (например, географических). Принадлежит только этому клиенту. */
  hookBank: z.array(z.string().max(300)).max(40).default([]),
  /** Для форм глаголов в речи от первого лица. null — не указано. */
  speakerGender: z.enum(['f', 'm']).nullable().optional(),
  /** Ключ приватных материалов клиента (эталоны, заходы). Нужен для проверки «не копировать эталоны». */
  clientKey: z.string().max(40).optional(),
});
export type Lore = z.infer<typeof loreSchema>;
export type LoreItem = z.infer<typeof loreItem>;
export type Project = z.infer<typeof projectSchema>;
export type LeadMagnet = z.infer<typeof leadMagnetSchema>;
export const emptyLore = (): Lore => ({ fields: {}, projects: [], leadMagnets: [], codeWords: [], hookBank: [] });
