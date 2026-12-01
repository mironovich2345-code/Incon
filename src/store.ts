import type { Db, Queryable } from './db.js';
import { emptyKnowledge, type Knowledge } from './site/types.js';

export interface User { id: number; tg_id: number; chat_id: number; plan: string }
export interface Profile {
  user_id: number; niche: string | null; subniche: string | null; company_name: string | null; website: string | null;
  region: string | null; goals: string | null; description: string | null; competitors: string[];
  knowledge: Knowledge; site_status: string | null; site_error: string | null; status: 'draft' | 'confirmed';
}
export interface Dialog { step: string; data: Record<string, any> }

export async function upsertUser(db: Db, e: { tgUserId: number; chatId: number; username?: string; firstName?: string }): Promise<User> {
  const [u] = await db.query<User>(
    `INSERT INTO users (tg_id, chat_id, username, first_name) VALUES ($1,$2,$3,$4)
     ON CONFLICT (tg_id) DO UPDATE SET chat_id = EXCLUDED.chat_id, username = EXCLUDED.username, first_name = EXCLUDED.first_name, last_seen_at = now()
     RETURNING id::int AS id, tg_id::float8 AS tg_id, chat_id::float8 AS chat_id, plan`,
    [e.tgUserId, e.chatId, e.username ?? null, e.firstName ?? null]);
  await db.query('INSERT INTO profiles (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
  await db.query('INSERT INTO user_settings (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [u.id]);
  await db.query("INSERT INTO dialog_state (user_id, step) VALUES ($1,'niche') ON CONFLICT DO NOTHING", [u.id]);
  return u;
}

export async function getDialog(q: Queryable, userId: number): Promise<Dialog> {
  const [d] = await q.query<{ step: string; data: Record<string, any> }>('SELECT step, data FROM dialog_state WHERE user_id = $1', [userId]);
  return d ?? { step: 'niche', data: {} };
}
export async function setDialog(q: Queryable, userId: number, step: string, data: Record<string, any> = {}) {
  await q.query(
    `INSERT INTO dialog_state (user_id, step, data) VALUES ($1,$2,$3::jsonb)
     ON CONFLICT (user_id) DO UPDATE SET step = EXCLUDED.step, data = EXCLUDED.data, updated_at = now()`, [userId, step, JSON.stringify(data)]);
}
/** Переход с проверкой текущего шага: защита от двойного нажатия и параллельных обновлений. */
export async function casDialog(q: Queryable, userId: number, expected: string, step: string, data: Record<string, any>): Promise<boolean> {
  const rows = await q.query('UPDATE dialog_state SET step = $3, data = $4::jsonb, updated_at = now() WHERE user_id = $1 AND step = $2 RETURNING 1',
    [userId, expected, step, JSON.stringify(data)]);
  return rows.length === 1;
}

const COLUMNS = ['niche', 'subniche', 'company_name', 'website', 'region', 'goals', 'description', 'site_status', 'site_error'] as const;
type Column = (typeof COLUMNS)[number];
const JSON_FIELDS = ['competitors', 'knowledge'];

export async function getProfile(q: Queryable, userId: number): Promise<Profile> {
  const [p] = await q.query<Profile>('SELECT * FROM profiles WHERE user_id = $1', [userId]);
  if (!p) throw new Error('Профиль не найден.');
  p.knowledge = { ...emptyKnowledge(), ...(p.knowledge as Knowledge) };
  return p;
}
export async function patchProfile(q: Queryable, userId: number, patch: Partial<Record<Column, string | null>> & { competitors?: string[]; knowledge?: Knowledge; status?: 'draft' | 'confirmed' }) {
  const sets: string[] = ['updated_at = now()'];
  const params: unknown[] = [userId];
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (!(COLUMNS as readonly string[]).includes(key) && !JSON_FIELDS.includes(key) && key !== 'status') throw new Error('Недопустимое поле профиля.');
    const json = JSON_FIELDS.includes(key);
    params.push(json ? JSON.stringify(value) : value);
    sets.push(`${key} = $${params.length}${json ? '::jsonb' : ''}`);
  }
  if (patch.status === 'confirmed') sets.push('confirmed_at = now()');
  await q.query(`UPDATE profiles SET ${sets.join(', ')} WHERE user_id = $1`, params);
}

/** Полное удаление данных пользователя; записи учёта расходов остаются обезличенными. */
export async function eraseUser(db: Db, userId: number) {
  await db.tx(async q => {
    await q.query('UPDATE usage_ledger SET user_id = NULL WHERE user_id = $1', [userId]);
    await q.query('UPDATE error_log SET user_id = NULL WHERE user_id = $1', [userId]);
    await q.query('UPDATE trendsee_ops SET user_id = NULL WHERE user_id = $1', [userId]);
    await q.query('DELETE FROM users WHERE id = $1', [userId]);
  });
}
