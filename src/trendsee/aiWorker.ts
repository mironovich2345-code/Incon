import type { Db } from '../db.js';
import { logError } from '../log.js';
import type { Deliver } from '../scheduler.js';
import { getProfile } from '../store.js';
import type { DigestService } from './digest.js';

/**
 * Фоновая обработка асинхронного AI-поиска: опрос статуса (бесплатный GET), чтение результатов страницами и доставка пользователям,
 * ждавшим результат. Платных операций не выполняет.
 */
export class AiSearchWorker {
  private timer?: NodeJS.Timeout; private running = false;
  constructor(private readonly db: Db, private readonly digest: DigestService, private readonly deliver: Deliver) {}
  start(intervalMs = 10_000) { this.timer = setInterval(() => { void this.tick().catch(e => logError(this.db, 'ai_worker', e)); }, intervalMs); }
  stop() { if (this.timer) clearInterval(this.timer); }

  async tick(): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    let sent = 0;
    try {
      for (const ev of await this.digest.trends.pollAiSearches()) {
        for (const u of ev.users) {
          try {
            const profile = await getProfile(this.db, u.userId);
            const replies = ev.status === 'succeeded'
              ? await this.digest.renderAi(u.userId, profile, ev.postIds)
              : [{ text: `🔎 Расширенный AI-поиск не завершился успешно (статус: ${ev.status}${ev.errorCode ? `, код: ${ev.errorCode}` : ''}). Повторная платная попытка по этому запросу возможна завтра.` }];
            await this.deliver(u.chatId, replies);
            await this.digest.trends.markAiNotified(ev.searchId, u.userId);
            sent++;
          } catch (error) { await logError(this.db, 'ai_worker.deliver', error, { userId: u.userId }); }
        }
      }
    } finally { this.running = false; }
    return sent;
  }
}
