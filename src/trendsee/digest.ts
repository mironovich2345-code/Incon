import type { Db } from '../db.js';
import type { Reply } from '../bot/engine.js';
import { relevance, queriesFor } from './relevance.js';
import { cardReply, MOCK_NOTE } from './cards.js';
import type { PostRow, TrendseeService, Unavailable } from './service.js';
import type { Profile } from '../store.js';

export const DIGEST_SIZE = 10;
export const UNAVAILABLE_TEXT: Record<Unavailable, string> = {
  disabled: 'Источник трендов пока не подключён.',
  live_not_approved: 'Источник трендов ещё не разрешён к запуску: нужно согласовать условия поставщика.',
  budget: 'Суточный или месячный бюджет на запросы к источнику трендов исчерпан.',
  balance: 'Баланс у поставщика трендов исчерпан.',
  rate_limit: 'Поставщик временно ограничил запросы.',
  provider_error: 'Поставщик трендов сейчас недоступен.',
  busy: 'Подборка уже обновляется.',
  price_unknown: 'Не удалось подтвердить стоимость операции у поставщика.',
  not_found: 'Аккаунт не найден.',
  auth: 'Не удалось подтвердить доступ к источнику трендов (проблема ключа или прав). Администратору доступна диагностика.',
  network: 'Нет связи с источником трендов (сеть или адрес). Это временно или требует проверки настроек — администратору доступна диагностика.',
  bad_request: 'Источник трендов отклонил запрос. Нужна проверка настроек — администратору доступна диагностика.',
  format: 'Источник трендов ответил в неожиданном формате. Нужна проверка совместимости — администратору доступна диагностика.',
};

export type BuildResult =
  | { kind: 'ok'; posts: PostRow[]; stale: boolean; poolSize: number }
  | { kind: 'unavailable'; reason: Unavailable; retryAfterSec?: number };

export const moscow = (now: number) => { const d = new Date(now + 3 * 3600_000).toISOString(); return { date: d.slice(0, 10), hm: d.slice(11, 16) }; };

export class DigestService {
  constructor(private readonly db: Db, readonly trends: TrendseeService, private readonly now: () => number = Date.now) {}

  /** Формирует подборку: общий кеш → персональное ранжирование → исключение уже показанных → не более десяти. */
  async build(userId: number, profile: Profile): Promise<BuildResult> {
    const pool = new Map<number, PostRow>();
    let stale = false; let reason: Unavailable | undefined; let retry: number | undefined; let anyOk = false;
    for (const q of queriesFor(profile)) {
      const out = await this.trends.search(userId, q);
      if (out.kind === 'ok') { anyOk = true; stale ||= out.stale; for (const p of out.posts) pool.set(p.id, p); }
      else { reason ??= out.reason; retry ??= out.retryAfterSec; }
    }
    if (!anyOk) return { kind: 'unavailable', reason: reason ?? 'disabled', retryAfterSec: retry };
    const seen = new Set((await this.db.query<{ post_id: number }>('SELECT post_id::int AS post_id FROM digest_items WHERE user_id = $1', [userId])).map(r => r.post_id));
    // Один ролик может прийти под разными id (повторная публикация/дубликат ссылки): сводим по ссылке или аккаунту+подписи.
    const dedupe = new Set<string>();
    const fresh = [...pool.values()].filter(p => {
      if (seen.has(p.id)) return false;
      const k = p.url ?? `${p.account}|${(p.caption ?? '').toLowerCase()}`;
      if (dedupe.has(k)) return false;
      dedupe.add(k);
      return true;
    });
    const ranked = fresh.map(p => ({ p, s: relevance(profile, p.caption ?? '', p.views).score })).sort((a, b) => b.s - a.s || (b.p.views ?? 0) - (a.p.views ?? 0));
    return { kind: 'ok', posts: ranked.slice(0, DIGEST_SIZE).map(r => r.p), stale, poolSize: pool.size };
  }

  async markShown(userId: number, posts: PostRow[], digestId?: number) {
    for (const p of posts) await this.db.query('INSERT INTO digest_items (user_id, post_id, digest_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, p.id, digestId ?? null]);
  }

  render(profile: Profile, posts: PostRow[], head: string, extra: { stale?: boolean } = {}): Reply[] {
    const now = this.now();
    const note = [this.trends.mode === 'mock' ? MOCK_NOTE : '', extra.stale ? 'Показаны ранее сохранённые данные: обновить их сейчас не удалось.' : ''].filter(Boolean).join('\n');
    const title = posts.length
      ? `${head}\nНайдено роликов: ${posts.length}${posts.length < DIGEST_SIZE ? ` (меньше ${DIGEST_SIZE}: больше новых подходящих публикаций сейчас нет)` : ''}.`
      : `${head}\nНовых подходящих роликов сейчас нет. Мы не добавляем случайные публикации.`;
    return [{ text: [title, note].filter(Boolean).join('\n') }, ...posts.map((p, i) => cardReply(profile, p, i + 1, posts.length, now))];
  }

  /** Есть ли сегодня уже сформированная подборка: её повторный показ бесплатен и лимит не расходует. */
  async hasToday(userId: number): Promise<boolean> {
    const [r] = await this.db.query('SELECT 1 FROM digest_deliveries WHERE user_id = $1 AND local_date = $2 AND items IS NOT NULL', [userId, moscow(this.now()).date]);
    return Boolean(r);
  }

  /** «Актуальная подборка»: если сегодня уже была — показываем её же, иначе формируем новую. */
  async current(userId: number, profile: Profile, kind: 'manual' | 'first'): Promise<Reply[]> {
    const day = moscow(this.now()).date;
    const [today] = await this.db.query<{ items: number[] | null; status: string }>(
      'SELECT items, status FROM digest_deliveries WHERE user_id = $1 AND local_date = $2', [userId, day]);
    if (today?.items) {
      const posts = await this.trends.postsByIds(today.items);
      return this.render(profile, posts, '🔥 Топ-10 Reels · подборка за сегодня');
    }
    const built = await this.build(userId, profile);
    if (built.kind === 'unavailable') return [{ text: `Подборку сформировать не удалось: ${UNAVAILABLE_TEXT[built.reason]} Попробуйте позже — повторных платных запросов мы не делаем зря.` }];
    const [row] = await this.db.query<{ id: number }>(
      `INSERT INTO digest_deliveries (user_id, local_date, kind, status, items, sent_at) VALUES ($1,$2,$3,'sent',$4::jsonb, now())
       ON CONFLICT (user_id, local_date) DO UPDATE SET items = EXCLUDED.items, status = 'sent', sent_at = now() RETURNING id::int AS id`,
      [userId, day, kind, JSON.stringify(built.posts.map(p => p.id))]);
    await this.markShown(userId, built.posts, row.id);
    return this.render(profile, built.posts, kind === 'first' ? '🔥 Ваша первая подборка Reels' : '🔥 Топ-10 Reels', { stale: built.stale });
  }
}
