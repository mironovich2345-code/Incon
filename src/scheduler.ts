import type { Db } from './db.js';
import type { Reply } from './bot/engine.js';
import { logError } from './log.js';
import { DigestService, UNAVAILABLE_TEXT, moscow } from './trendsee/digest.js';
import { getProfile } from './store.js';

export type Deliver = (chatId: number, replies: Reply[]) => Promise<void>;
const STALE_MINUTES = 10;
const MAX_ATTEMPTS = 3;

export class DailyScheduler {
  private timer?: NodeJS.Timeout;
  private running = false;
  constructor(private readonly db: Db, private readonly digest: DigestService, private readonly deliver: Deliver, private readonly now: () => number = Date.now, private readonly pilot?: { enabled: boolean; adminIds: Set<number>; paused: boolean }) {}

  start(intervalMs = 30_000) { this.timer = setInterval(() => { void this.tick().catch(e => logError(this.db, 'scheduler', e)); }, intervalMs); }
  stop() { if (this.timer) clearInterval(this.timer); }

  /** Один проход: отправляет подборки тем, у кого наступило время и сегодня ещё не было доставки. */
  async tick(limit = 50): Promise<number> {
    if (this.running) return 0;
    if (!this.digest.trends.available().ok || this.pilot?.paused) return 0; // нет источника трендов или пилот на паузе: ничего не отправляем и не тратим
    this.running = true;
    try {
      const { date, hm } = moscow(this.now());
      const due = await this.db.query<{ id: number; chat_id: number }>(
        `SELECT u.id::int AS id, u.chat_id::float8 AS chat_id FROM users u
         JOIN profiles p ON p.user_id = u.id AND p.status = 'confirmed'
         LEFT JOIN user_settings s ON s.user_id = u.id
         WHERE ${this.pilot?.enabled ? `(u.tg_id IN (SELECT tg_id FROM pilot_users)${this.pilot.adminIds.size ? ` OR u.tg_id IN (${[...this.pilot.adminIds].join(',')})` : ''}) AND` : ''} COALESCE(s.daily_enabled, true) AND COALESCE(s.daily_time, '09:00') <= $1
         AND NOT EXISTS (SELECT 1 FROM digest_deliveries d WHERE d.user_id = u.id AND d.local_date = $2
           AND (d.status IN ('sent','skipped') OR d.attempts >= ${MAX_ATTEMPTS} OR d.claimed_at > now() - interval '${STALE_MINUTES} minutes'))
         ORDER BY u.id LIMIT ${Math.floor(limit)}`, [hm, date]);
      let sent = 0;
      for (const user of due) if (await this.deliverOne(user.id, Number(user.chat_id), date)) sent++;
      return sent;
    } finally { this.running = false; }
  }

  private async deliverOne(userId: number, chatId: number, date: string): Promise<boolean> {
    // Атомарный захват дня: параллельный или повторный запуск (в т.ч. после перезапуска) не отправит второй раз.
    const [claim] = await this.db.query<{ id: number; items: number[] | null; attempts: number }>(
      `INSERT INTO digest_deliveries (user_id, local_date, kind) VALUES ($1,$2,'daily')
       ON CONFLICT (user_id, local_date) DO UPDATE SET attempts = digest_deliveries.attempts + 1, claimed_at = now(), status = 'claimed'
       WHERE digest_deliveries.status IN ('claimed','failed') AND digest_deliveries.attempts < ${MAX_ATTEMPTS}
         AND digest_deliveries.claimed_at < now() - interval '${STALE_MINUTES} minutes'
       RETURNING id::int AS id, items, attempts`, [userId, date]);
    if (!claim) return false;
    try {
      const profile = await getProfile(this.db, userId);
      let replies: Reply[];
      if (claim.items) { // повторный захват после сбоя: отправляем ту же подборку
        replies = this.digest.render(profile, await this.digest.trends.postsByIds(claim.items), '🔥 Топ-10 Reels · подборка на сегодня');
      } else {
        const built = await this.digest.build(userId, profile);
        if (built.kind === 'unavailable') {
          await this.db.query("UPDATE digest_deliveries SET status = 'failed' WHERE id = $1", [claim.id]);
          if (claim.attempts >= MAX_ATTEMPTS) await this.deliver(chatId, [{ text: `Сегодня подборку собрать не удалось: ${UNAVAILABLE_TEXT[built.reason]} Откройте «Топ-10 Reels» в меню позже.` }]);
          return false;
        }
        await this.db.query('UPDATE digest_deliveries SET items = $2::jsonb WHERE id = $1', [claim.id, JSON.stringify(built.posts.map(p => p.id))]);
        await this.digest.markShown(userId, built.posts, claim.id);
        replies = this.digest.render(profile, built.posts, '🔥 Топ-10 Reels · доброе утро!', { stale: built.stale, report: built.report, offerAi: true });
      }
      await this.deliver(chatId, replies);
      await this.db.query("UPDATE digest_deliveries SET status = 'sent', sent_at = now() WHERE id = $1", [claim.id]);
      return true;
    } catch (error) {
      await this.db.query("UPDATE digest_deliveries SET status = 'failed' WHERE id = $1", [claim.id]).catch(() => undefined);
      const blocked = /403|blocked|deactivated|chat not found/i.test(String((error as Error)?.message));
      if (blocked) await this.db.query('INSERT INTO user_settings (user_id, daily_enabled) VALUES ($1,false) ON CONFLICT (user_id) DO UPDATE SET daily_enabled = false', [userId]);
      await logError(this.db, 'scheduler.deliver', error, { userId });
      return false;
    }
  }
}
