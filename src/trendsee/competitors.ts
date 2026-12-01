import type { Db } from '../db.js';
import { getLimits } from '../costs.js';
import type { Reply } from '../bot/engine.js';
import type { Profile, User } from '../store.js';
import { cardReply, MOCK_NOTE } from './cards.js';
import { UNAVAILABLE_TEXT } from './digest.js';
import type { PostRow, TrendseeService } from './service.js';

const RESERVED = new Set(['p', 'reel', 'reels', 'explore', 'stories', 'accounts', 'tv', 'direct', 'about', 'developer', 'legal']);

/** Принимает ссылку на профиль Instagram или @имя. Ссылки на отдельные посты отклоняются. */
export function parseInstagram(input: string): string | null {
  const t = input.trim();
  const handle = /^@([A-Za-z0-9._]{1,30})$/.exec(t);
  if (handle) return handle[1].toLowerCase();
  try {
    const u = new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`);
    if (!/^(www\.|m\.)?instagram\.com$/i.test(u.hostname) || u.username || u.password || u.port) return null;
    const first = u.pathname.split('/').filter(Boolean);
    if (first.length !== 1 || RESERVED.has(first[0].toLowerCase()) || !/^[A-Za-z0-9._]{1,30}$/.test(first[0])) return null;
    return first[0].toLowerCase();
  } catch { return null; }
}

export interface CompetitorRow { id: number; username: string; url: string; status: string; note: string | null }
export type AddResult = { ok: true; row: CompetitorRow; note?: string } | { ok: false; message: string };

export class CompetitorService {
  constructor(private readonly db: Db, private readonly trends: TrendseeService, private readonly now: () => number = Date.now) {}

  list(userId: number): Promise<CompetitorRow[]> {
    return this.db.query<CompetitorRow>('SELECT id::int AS id, username, url, status, note FROM competitors WHERE user_id = $1 ORDER BY id', [userId]);
  }
  /** Сохраняет аккаунт в личном списке без платных операций (подключение — при первом просмотре). */
  async addPending(user: User, input: string): Promise<AddResult> {
    const username = parseInstagram(input);
    if (!username) return { ok: false, message: 'Пришлите ссылку на профиль Instagram вида instagram.com/имя или @имя.' };
    const max = (await getLimits(this.db, user.plan, user.id)).competitors_max ?? 5;
    const rows = await this.list(user.id);
    const existing = rows.find(r => r.username === username);
    if (existing) return { ok: true, row: existing, note: 'Этот аккаунт уже в вашем списке.' };
    if (rows.length >= max) return { ok: false, message: `В списке уже ${max} аккаунтов — это максимум для вашего тарифа. Удалите один, чтобы добавить другой.` };
    const [row] = await this.db.query<CompetitorRow>(
      "INSERT INTO competitors (user_id, username, url) VALUES ($1,$2,$3) ON CONFLICT (user_id, username) DO UPDATE SET username = EXCLUDED.username RETURNING id::int AS id, username, url, status, note",
      [user.id, username, `https://www.instagram.com/${username}/`]);
    return { ok: true, row };
  }
  /** Добавление из меню: сохраняем и сразу подключаем у провайдера (общий для всех пользователей аккаунт подключается один раз). */
  async add(user: User, input: string): Promise<AddResult> {
    const added = await this.addPending(user, input);
    if (!added.ok || added.note) return added;
    const res = await this.trends.connectBlogger(user.id, added.row.username);
    if (res.ok) {
      await this.db.query("UPDATE competitors SET status = 'connected', note = NULL WHERE id = $1", [added.row.id]);
      return { ok: true, row: { ...added.row, status: 'connected' } };
    }
    if (res.reason === 'not_found') {
      await this.db.query('DELETE FROM competitors WHERE id = $1 AND user_id = $2', [added.row.id, user.id]);
      return { ok: false, message: 'Аккаунт не найден или закрыт. Проверьте ссылку.' };
    }
    const note = `подключение отложено: ${UNAVAILABLE_TEXT[res.reason]}`;
    await this.db.query('UPDATE competitors SET note = $2 WHERE id = $1', [added.row.id, note]);
    return { ok: true, row: { ...added.row, note }, note: `Аккаунт сохранён, но ${note.replace('подключение отложено: ', 'подключить его сейчас не удалось: ')}` };
  }
  async remove(userId: number, id: number): Promise<boolean> {
    return (await this.db.query('DELETE FROM competitors WHERE id = $1 AND user_id = $2 RETURNING 1', [id, userId])).length > 0;
  }
  async get(userId: number, id: number): Promise<CompetitorRow | undefined> {
    return (await this.db.query<CompetitorRow>('SELECT id::int AS id, username, url, status, note FROM competitors WHERE id = $1 AND user_id = $2', [id, userId]))[0];
  }

  async top(user: User, profile: Profile, row: CompetitorRow, sort: 'views' | 'date'): Promise<{ replies: Reply[]; ok: boolean }> {
    const out = await this.trends.spyPosts(user.id, row.username);
    if (out.kind === 'unavailable') return { ok: false, replies: [{ text: `Публикации @${row.username} получить не удалось: ${UNAVAILABLE_TEXT[out.reason]}` }] };
    await this.db.query("UPDATE competitors SET status = 'connected', note = NULL WHERE id = $1 AND user_id = $2", [row.id, user.id]);
    const posts: PostRow[] = [...out.posts].sort(sort === 'views' ? (a, b) => (b.views ?? -1) - (a.views ?? -1) : (a, b) => Date.parse(b.taken_at ?? '1970') - Date.parse(a.taken_at ?? '1970')).slice(0, 5);
    const now = this.now();
    const head = `📊 @${row.username}: ${posts.length ? `${posts.length} публикаций, сортировка — ${sort === 'views' ? 'по просмотрам' : 'по дате'}` : 'публикаций пока нет'}`
      + (out.stale ? '\nПоказаны ранее сохранённые данные.' : '') + (this.trends.mode === 'mock' ? `\n${MOCK_NOTE}` : '');
    return { ok: true, replies: [{ text: head }, ...posts.map((p, i) => cardReply(profile, p, i + 1, posts.length, now, { withRelevance: false }))] };
  }
}
