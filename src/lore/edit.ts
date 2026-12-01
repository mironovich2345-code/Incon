import { LORE_TEXT_KEYS, LORE_TITLES, projectSchema, type Lore, type LoreTextKey, type Project } from './types.js';
import { createHash } from 'node:crypto';

export const isTextKey = (k: string): k is LoreTextKey => (LORE_TEXT_KEYS as readonly string[]).includes(k);

/** Заменяет записи поля текстом пользователя (по строке на запись). «-» очищает поле. Всё, что ввёл пользователь, считается подтверждённым им. */
export function setTextField(lore: Lore, key: LoreTextKey, text: string): Lore {
  const lines = text.split('\n').map(l => l.trim().replace(/^[-•*]\s*/, '')).filter(Boolean).slice(0, 8);
  const next: Lore = { ...lore, fields: { ...lore.fields } };
  if (text.trim() === '-' || !lines.length) delete next.fields[key];
  else next.fields[key] = lines.map(t => ({ text: t.slice(0, 500), status: 'confirmed', source: 'user' }));
  return next;
}
export function confirmHypotheses(lore: Lore): Lore {
  const fields = Object.fromEntries(Object.entries(lore.fields).map(([k, v]) => [k, v.map(i => (i.status === 'hypothesis' ? { ...i, status: 'confirmed' as const, source: 'user' as const } : i))]));
  return { ...lore, fields };
}

export const PROJECT_HINT = `Опишите реальный проект по строкам:
Название: …
География: … (необязательно)
Возражение: что реально говорят клиенты (необязательно)
Решение: что делаем | почему | цифра (можно несколько строк)
Результат: что получилось, с цифрами
Факт: любой подтверждённый факт (можно несколько)`;
export function parseProject(text: string): Project | { error: string } {
  const p: Record<string, any> = { facts: [], solutions: [], confirmed: true };
  for (const line of text.split('\n').map(l => l.trim()).filter(Boolean)) {
    const m = /^(название|география|возражение|решение|результат|факт)\s*:\s*(.+)$/i.exec(line);
    if (!m) continue;
    const k = m[1].toLowerCase(), v = m[2].trim();
    if (k === 'название') p.name = v; else if (k === 'география') p.geography = v; else if (k === 'возражение') p.objection = v; else if (k === 'результат') p.result = v;
    else if (k === 'факт') p.facts.push(v);
    else { const [action, argument, number] = v.split('|').map(x => x.trim()); p.solutions.push({ action, ...(argument ? { argument } : {}), ...(number ? { number } : {}) }); }
  }
  if (!p.name) return { error: 'Укажите строку «Название: …».' };
  p.id = createHash('sha256').update(p.name).digest('hex').slice(0, 8);
  const r = projectSchema.safeParse(p);
  return r.success ? r.data : { error: 'Не удалось разобрать проект, проверьте формат.' };
}
/** «слово — название — что получит человек». Лид-магнит создаётся НЕ подтверждённым: клиент подтверждает отдельно. */
export function parseMagnet(text: string) {
  const [w, name, desc] = text.split(/\s+[—-]\s+/).map(x => x.trim());
  if (!w || !name) return { error: 'Формат: кодовое слово — название материала или услуги — что получит человек.' } as const;
  return { codeWord: w.toLowerCase().replace(/[«»"]/g, '').slice(0, 30), name: name.slice(0, 120), description: (desc ?? name).slice(0, 300) } as const;
}
export const FIELD_HINT: Partial<Record<LoreTextKey, string>> = {
  positioning: 'Одной фразой: чем вы занимаетесь и для кого.', differentiator: 'Что отличает вас и чего нет у других (только подтверждённое).',
  advantages: 'По строке: подтверждённые преимущества.', founderExperience: 'По строке: реальный опыт основателя и спикера.', expertiseProof: 'По строке: чем подтверждается экспертность (факты, цифры, объекты).',
  geography: 'Города и регионы, где вы работаете.', audienceSegments: 'По строке: сегменты клиентов.', painsObjections: 'По строке: проблемы, страхи и возражения клиентов.',
  speechStyle: 'Как вы говорите в кадре.', allowedPhrases: 'По строке: выражения, которые вам подходят.', bannedPhrases: 'По строке: слова и обороты, которые нельзя использовать.',
  redLines: 'По строке: о чём в роликах говорить нельзя.', desiredImpression: 'Что должен подумать зритель после ролика.', contentGoals: 'Цели контента.',
};
export { LORE_TITLES };
