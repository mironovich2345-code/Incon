import type { Db } from '../db.js';
import type { Reply } from '../bot/engine.js';
import { judgeRelevance, relevance, queriesFor } from './relevance.js';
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
  refresh_limit: 'Подборка по этому запросу сегодня уже обновлялась максимально допустимое число раз; повторные платные обращения не выполняются.',
  ai_disabled: 'Расширенный AI-поиск не включён владельцем.',
  auth: 'Не удалось подтвердить доступ к источнику трендов (проблема ключа или прав). Администратору доступна диагностика.',
  network: 'Нет связи с источником трендов (сеть или адрес). Это временно или требует проверки настроек — администратору доступна диагностика.',
  bad_request: 'Источник трендов отклонил запрос. Нужна проверка настроек — администратору доступна диагностика.',
  format: 'Источник трендов ответил в неожиданном формате. Нужна проверка совместимости — администратору доступна диагностика.',
};

export interface QueryReport { query: string; fromCache: boolean; stale: boolean; unavailable?: Unavailable; status: string | null; candidates: number | null; resultCount: number | null; returned: number; stored: number;
  evidenceLevel: string | null; searchedQueries: string[]; credits: number; empty: boolean; mismatch?: boolean; fetchedAt?: string | null }
/** Диагностика подборки: сколько вернул поставщик, сколько отсеяно и почему. Без секретов и персональных данных. */
export interface DigestReport { days: number; queries: QueryReport[]; returned: number; unique: number; excluded: { seen: number; irrelevant: number; duplicate: number }; relevant: number; selected: number; shortage: string | null; stale: boolean; at: string }

export type BuildResult =
  | { kind: 'ok'; posts: PostRow[]; stale: boolean; poolSize: number; report: DigestReport }
  | { kind: 'unavailable'; reason: Unavailable; retryAfterSec?: number; report: DigestReport };

export const moscow = (now: number) => { const d = new Date(now + 3 * 3600_000).toISOString(); return { date: d.slice(0, 10), hm: d.slice(11, 16) }; };

export function shortageText(r: DigestReport): string {
  const parts = [`Поставщик вернул роликов: ${r.returned}`];
  if (r.unique !== r.returned) parts.push(`уникальных: ${r.unique}`);
  if (r.excluded.irrelevant) parts.push(`не по теме вашей компании: ${r.excluded.irrelevant}`);
  if (r.excluded.seen) parts.push(`уже показывались: ${r.excluded.seen}`);
  if (r.excluded.duplicate) parts.push(`дубликатов: ${r.excluded.duplicate}`);
  const cand = r.queries.map(q => q.candidates).filter((x): x is number => x !== null);
  if (r.returned === 0 && cand.some(x => x > 0)) parts.push(`кандидатов до фильтров провайдера (просмотры, свежесть ${r.days} дн.): ${cand.reduce((a, b) => a + b, 0)}`);
  return parts.join(' · ');
}

export class DigestService {
  constructor(private readonly db: Db, readonly trends: TrendseeService, private readonly now: () => number = Date.now) {}

  /** Период поиска пользователя (30/90/180 дней) или значение по умолчанию. */
  async daysFor(userId: number): Promise<number> {
    const [r] = await this.db.query<{ trend_days: number | null }>('SELECT trend_days FROM user_settings WHERE user_id = $1', [userId]);
    return r?.trend_days ?? this.trends.cfg.freshnessDays;
  }

