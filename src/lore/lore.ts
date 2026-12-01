import type { Queryable } from '../db.js';
import type { Profile } from '../store.js';
import { LORE_TEXT_KEYS, LORE_TITLES, emptyLore, loreSchema, type Lore, type LoreItem, type LoreTextKey } from './types.js';

export async function getLore(q: Queryable, userId: number): Promise<Lore> {
  const [r] = await q.query<{ lore: unknown }>('SELECT lore FROM profiles WHERE user_id = $1', [userId]);
  const p = loreSchema.safeParse(r?.lore ?? {});
  return p.success ? p.data : emptyLore();
}
export async function saveLore(q: Queryable, userId: number, lore: Lore) {
  await q.query('UPDATE profiles SET lore = $2::jsonb, updated_at = now() WHERE user_id = $1', [userId, JSON.stringify(loreSchema.parse(lore))]);
}

const textsOf = (l: Lore, k: LoreTextKey, only?: 'confirmed') => (l.fields[k] ?? []).filter(i => !only || i.status === 'confirmed').map(i => i.text);
export const confirmed = (l: Lore, k: LoreTextKey) => textsOf(l, k, 'confirmed');

/**
 * Предварительный лор из профиля после анализа сайта. Только то, что есть в подтверждённых сведениях (с источником) или в ответах пользователя;
 * аудитория — гипотеза. Опыт, кейсы, преимущества и личные особенности спикера не придумываются. Ручные и авторские записи не перезаписываются.
 */
export function preliminaryLore(profile: Profile, current: Lore): Lore {
  const lore: Lore = { ...current, fields: { ...current.fields } };
  const keep = (k: LoreTextKey) => (lore.fields[k] ?? []).filter(i => i.source === 'user' || i.source === 'producer');
  const set = (k: LoreTextKey, items: LoreItem[]) => { const kept = keep(k); lore.fields[k] = [...kept, ...items.filter(i => !kept.some(x => x.text === i.text))].slice(0, 8); if (!lore.fields[k]!.length) delete lore.fields[k]; };
  const facts = (c: string) => profile.knowledge.facts.filter(f => f.category === c);
  const fromSite = (f: { text: string; source: string }): LoreItem => ({ text: f.text, status: 'confirmed', source: f.source === 'user' ? 'user' : 'site', ...(f.source !== 'user' ? { url: f.source } : {}) });
  set('positioning', facts('positioning').map(fromSite));
  set('advantages', facts('advantages').map(fromSite));
  if (profile.region) set('geography', [{ text: profile.region, status: 'confirmed', source: 'user' }]);
  if (profile.goals) set('contentGoals', [{ text: profile.goals, status: 'confirmed', source: 'user' }]);
  set('audienceSegments', profile.knowledge.assumptions.filter(a => a.category === 'audience').map(a => ({ text: a.text, status: 'hypothesis', source: 'assumption' })));
  return lore;
}

export function loreStats(l: Lore, profile?: Profile) {
  const keys = [...LORE_TEXT_KEYS];
  const filled = keys.filter(k => (l.fields[k] ?? []).length).length + (l.projects.length ? 1 : 0) + (l.leadMagnets.length ? 1 : 0) + (l.codeWords.length ? 1 : 0) + (profile && profile.knowledge.facts.some(f => f.category === 'services' || f.category === 'products') ? 1 : 0);
  const hypotheses = keys.reduce((n, k) => n + (l.fields[k] ?? []).filter(i => i.status === 'hypothesis').length, 0);
  return { filled, total: keys.length + 4, hypotheses };
}

/** Компактное резюме для пользователя. */
export function loreSummary(l: Lore, profile: Profile): string {
  const st = loreStats(l, profile);
  const lines = [`🧬 Лор компании: заполнено ${st.filled} из ${st.total}${st.hypotheses ? `, гипотез для проверки: ${st.hypotheses}` : ''}`];
  for (const k of ['positioning', 'differentiator', 'geography', 'audienceSegments'] as LoreTextKey[]) {
    const it = l.fields[k]?.[0]; if (!it) continue;
    lines.push(`${it.status === 'confirmed' ? '✅' : '💡'} ${LORE_TITLES[k]}: ${it.text.slice(0, 70)}`);
  }
  lines.push('Остальное можно уточнить позже: «Моя компания» → «Лор».');
  return lines.join('\n');
}

/** Единственный источник допустимых фактов для проверки текста: только подтверждённое. */
export function loreAllowedText(l: Lore): string {
  const parts: string[] = [];
  for (const k of LORE_TEXT_KEYS) parts.push(...confirmed(l, k));
  for (const p of l.projects.filter(x => x.confirmed)) parts.push(p.name, p.geography ?? '', ...p.facts, p.objection ?? '', p.result ?? '', ...p.solutions.flatMap(s => [s.action, s.argument ?? '', s.number ?? '']));
  for (const m of l.leadMagnets.filter(x => x.confirmed)) parts.push(m.name, m.description);
  for (const c of l.codeWords) parts.push(c.word, c.action);
  return parts.join(' \n ');
}
/** Лид-магниты, которые клиент подтвердил. Все остальные в CTA не упоминаются. */
export const usableMagnets = (l: Lore) => l.leadMagnets.filter(m => m.confirmed);

/** Сохраняет предварительный лор после анализа сайта или ручного описания. Не затрагивает записи пользователя и продюсера. */
export async function refreshPreliminary(q: Queryable, userId: number) {
  const { getProfile } = await import('../store.js');
  const profile = await getProfile(q, userId);
  await saveLore(q, userId, preliminaryLore(profile, await getLore(q, userId)));
}