  /**
   * Формирует подборку: общий кеш → фильтр релевантности → персональное ранжирование → исключение уже показанных → не более десяти.
   * Нерелевантные публикации не добавляются «для количества»: лучше меньше карточек, чем случайные.
   */
  async build(userId: number, profile: Profile, opts: { kind?: string } = {}): Promise<BuildResult> {
    const days = await this.daysFor(userId);
    const pool = new Map<number, PostRow>();
    const qreports: QueryReport[] = [];
    let stale = false; let reason: Unavailable | undefined; let retry: number | undefined; let anyOk = false;
    for (const q of queriesFor(profile)) {
      const out = await this.trends.search(userId, q, { days });
      if (out.kind === 'ok') {
        anyOk = true; stale ||= out.stale; for (const p of out.posts) pool.set(p.id, p);
        const m = out.meta ?? {};
        qreports.push({ query: q, fromCache: out.fromCache, stale: out.stale, status: m.status ?? null, candidates: m.candidate_count ?? null, resultCount: m.result_count ?? null, returned: m.returned ?? out.posts.length, stored: m.stored ?? out.posts.length,
          evidenceLevel: m.evidence_level ?? null, searchedQueries: m.searched_queries ?? [q], credits: out.credits, empty: out.posts.length === 0, mismatch: m.mismatch, fetchedAt: m.at ?? null });
      } else {
        reason ??= out.reason; retry ??= out.retryAfterSec;
        qreports.push({ query: q, fromCache: false, stale: false, unavailable: out.reason, status: null, candidates: null, resultCount: null, returned: 0, stored: 0, evidenceLevel: null, searchedQueries: [q], credits: 0, empty: true });
      }
    }
    const base = { days, queries: qreports, returned: qreports.reduce((a, q) => a + q.returned, 0), at: new Date(this.now()).toISOString(), stale };
    if (!anyOk) {
      const report: DigestReport = { ...base, unique: 0, excluded: { seen: 0, irrelevant: 0, duplicate: 0 }, relevant: 0, selected: 0, shortage: `источник недоступен: ${reason ?? 'disabled'}` };
      await this.saveReport(userId, opts.kind ?? 'build', report);
      return { kind: 'unavailable', reason: reason ?? 'disabled', retryAfterSec: retry, report };
    }
    const seen = new Set((await this.db.query<{ post_id: number }>('SELECT post_id::int AS post_id FROM digest_items WHERE user_id = $1', [userId])).map(r => r.post_id));
    const excluded = { seen: 0, irrelevant: 0, duplicate: 0 };
    const dedupe = new Set<string>();
    const candidates: PostRow[] = [];
    for (const p of pool.values()) {
      if (seen.has(p.id)) { excluded.seen++; continue; }
      // Один ролик мог прийти под разными id (повтор или дубликат ссылки): сводим по ссылке или аккаунту+подписи.
      const k = p.url ?? `${p.account}|${(p.caption ?? '').toLowerCase()}`;
      if (dedupe.has(k)) { excluded.duplicate++; continue; }
      dedupe.add(k);
      if (!judgeRelevance(profile, p).ok) { excluded.irrelevant++; continue; }
      candidates.push(p);
    }
    const score = (p: PostRow) => relevance(profile, `${p.caption ?? ''} ${p.transcript ?? ''}`, p.views).score + Math.min(3, (p.viral_coef ?? 0) * 0.3);
    const ranked = candidates.map(p => ({ p, s: score(p) })).sort((a, b) => b.s - a.s || (b.p.views ?? 0) - (a.p.views ?? 0));
    const selected = ranked.slice(0, DIGEST_SIZE).map(r => r.p);
    const report: DigestReport = { ...base, unique: pool.size, excluded, relevant: candidates.length, selected: selected.length, shortage: null };
    report.shortage = selected.length < DIGEST_SIZE ? shortageText(report) : null;
    await this.saveReport(userId, opts.kind ?? 'build', report);
    return { kind: 'ok', posts: selected, stale, poolSize: pool.size, report };
  }

  private async saveReport(userId: number, kind: string, report: DigestReport) {
    await this.db.query('INSERT INTO digest_reports (user_id, kind, report) VALUES ($1,$2,$3::jsonb)', [userId, kind, JSON.stringify(report)]);
  }

  async markShown(userId: number, posts: PostRow[], digestId?: number) {
    for (const p of posts) await this.db.query('INSERT INTO digest_items (user_id, post_id, digest_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [userId, p.id, digestId ?? null]);
  }

  /** Предложение расширенного AI-поиска, если обычный дал меньше десяти и AI-поиск разрешён владельцем. Сам по себе ничего не запускает. */
  aiOffer(count: number): Reply[] {
    if (count >= DIGEST_SIZE || !this.trends.aiEnabled()) return [];
    return [{ text: `Подходящих роликов меньше десяти. Можно запустить расширенный AI-поиск: он платный (обычно 50 кредитов ≈ 5 ₽), выполняется несколько минут и запускается только после вашего подтверждения.`, buttons: [[{ text: '🔎 Расширенный AI-поиск', data: 'ai|ask' }]] }];
  }

  render(profile: Profile, posts: PostRow[], head: string, extra: { stale?: boolean; report?: DigestReport; offerAi?: boolean } = {}): Reply[] {
    const now = this.now();
    const note = [this.trends.mode === 'mock' ? MOCK_NOTE : '', extra.stale ? 'Показаны ранее сохранённые данные: обновить их сейчас не удалось.' : ''].filter(Boolean).join('\n');
    const why = extra.report?.shortage && posts.length < DIGEST_SIZE ? `\n${extra.report.shortage}` : '';
    const title = posts.length
      ? `${head}\nНайдено подходящих роликов: ${posts.length}${posts.length < DIGEST_SIZE ? ` (меньше ${DIGEST_SIZE}: остальные публикации не по вашей теме, поэтому не показаны)` : ''}.${why}`
      : `${head}\nНовых подходящих роликов сейчас нет. Мы не добавляем случайные публикации.${why}`;
    return [{ text: [title, note].filter(Boolean).join('\n') }, ...posts.map((p, i) => cardReply(profile, p, i + 1, posts.length, now)), ...(extra.offerAi ? this.aiOffer(posts.length) : [])];
  }

  /** Результаты расширенного AI-поиска для пользователя: тот же фильтр релевантности и исключение уже показанных; ничего «для количества». */
  async renderAi(userId: number, profile: Profile, postIds: number[]): Promise<Reply[]> {
    const posts = await this.trends.postsByIds(postIds);
    const seen = new Set((await this.db.query<{ post_id: number }>('SELECT post_id::int AS post_id FROM digest_items WHERE user_id = $1', [userId])).map(r => r.post_id));
    let irrelevant = 0, already = 0;
    const ok = posts.filter(p => { if (seen.has(p.id)) { already++; return false; } if (!judgeRelevance(profile, p).ok) { irrelevant++; return false; } return true; });
    const score = (p: PostRow) => relevance(profile, `${p.caption ?? ''} ${p.transcript ?? ''}`, p.views).score + Math.min(3, (p.viral_coef ?? 0) * 0.3);
    const picked = ok.sort((a, b) => score(b) - score(a)).slice(0, DIGEST_SIZE);
    await this.markShown(userId, picked);
    const note = `Найдено AI-поиском: ${posts.length}; не по теме: ${irrelevant}; уже показывались: ${already}.`;
    const head = picked.length ? `🔎 Расширенный AI-поиск завершён: подходящих роликов ${picked.length}.\n${note}` : `🔎 Расширенный AI-поиск завершён, но подходящих новых роликов нет.\n${note}\nСлучайные публикации мы не добавляем.`;
    return [{ text: [head, this.trends.mode === 'mock' ? MOCK_NOTE : ''].filter(Boolean).join('\n') }, ...picked.map((p, i) => cardReply(profile, p, i + 1, picked.length, this.now()))];
  }

  /** Есть ли сегодня уже сформированная непустая подборка. */
  async hasToday(userId: number): Promise<boolean> {
    const [r] = await this.db.query<{ n: number }>("SELECT jsonb_array_length(items)::int AS n FROM digest_deliveries WHERE user_id = $1 AND local_date = $2 AND items IS NOT NULL", [userId, moscow(this.now()).date]);
    return Boolean(r && r.n >= DIGEST_SIZE);
  }

  /**
   * «Актуальная подборка». Полная подборка за сегодня показывается как есть; неполная или пустая дополняется заново из общего кеша
   * (платный запрос выполняется только по истечении короткого срока пустой выдачи и в пределах суточного числа обновлений).
   */
  async current(userId: number, profile: Profile, kind: 'manual' | 'first'): Promise<Reply[]> {
    const day = moscow(this.now()).date;
    const [today] = await this.db.query<{ id: number; items: number[] | null; status: string }>(
      'SELECT id::int AS id, items, status FROM digest_deliveries WHERE user_id = $1 AND local_date = $2', [userId, day]);
    const have = today?.items ?? [];
    if (have.length >= DIGEST_SIZE) return this.render(profile, await this.trends.postsByIds(have), '🔥 Топ-10 Reels · подборка за сегодня');
    const built = await this.build(userId, profile, { kind });
    const stored = await this.trends.postsByIds(have);
    if (built.kind === 'unavailable') {
      if (stored.length) return this.render(profile, stored, '🔥 Топ-10 Reels · подборка за сегодня', { report: built.report });
      return [{ text: `Подборку сформировать не удалось: ${UNAVAILABLE_TEXT[built.reason]} Попробуйте позже — повторных платных запросов мы не делаем зря.` }];
    }
    const fresh = built.posts.slice(0, DIGEST_SIZE - stored.length);          // уже показанные сегодня исключены в build()
    const all = [...stored, ...fresh];
    const [row] = await this.db.query<{ id: number }>(
      `INSERT INTO digest_deliveries (user_id, local_date, kind, status, items, sent_at) VALUES ($1,$2,$3,'sent',$4::jsonb, now())
       ON CONFLICT (user_id, local_date) DO UPDATE SET items = EXCLUDED.items, status = 'sent', sent_at = now() RETURNING id::int AS id`,
      [userId, day, kind, JSON.stringify(all.map(p => p.id))]);
    await this.markShown(userId, fresh, row.id);
    const report = { ...built.report, selected: all.length };
    return this.render(profile, all, kind === 'first' ? '🔥 Ваша первая подборка Reels' : (stored.length ? '🔥 Топ-10 Reels · подборка за сегодня (дополнена)' : '🔥 Топ-10 Reels'), { stale: built.stale, report, offerAi: true });
  }
}
