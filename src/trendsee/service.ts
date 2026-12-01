import { createHash } from 'node:crypto';
import type { Db, Queryable } from '../db.js';
import { logError } from '../log.js';
import { getLimits } from '../costs.js';
import { NON_FINAL, TERMINAL_BAD, TERMINAL_OK, TrendseeError, priceFromWallet, walletSchema, type Diag, type Reel, type TrendseeAdapter, type Wallet } from './adapter.js';
import { normalizeQuery } from './relevance.js';

export interface TrendseeConfig {
  mode: 'disabled' | 'mock' | 'live';
  /** Разрешены ли платные операции в live (по умолчанию нет). */
  allowPaid: boolean;
  /** Подтверждено ли поставщиком хранение и повторное использование данных (по умолчанию нет). */
  allowCache: boolean;
  dailyCreditsCap: number;
  monthlyCreditsCap: number;
  cacheTtlHours: number;
  spyTtlHours: number;
  minViews: number;
  freshnessDays: number;
  maxResults: number;
  /** Пустая выдача кешируется коротко (часы), обновление — не чаще maxRefreshPerDay раз в сутки на запрос (каждое — отдельное платное обращение с новым ключом). */
  emptyTtlHours: number; maxRefreshPerDay: number;
  /** Расширенный AI-поиск (50 кредитов) — отдельное разрешение. creditRub — цена кредита в рублях (1 кредит = 0,10 ₽). */
  allowAiSearch: boolean; creditRub: number;
  /** Только для диагностики: хост адреса провайдера и признак наличия ключа (значения ключа здесь нет). */
  baseHost?: string; keyPresent?: boolean;
}
export const defaultTrendseeConfig: TrendseeConfig = {
  mode: 'mock', allowPaid: false, allowCache: false, dailyCreditsCap: 400, monthlyCreditsCap: 10000,
  cacheTtlHours: 24, spyTtlHours: 6, minViews: 10_000, freshnessDays: 90, maxResults: 12, emptyTtlHours: 6, maxRefreshPerDay: 2, allowAiSearch: false, creditRub: 0.1,
};

export interface PostRow {
  id: number; url: string | null; account: string | null; caption: string | null; taken_at: string | null;
  views: number | null; likes: number | null; comments: number | null; subscribers: number | null; evidence_reason: string | null;
  viral_coef?: number | null; transcript?: string | null; context_status?: string | null; reshares?: number | null;
}
export type Unavailable = 'disabled' | 'live_not_approved' | 'budget' | 'balance' | 'rate_limit' | 'provider_error' | 'busy' | 'price_unknown' | 'not_found' | 'auth' | 'network' | 'bad_request' | 'format' | 'refresh_limit' | 'ai_disabled';
export type SearchOutcome =
  | { kind: 'ok'; posts: PostRow[]; fromCache: boolean; stale: boolean; credits: number; key: string; meta?: Record<string, any> }
  | { kind: 'unavailable'; reason: Unavailable; retryAfterSec?: number };

const POST_COLS = 'id::int AS id, url, account, caption, taken_at, views, likes, comments, subscribers, evidence_reason, viral_coef, transcript, context_status, reshares';
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const uuidFrom = (s: string) => { const h = createHash('sha256').update(s).digest('hex'); return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`; };

export class TrendseeService {
  constructor(private readonly db: Db, readonly adapter: TrendseeAdapter | null, readonly cfg: TrendseeConfig, private readonly now: () => number = Date.now) {}

  get mode() { return this.cfg.mode; }
  /** Платные и сохраняющие данные операции разрешены только в mock или в одобренном live. */
  available(): { ok: true } | { ok: false; reason: Unavailable } {
    if (this.cfg.mode === 'disabled' || !this.adapter) return { ok: false, reason: 'disabled' };
    if (this.cfg.mode === 'live' && !(this.cfg.allowPaid && this.cfg.allowCache)) return { ok: false, reason: 'live_not_approved' };
    return { ok: true };
  }

  // ---------- состояние провайдера ----------
  private async blocked(): Promise<{ reason: Unavailable; retryAfterSec: number } | null> {
    const [row] = await this.db.query<{ value: { reason: Unavailable }; secs: number }>(
      "SELECT value, extract(epoch FROM (until - now()))::float8 AS secs FROM provider_state WHERE key = 'blocked' AND until > now()");
    return row ? { reason: row.value.reason, retryAfterSec: Math.ceil(row.secs) } : null;
  }
  private async block(reason: Unavailable, seconds: number) {
    await this.db.query(
      `INSERT INTO provider_state (key, value, until) VALUES ('blocked', $1::jsonb, now() + ($2 || ' seconds')::interval)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, until = EXCLUDED.until`, [JSON.stringify({ reason }), String(Math.ceil(seconds))]);
  }
  private async walletCached(): Promise<Wallet> {
    const [row] = await this.db.query<{ value: Wallet }>("SELECT value FROM provider_state WHERE key = 'wallet' AND until > now()");
    if (row) return row.value;
    const wallet = await this.adapter!.wallet();
    await this.record({ kind: 'api', op: 'account', status: 'done', credits: 0 });
    await this.db.query(
      "INSERT INTO provider_state (key, value, until) VALUES ('wallet', $1::jsonb, now() + interval '60 seconds') ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, until = EXCLUDED.until",
      [JSON.stringify(wallet)]);
    return wallet;
  }
  private async invalidateWallet() { await this.db.query("DELETE FROM provider_state WHERE key = 'wallet'"); }

  // ---------- журнал и бюджет ----------
  private async record(o: { kind: 'api' | 'cache_hit'; op: string; userId?: number | null; cacheKey?: string; status?: string; credits?: number }) {
    await this.db.query('INSERT INTO trendsee_ops (kind, op, mode, user_id, cache_key, status, credits) VALUES ($1,$2,$3,$4,$5,$6,$7)',
      [o.kind, o.op, this.cfg.mode, o.userId ?? null, o.cacheKey ?? null, o.status ?? 'done', o.credits ?? 0]);
  }
  /** Атомарно проверяет суточный и месячный лимиты кредитов и резервирует операцию. Возвращает id или причину отказа. */
  private async reserve(o: { op: string; userId: number | null; cacheKey: string; idem: string; quoted: number }): Promise<number | 'budget' | 'duplicate'> {
    await this.db.query("INSERT INTO provider_state (key) VALUES ('budget') ON CONFLICT DO NOTHING");
    return this.db.tx(async q => {
      await q.query("SELECT 1 FROM provider_state WHERE key = 'budget' FOR UPDATE");
      const spent = async (since: string) => Number((await q.query<{ s: number }>(
        `SELECT COALESCE(SUM(GREATEST(credits, CASE WHEN status IN ('reserved','unconfirmed') THEN credits_quoted ELSE 0 END)),0)::float8 AS s
         FROM trendsee_ops WHERE kind = 'api' AND status IN ('reserved','done','unconfirmed') AND mode = $1 AND created_at >= date_trunc('${since}', now())`, [this.cfg.mode]))[0].s);
      if (await spent('day') + o.quoted > this.cfg.dailyCreditsCap || await spent('month') + o.quoted > this.cfg.monthlyCreditsCap) return 'budget' as const;
      const dup = await q.query("SELECT 1 FROM trendsee_ops WHERE idem_key = $1 AND kind = 'api' AND status IN ('reserved','done')", [o.idem]);
      if (dup.length) return 'duplicate' as const;
      const [row] = await q.query<{ id: number }>(
        "INSERT INTO trendsee_ops (kind, op, mode, user_id, cache_key, idem_key, credits_quoted) VALUES ('api',$1,$2,$3,$4,$5,$6) RETURNING id::int AS id",
        [o.op, this.cfg.mode, o.userId, o.cacheKey, o.idem, o.quoted]);
      return row.id;
    });
  }
  private async settle(id: number, status: 'done' | 'failed' | 'unconfirmed', credits: number, http?: number, error?: unknown) {
    const d = error instanceof TrendseeError ? error.diag : undefined;
    await this.db.query('UPDATE trendsee_ops SET status = $2, credits = $3, http_status = $4, error_kind = $5, diag = $6::jsonb WHERE id = $1', [id, status, credits, http ?? null, d?.kind ?? (error ? 'unknown' : null), d ? JSON.stringify(d) : null]);
    // Один и тот же Idempotency-Key — максимум одно списание: повторы с этим ключом не умножают неподтверждённый расход в бюджете.
    if (status === 'unconfirmed') await this.db.query("UPDATE trendsee_ops SET status = 'superseded', credits = 0 WHERE id <> $1 AND status = 'unconfirmed' AND idem_key = (SELECT idem_key FROM trendsee_ops WHERE id = $1)", [id]);
  }
  /** Резервы упавшего процесса и неопределённые ответы остаются в бюджете (по цене из кошелька) до сверки; нулём не считаются. */
  async reconcileStale() {
    await this.db.query("UPDATE trendsee_ops SET status = 'unconfirmed', credits = credits_quoted WHERE kind = 'api' AND status = 'reserved' AND created_at < now() - interval '5 minutes'");
  }
  /** Списание возможно (таймаут, 5xx, неразобранный ответ на платный запрос) — расход нельзя считать нулевым. */
  private uncertain(error: unknown) { return error instanceof TrendseeError ? error.charged === 'maybe' : true; }
  private async idemFor(cacheKey: string, fallback: string): Promise<string> {
    const [row] = await this.db.query<{ idem_key: string }>("SELECT idem_key FROM trendsee_ops WHERE cache_key = $1 AND status = 'unconfirmed' AND created_at > now() - interval '48 hours' ORDER BY id DESC LIMIT 1", [cacheKey]);
    return row?.idem_key ?? fallback; // повтор с тем же ключом: провайдер не спишет второй раз
  }
  private async supersede(idem: string) { await this.db.query("UPDATE trendsee_ops SET status = 'superseded', credits = 0 WHERE idem_key = $1 AND status = 'unconfirmed'", [idem]); }
  /** Классификация ошибки провайдера: причина для пользователя, время ожидания и срок блокировки повторных платных попыток. */
  handleError(error: unknown): { reason: Unavailable; retryAfterSec?: number; block: number; diag?: Diag } {
    if (!(error instanceof TrendseeError)) return { reason: 'provider_error', retryAfterSec: 300, block: 300 };
    const d = error.diag;
    switch (d.kind) {
      case 'balance': return { reason: 'balance', retryAfterSec: 6 * 3600, block: 6 * 3600, diag: d };
      case 'rate_limit': { const s = error.retryAfter ?? 30; return { reason: 'rate_limit', retryAfterSec: s, block: s, diag: d }; }
      case 'not_found': return { reason: 'not_found', block: 0, diag: d };
      case 'auth': return { reason: 'auth', retryAfterSec: 900, block: 900, diag: d };            // ключ/права: повторы бесполезны до исправления
      case 'bad_request': return { reason: 'bad_request', retryAfterSec: 3600, block: 3600, diag: d };
      case 'format': return { reason: 'format', retryAfterSec: 3600, block: 3600, diag: d };      // формат ответа несовместим: нужен код, а не время
      case 'redirect': return { reason: 'bad_request', retryAfterSec: 3600, block: 3600, diag: d };
      case 'network': return { reason: 'network', retryAfterSec: 120, block: d.network === 'timeout' || d.network === 'reset' ? 120 : 300, diag: d };
      default: return { reason: 'provider_error', retryAfterSec: 300, block: 300, diag: d };
    }
  }
  /** Диагностическая запись об ошибке: только статус, класс и безопасная форма ответа (без ключей и значений). */
  private async logFailure(scope: string, error: unknown, extra: Record<string, unknown> = {}) {
    const d = error instanceof TrendseeError ? error.diag : undefined;
    await logError(this.db, scope, d ? `Trendsee ${d.kind} HTTP ${d.status}${d.network ? ` ${d.network}` : ''}` : error, { details: { ...extra, ...(d ?? {}) } });
  }
  /** Баланс и цены с классификацией ошибки: сбой GET /v1/account больше не приводит к необработанному исключению. */
  private async walletOrFail(): Promise<{ wallet: Wallet } | { fail: Unavailable; retryAfterSec?: number }> {
    try { return { wallet: await this.walletCached() }; } catch (error) {
      const info = this.handleError(error);
      const d = error instanceof TrendseeError ? error.diag : undefined;
      await this.db.query("INSERT INTO trendsee_ops (kind, op, mode, status, http_status, error_kind, diag) VALUES ('api','account',$1,'failed',$2,$3,$4::jsonb)", [this.cfg.mode, d?.status || null, d?.kind ?? 'unknown', d ? JSON.stringify(d) : null]);
      if (info.block) await this.block(info.reason, info.block);
      await this.logFailure('trendsee.account', error);
      return { fail: info.reason, retryAfterSec: info.retryAfterSec };
    }
  }

  // ---------- посты ----------
  private async storePosts(q: Queryable, reels: Reel[], extra: { subscribers?: number | null; account?: string } = {}): Promise<number[]> {
    const ids: number[] = [];
    for (const r of reels) {
      const [row] = await q.query<{ id: number }>(
        `INSERT INTO trend_posts (provider_post_id, mode, url, account, caption, taken_at, views, likes, comments, subscribers, evidence_reason, viral_coef, transcript, context_status, reshares, preview_url)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
         ON CONFLICT (mode, provider_post_id) DO UPDATE SET views = EXCLUDED.views, likes = EXCLUDED.likes, comments = EXCLUDED.comments,
           subscribers = COALESCE(EXCLUDED.subscribers, trend_posts.subscribers), viral_coef = COALESCE(EXCLUDED.viral_coef, trend_posts.viral_coef),
           transcript = COALESCE(EXCLUDED.transcript, trend_posts.transcript), context_status = COALESCE(EXCLUDED.context_status, trend_posts.context_status), fetched_at = now()
         RETURNING id::int AS id`,
        [r.post_id, this.cfg.mode, r.social_url ?? null, extra.account ?? r.blogger_username ?? null, (r.caption ?? r.caption_excerpt ?? null)?.slice(0, 500) ?? null,
          r.taken_at && !Number.isNaN(Date.parse(r.taken_at)) ? r.taken_at : null, r.play_count ?? null, r.like_count ?? null, r.comment_count ?? null,
          extra.subscribers ?? r.subscribers_count ?? null, r.evidence_reason ?? null, r.viral_coef ?? null, r.transcription_excerpt?.slice(0, 600) ?? null, r.context_status ?? null, r.reshare_count ?? null, r.preview_url ?? null]);
      ids.push(row.id);
    }
    return [...new Set(ids)];
  }
  async postsByIds(ids: number[]): Promise<PostRow[]> {
    if (!ids.length) return [];
    const rows = await this.db.query<PostRow>(`SELECT ${POST_COLS} FROM trend_posts WHERE id = ANY($1::bigint[])`, [ids]);
    const by = new Map(rows.map(r => [r.id, r]));
    return ids.map(id => by.get(id)).filter((r): r is PostRow => Boolean(r)).map(r => ({ ...r, taken_at: r.taken_at ? new Date(r.taken_at).toISOString() : null }));
  }

  private async cacheRow(key: string) {
    const [row] = await this.db.query<{ payload: number[]; fresh: boolean; status: string; credits: number; meta: Record<string, any> | null; attempts: number }>(
      "SELECT payload, (status = 'ready' AND expires_at > now()) AS fresh, status, credits, meta, attempts FROM trend_cache WHERE cache_key = $1", [key]);
    return row;
  }
  private async serveCache(key: string, userId: number | null, op: string, stale: boolean): Promise<SearchOutcome | null> {
    const row = await this.cacheRow(key);
    if (!row || row.status === 'pending' || !Array.isArray(row.payload)) return null;
    if (!stale && !row.fresh) return null;
    await this.db.query('UPDATE trend_cache SET hits = hits + 1 WHERE cache_key = $1', [key]);
    await this.record({ kind: 'cache_hit', op, userId, cacheKey: key });
    return { kind: 'ok', posts: await this.postsByIds(row.payload), fromCache: true, stale: !row.fresh, credits: 0, key, meta: row.meta ?? undefined };
  }

  /** Общий поиск трендов: один платный запрос на нормализованный запрос независимо от числа пользователей. */
  async search(userId: number, queryText: string, opts: { days?: number } = {}): Promise<SearchOutcome> {
    const query = normalizeQuery(queryText);
    const days = opts.days ?? this.cfg.freshnessDays;
    const key = `trend:${this.cfg.mode}:${query}:${days}d:${this.cfg.minViews}`; // режим в ключе: mock-данные не попадут в live
    const hit = await this.serveCache(key, userId, 'evidence_research', false);
    if (hit) return hit;
    const stale = async (reason: Unavailable, retryAfterSec?: number): Promise<SearchOutcome> =>
      (await this.serveCache(key, userId, 'evidence_research', true)) ?? { kind: 'unavailable', reason, retryAfterSec };

    const av = this.available();
    if (!av.ok) return stale(av.reason);
    const block = await this.blocked();
    if (block) return stale(block.reason, block.retryAfterSec);

    await this.db.query(
      "INSERT INTO trend_cache (cache_key, niche, subniche, period, provider, status, query_text, mode, payload) VALUES ($1,'shared',$2,'30d','trendsee','pending',$2,$3,'[]'::jsonb) ON CONFLICT DO NOTHING",
      [key, query, this.cfg.mode]);
    const got = await this.db.query(
      `UPDATE trend_cache SET lock_until = now() + interval '60 seconds' WHERE cache_key = $1
       AND (lock_until IS NULL OR lock_until < now()) AND (retry_after IS NULL OR retry_after < now()) RETURNING 1`, [key]);
    if (!got.length) {
      for (let i = 0; i < 20; i++) { // другой процесс уже выполняет такой же платный запрос — ждём его результат
        await sleep(50);
        const waited = await this.serveCache(key, userId, 'evidence_research', false);
        if (waited) return waited;
      }
      return stale('busy', 30);
    }
    const unlock = (extra = '') => this.db.query(`UPDATE trend_cache SET lock_until = NULL${extra} WHERE cache_key = $1`, [key]);
    try {
      const again = await this.serveCache(key, userId, 'evidence_research', false); // могли заполнить, пока брали блокировку
      if (again) { await unlock(); return again; }
      const w = await this.walletOrFail();
      if ('fail' in w) { await unlock(); return stale(w.fail, w.retryAfterSec); }
      const wallet = w.wallet;
      const quoted = priceFromWallet(wallet, 'evidence_research', this.cfg.maxResults);
      if (quoted === null) { await unlock(); return stale('price_unknown'); }
      if (wallet.available_balance < quoted) { await this.block('balance', 6 * 3600); await unlock(); return stale('balance', 6 * 3600); }
      await this.reconcileStale();
      // Контролируемое обновление: повтор того же запроса после истечения короткого срока пустой выдачи — это НОВОЕ платное обращение
      // (новый ключ идемпотентности), поэтому оно ограничено maxRefreshPerDay в сутки; ключ того же «номера попытки» не списывается дважды.
      const day = new Date(this.now()).toISOString().slice(0, 10);
      const prev = await this.cacheRow(key);
      const attemptToday = prev?.meta?.attemptDay === day ? prev.attempts : 0;
      if (attemptToday >= this.cfg.maxRefreshPerDay) { await unlock(); return stale('refresh_limit'); }
      const idem = await this.idemFor(key, uuidFrom(`evidence:${key}:${day}:${attemptToday}`));
      const op = await this.reserve({ op: 'evidence_research', userId, cacheKey: key, idem, quoted });
      if (op === 'budget') { await unlock(); return stale('budget'); }
      if (op === 'duplicate') { await unlock(); return stale('busy', 30); }
      try {
        const res = await this.adapter!.evidence({ query, max_results: this.cfg.maxResults, freshness_days: days, min_views: this.cfg.minViews }, idem);
        // Неуспешный или нефинальный статус — не «пустая выдача». Платный POST мог быть принят, поэтому расход остаётся неподтверждённым.
        if (res.status !== TERMINAL_OK) {
          throw new TrendseeError(502, undefined, { kind: 'provider_error', status: 200, code: `status_${res.status}`, message: `операция завершилась статусом «${res.status}», а не «succeeded»`, path: '/v1/evidence-research', bodyKind: 'json' }, 'maybe');
        }
        await this.settle(op, 'done', res.price_units);
        await this.supersede(idem);
        await this.invalidateWallet();
        const ids = await this.db.tx(q => this.storePosts(q, res.items));
        const empty = res.items.length === 0;
        const meta = { status: res.status, candidate_count: res.candidate_count ?? null, result_count: res.result_count ?? null, returned: res.items.length, stored: ids.length, searched_queries: res.searched_queries ?? [query],
          evidence_level: res.evidence_level ?? null, independent_authors: res.independent_authors ?? null, days, minViews: this.cfg.minViews, credits: res.price_units, attemptDay: day, at: new Date(this.now()).toISOString(),
          mismatch: res.result_count != null && res.result_count !== res.items.length };
        await this.db.query(
          `UPDATE trend_cache SET status = 'ready', payload = $2::jsonb, fetched_at = now(), expires_at = now() + ($3 || ' hours')::interval,
             credits = credits + $4, lock_until = NULL, retry_after = NULL, meta = $5::jsonb, attempts = $6, empty = $7 WHERE cache_key = $1`,
          [key, JSON.stringify(ids), String(empty ? this.cfg.emptyTtlHours : this.cfg.cacheTtlHours), res.price_units, JSON.stringify(meta), attemptToday + 1, empty]);
        return { kind: 'ok', posts: await this.postsByIds(ids), fromCache: false, stale: false, credits: res.price_units, key, meta };
      } catch (error) {
        const info = this.handleError(error);
        await this.settle(op, this.uncertain(error) ? 'unconfirmed' : 'failed', this.uncertain(error) ? quoted : 0, error instanceof TrendseeError ? error.status : 503, error);
        await this.logFailure('trendsee.live', error, { op: 'evidence_research' });
        if (info.block) await this.block(info.reason, info.block);
        if (!(error instanceof TrendseeError)) await logError(this.db, 'trendsee.search', error, { details: { key } });
        await unlock(info.reason === 'rate_limit' ? `, retry_after = now() + interval '${Math.max(1, info.retryAfterSec ?? 30)} seconds'` : '');
        return stale(info.reason, info.retryAfterSec);
      }
    } catch (error) {
      await unlock().catch(() => undefined);
      throw error;
    }
  }

  // ---------- диагностика (бесплатная) ----------
  async clearBlock() { await this.db.query("DELETE FROM provider_state WHERE key IN ('blocked','wallet')"); }

  /** Проверка подключения без списания кредитов: единственный внешний вызов — GET /v1/account. Платные поиски не выполняются. */
  async status() {
    const cfg = this.cfg;
    const out: any = { mode: cfg.mode, baseHost: cfg.baseHost ?? null, keyPresent: Boolean(cfg.keyPresent), allowPaid: cfg.allowPaid, allowCache: cfg.allowCache,
      caps: { daily: cfg.dailyCreditsCap, monthly: cfg.monthlyCreditsCap }, available: this.available(), blocked: await this.blocked(), account: null as any };
    if (this.adapter && cfg.mode !== 'disabled') {
      const t0 = Date.now();
      try {
        const w = await this.adapter.wallet();
        await this.record({ kind: 'api', op: 'account', status: 'done', credits: 0 });
        out.account = { ok: true, ms: Date.now() - t0, balance: w.available_balance, prices: w.operation_prices, evidenceQuote: priceFromWallet(w, 'evidence_research', cfg.maxResults), addQuote: priceFromWallet(w, 'spy_blogger_add') };
      } catch (error) {
        const d = error instanceof TrendseeError ? error.diag : { kind: 'unknown', status: 0 };
        await this.db.query("INSERT INTO trendsee_ops (kind, op, mode, status, http_status, error_kind, diag) VALUES ('api','account',$1,'failed',$2,$3,$4::jsonb)", [cfg.mode, d.status || null, d.kind, JSON.stringify(d)]);
        await this.logFailure('trendsee.account', error);
        out.account = { ok: false, ms: Date.now() - t0, diag: d };
      }
    }
    const sum = async (since: string) => Number((await this.db.query<{ s: number }>(`SELECT COALESCE(SUM(GREATEST(credits, CASE WHEN status IN ('reserved','unconfirmed') THEN credits_quoted ELSE 0 END)),0)::float8 AS s FROM trendsee_ops WHERE kind = 'api' AND status IN ('reserved','done','unconfirmed') AND mode = $1 AND created_at >= date_trunc('${since}', now())`, [cfg.mode]))[0].s);
    out.spent = { day: await sum('day'), month: await sum('month') };
    out.unconfirmed = (await this.db.query<{ n: number; c: number }>("SELECT count(*)::int AS n, COALESCE(sum(credits_quoted),0)::int AS c FROM trendsee_ops WHERE kind = 'api' AND status IN ('reserved','unconfirmed')"))[0];
    out.recent = await this.db.query("SELECT id::int AS id, op, status, credits_quoted AS quoted, credits, http_status, error_kind, diag->>'code' AS code, to_char(created_at AT TIME ZONE 'UTC', 'MM-DD HH24:MI') AS at FROM trendsee_ops WHERE kind = 'api' ORDER BY id DESC LIMIT 8");
    out.errors = await this.db.query("SELECT error_kind, diag->>'code' AS code, diag->'fields' AS fields, http_status, to_char(created_at AT TIME ZONE 'UTC', 'MM-DD HH24:MI') AS at FROM trendsee_ops WHERE kind = 'api' AND error_kind IS NOT NULL ORDER BY id DESC LIMIT 3");
    out.cache = await this.db.query("SELECT query_text AS q, empty, attempts, meta, to_char(expires_at AT TIME ZONE 'UTC', 'MM-DD HH24:MI') AS exp FROM trend_cache WHERE cache_key LIKE 'trend:%' ORDER BY fetched_at DESC NULLS LAST LIMIT 6");
    out.ai = await this.db.query("SELECT status, count(*)::int AS n, COALESCE(sum(result_count),0)::int AS res FROM ai_searches GROUP BY status");
    out.creditRub = cfg.creditRub;
    out.posts = (await this.db.query<{ n: number }>('SELECT count(*)::int AS n FROM trend_posts WHERE mode = $1', [cfg.mode]))[0].n;
    return out;
  }

  // ---------- бюджет (чтение) ----------
  async spent(since: 'day' | 'month'): Promise<number> {
    return Number((await this.db.query<{ s: number }>(`SELECT COALESCE(SUM(GREATEST(credits, CASE WHEN status IN ('reserved','unconfirmed') THEN credits_quoted ELSE 0 END)),0)::float8 AS s FROM trendsee_ops WHERE kind = 'api' AND status IN ('reserved','done','unconfirmed') AND mode = $1 AND created_at >= date_trunc('${since}', now())`, [this.cfg.mode]))[0].s);
  }
  /** Сколько кредитов ещё можно потратить по суточному и месячному лимитам (лимиты не меняются кодом). */
  async remaining() { const [d, m] = [await this.spent('day'), await this.spent('month')]; return { day: Math.max(0, this.cfg.dailyCreditsCap - d), month: Math.max(0, this.cfg.monthlyCreditsCap - m), spentDay: d, spentMonth: m }; }

  // ---------- расширенный AI-поиск (платный, асинхронный) ----------
  /** AI-поиск разрешён отдельным флагом поверх разрешения платных операций. */
  aiEnabled(): boolean { return this.cfg.allowAiSearch && this.available().ok && this.adapter !== null; }
  aiQueryKey(query: string) { return `ai:${this.cfg.mode}:${normalizeQuery(query)}:RU:${new Date(this.now()).toISOString().slice(0, 10)}`; }

  /** Предпросмотр без списаний: цена из кошелька, баланс, остаток бюджета, можно ли использовать уже готовый результат. */
  async aiPreview(user: { id: number; plan: string }, query: string): Promise<
    | { ok: true; query: string; quote: number; rub: number; balance: number; remaining: { day: number; month: number }; reuse: 'none' | 'ready' | 'running'; userLimit: number; usedToday: number }
    | { ok: false; reason: Unavailable; message: string; quote?: number; remaining?: { day: number; month: number }; balance?: number }> {
    if (!this.cfg.allowAiSearch) return { ok: false, reason: 'ai_disabled', message: 'Расширенный AI-поиск не включён владельцем.' };
    const av = this.available(); if (!av.ok) return { ok: false, reason: av.reason, message: 'Источник трендов недоступен.' };
    const block = await this.blocked(); if (block) return { ok: false, reason: block.reason, message: `Источник временно недоступен (${block.reason}).` };
    const key = this.aiQueryKey(query);
    const [row] = await this.db.query<{ status: string; completed_at: string | null }>('SELECT status, completed_at FROM ai_searches WHERE query_key = $1', [key]);
    const reuse = row?.status === 'succeeded' ? 'ready' : row && ['creating', 'queued', 'waiting_for_capacity', 'running'].includes(row.status) ? 'running' : 'none';
    const limits = await getLimits(this.db, user.plan, user.id);
    const userLimit = limits.ai_searches_per_day ?? 1;
    const [{ n }] = await this.db.query<{ n: number }>("SELECT count(*)::int AS n FROM ai_search_waiters WHERE user_id = $1 AND created_at >= date_trunc('day', now())", [user.id]);
    const w = await this.walletOrFail();
    if ('fail' in w) return { ok: false, reason: w.fail, message: 'Не удалось получить цену и баланс у поставщика.' };
    const quote = priceFromWallet(w.wallet, 'ai_search');
    if (quote === null) return { ok: false, reason: 'price_unknown', message: 'Поставщик не сообщил цену AI-поиска.' };
    const remaining = await this.remaining();
    const base = { quote, remaining, balance: w.wallet.available_balance };
    if (n >= userLimit) return { ok: false, reason: 'refresh_limit', message: `Лимит AI-поисков на сегодня исчерпан (${userLimit}).`, ...base };
    if (reuse === 'none') {
      if (w.wallet.available_balance < quote) return { ok: false, reason: 'balance', message: `Баланса у поставщика не хватает: нужно ${quote}, доступно ${w.wallet.available_balance} кредитов.`, ...base };
      if (remaining.day < quote) return { ok: false, reason: 'budget', message: `Суточный бюджет исчерпан: осталось ${remaining.day} из ${this.cfg.dailyCreditsCap} кредитов, AI-поиск стоит ${quote}.`, ...base };
      if (remaining.month < quote) return { ok: false, reason: 'budget', message: `Месячный бюджет исчерпан: осталось ${remaining.month} из ${this.cfg.monthlyCreditsCap} кредитов, AI-поиск стоит ${quote}.`, ...base };
    }
    return { ok: true, query, quote: reuse === 'none' ? quote : 0, rub: (reuse === 'none' ? quote : 0) * this.cfg.creditRub, balance: w.wallet.available_balance, remaining, reuse, userLimit, usedToday: n };
  }

  /** Запуск после подтверждения пользователем. Один и тот же запрос в сутки — одна платная операция на всех; повтор с тем же ключом не тарифицируется. */
  async startAiSearch(user: { id: number; plan: string }, query: string): Promise<{ kind: 'started' | 'attached' | 'ready'; searchId: number; postIds?: number[] } | { kind: 'unavailable'; reason: Unavailable; message: string }> {
    const pre = await this.aiPreview(user, query);
    if (!pre.ok) return { kind: 'unavailable', reason: pre.reason, message: pre.message };
    const key = this.aiQueryKey(query);
    const attach = async (id: number) => { await this.db.query('INSERT INTO ai_search_waiters (search_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, user.id]); };
    const [existing] = await this.db.query<{ id: number; status: string; results: number[] | null }>('SELECT id::int AS id, status, results FROM ai_searches WHERE query_key = $1', [key]);
    if (existing) {
      await attach(existing.id);
      if (existing.status === 'succeeded') return { kind: 'ready', searchId: existing.id, postIds: existing.results ?? [] };
      if (['failed', 'canceled', 'timeout', 'error'].includes(existing.status)) return { kind: 'unavailable', reason: 'provider_error', message: 'Сегодняшний AI-поиск по этому запросу уже завершился неудачей; повторная платная попытка возможна завтра.' };
      return { kind: 'attached', searchId: existing.id };
    }
    const [row] = await this.db.query<{ id: number }>("INSERT INTO ai_searches (query_key, query, mode, created_by) VALUES ($1,$2,$3,$4) ON CONFLICT (query_key) DO NOTHING RETURNING id::int AS id", [key, query, this.cfg.mode, user.id]);
    if (!row) { const [e] = await this.db.query<{ id: number }>('SELECT id::int AS id FROM ai_searches WHERE query_key = $1', [key]); await attach(e.id); return { kind: 'attached', searchId: e.id }; }
    const idem = uuidFrom(`ai-search:${key}`);
    const op = await this.reserve({ op: 'ai_search', userId: user.id, cacheKey: key, idem, quoted: pre.quote });
    if (op === 'budget' || op === 'duplicate') {
      await this.db.query('DELETE FROM ai_searches WHERE id = $1', [row.id]);
      return { kind: 'unavailable', reason: op === 'budget' ? 'budget' : 'busy', message: op === 'budget' ? 'Бюджет на платные операции исчерпан.' : 'Такой AI-поиск уже выполняется.' };
    }
    try {
      const r = await this.adapter!.aiSearchCreate(query, ['RU'], idem);
      await this.settle(op, 'done', r.price_units);
      await this.invalidateWallet();
      await this.db.query("UPDATE ai_searches SET provider_id = $2, status = $3, price_units = $4, op_id = $5, error_code = $6 WHERE id = $1", [row.id, r.id, r.status, r.price_units, op, r.error_code ?? null]);
      await attach(row.id);
      return { kind: 'started', searchId: row.id };
    } catch (error) {
      const info = this.handleError(error);
      await this.settle(op, this.uncertain(error) ? 'unconfirmed' : 'failed', this.uncertain(error) ? pre.quote : 0, error instanceof TrendseeError ? error.status : 503, error);
      await this.logFailure('trendsee.ai_search', error, { op: 'ai_search' });
      if (info.block) await this.block(info.reason, info.block);
      // Повтор в тот же день запрещён ключом запроса, если провайдер мог принять операцию; при заведомом отказе строку можно освободить.
      if (error instanceof TrendseeError && error.charged === 'no') await this.db.query('DELETE FROM ai_searches WHERE id = $1', [row.id]);
      else await this.db.query("UPDATE ai_searches SET status = 'error', last_error = $2 WHERE id = $1", [row.id, info.reason]);
      return { kind: 'unavailable', reason: info.reason, message: 'Не удалось запустить AI-поиск.' };
    }
  }

  /** Опрос незавершённых AI-поисков (бесплатный GET). Возвращает завершившиеся с ожидающими пользователями. */
  async pollAiSearches(): Promise<{ searchId: number; status: string; postIds: number[]; errorCode: string | null; users: { userId: number; chatId: number }[] }[]> {
    if (!this.adapter || !this.available().ok) return [];
    const rows = await this.db.query<{ id: number; provider_id: string; status: string; created_at_secs: number; op_id: number | null }>(
      `SELECT id::int AS id, provider_id, status, extract(epoch FROM (now() - created_at))::int AS created_at_secs, op_id::int AS op_id FROM ai_searches
       WHERE provider_id IS NOT NULL AND status IN ('queued','waiting_for_capacity','running','creating') AND (polled_at IS NULL OR polled_at < now()) ORDER BY id LIMIT 5`);
    for (const r of rows) {
      try {
        const st = await this.adapter.aiSearchGet(r.provider_id);
        let status = st.status;
        let ids: number[] | null = null;
        if (status === TERMINAL_OK) {
          // Результаты читаются страницами (limit ≤ 30, непрозрачный cursor); читаем не более трёх страниц.
          const items: Reel[] = []; let cursor: string | undefined;
          for (let page = 0; page < 3; page++) { const pg = await this.adapter.aiSearchResults(r.provider_id, cursor); items.push(...pg.items); cursor = pg.next_cursor ?? undefined; if (!cursor) break; }
          ids = await this.db.tx(q => this.storePosts(q, items));
        }
        if (!ids && NON_FINAL.includes(status) && r.created_at_secs > 20 * 60) {  // поиск не завершился за 20 минут: расход остаётся неподтверждённым
          status = 'timeout';
          if (r.op_id) await this.db.query("UPDATE trendsee_ops SET status = 'unconfirmed', error_kind = 'ai_timeout' WHERE id = $1 AND status = 'done'", [r.op_id]);
        }
        if (TERMINAL_BAD.includes(status) && r.op_id) await this.db.query("UPDATE trendsee_ops SET error_kind = $2 WHERE id = $1", [r.op_id, `ai_${status}`]);
        await this.db.query("UPDATE ai_searches SET status = $2, result_count = $3, error_code = $4, results = COALESCE($5::jsonb, results), polled_at = now() + interval '8 seconds', completed_at = CASE WHEN $2 IN ('succeeded','failed','canceled','timeout') THEN now() ELSE completed_at END WHERE id = $1",
          [r.id, status, st.result_count, st.error_code ?? null, ids ? JSON.stringify(ids) : null]);
      } catch (error) {
        const wait = error instanceof TrendseeError && error.diag.kind === 'rate_limit' ? (error.retryAfter ?? 30) : 30;
        await this.db.query("UPDATE ai_searches SET polled_at = now() + ($2 || ' seconds')::interval, last_error = $3 WHERE id = $1", [r.id, String(wait), error instanceof TrendseeError ? error.diag.kind : 'unknown']);
        await this.logFailure('trendsee.ai_poll', error, { searchId: r.id });
      }
    }
    // Завершённые поиски с ещё не уведомлёнными пользователями.
    const done = await this.db.query<{ id: number; status: string; results: number[] | null; error_code: string | null }>(
      `SELECT DISTINCT s.id::int AS id, s.status, s.results, s.error_code FROM ai_searches s JOIN ai_search_waiters w ON w.search_id = s.id
       WHERE s.status IN ('succeeded','failed','canceled','timeout') AND NOT w.notified ORDER BY s.id LIMIT 10`);
    const out = [];
    for (const d of done) {
      const users = await this.db.query<{ user_id: number; chat_id: number }>('SELECT w.user_id::int AS user_id, u.chat_id::float8 AS chat_id FROM ai_search_waiters w JOIN users u ON u.id = w.user_id WHERE w.search_id = $1 AND NOT w.notified', [d.id]);
      out.push({ searchId: d.id, status: d.status, postIds: d.results ?? [], errorCode: d.error_code, users: users.map(u => ({ userId: u.user_id, chatId: Number(u.chat_id) })) });
    }
    return out;
  }
  async markAiNotified(searchId: number, userId: number) { await this.db.query('UPDATE ai_search_waiters SET notified = true WHERE search_id = $1 AND user_id = $2', [searchId, userId]); }

  // ---------- конкуренты ----------
  /** Подключает публичный аккаунт на уровне ключа провайдера один раз для всех пользователей. */
  async connectBlogger(userId: number, username: string): Promise<{ ok: true; bloggerId: number; subscribers: number | null; credits: number } | { ok: false; reason: Unavailable; retryAfterSec?: number }> {
    const [known] = await this.db.query<{ provider_blogger_id: number; subscribers: number | null }>(
      'SELECT provider_blogger_id::float8 AS provider_blogger_id, subscribers FROM provider_bloggers WHERE username = $1 AND mode = $2', [username, this.cfg.mode]);
    if (known) return { ok: true, bloggerId: Number(known.provider_blogger_id), subscribers: known.subscribers, credits: 0 };
    const av = this.available();
    if (!av.ok) return { ok: false, reason: av.reason };
    const block = await this.blocked();
    if (block) return { ok: false, ...block };
    const w = await this.walletOrFail();
    if ('fail' in w) return { ok: false, reason: w.fail, retryAfterSec: w.retryAfterSec };
    const wallet = w.wallet;
    const quoted = priceFromWallet(wallet, 'spy_blogger_add');
    if (quoted === null) return { ok: false, reason: 'price_unknown' };
    if (wallet.available_balance < quoted) { await this.block('balance', 6 * 3600); return { ok: false, reason: 'balance', retryAfterSec: 6 * 3600 }; }
    await this.reconcileStale();
    const idem = uuidFrom(`spy-add:${this.cfg.mode}:${username}`);
    const op = await this.reserve({ op: 'spy_blogger_add', userId, cacheKey: `spy-add:${username}`, idem, quoted });
    if (op === 'budget') return { ok: false, reason: 'budget' };
    if (op === 'duplicate') return { ok: false, reason: 'busy', retryAfterSec: 30 };
    try {
      const res = await this.adapter!.addBlogger(`https://www.instagram.com/${username}/`, idem);
      await this.settle(op, 'done', res.already_tracked ? 0 : res.price_units);
      await this.supersede(idem);
      await this.invalidateWallet();
      await this.db.query(
        'INSERT INTO provider_bloggers (username, provider_blogger_id, mode, subscribers) VALUES ($1,$2,$3,$4) ON CONFLICT (username) DO UPDATE SET subscribers = EXCLUDED.subscribers',
        [username, res.blogger.blogger_id, this.cfg.mode, res.blogger.subscribers_count ?? null]);
      return { ok: true, bloggerId: res.blogger.blogger_id, subscribers: res.blogger.subscribers_count ?? null, credits: res.already_tracked ? 0 : res.price_units };
    } catch (error) {
      const info = this.handleError(error);
      await this.settle(op, this.uncertain(error) ? 'unconfirmed' : 'failed', this.uncertain(error) ? quoted : 0, error instanceof TrendseeError ? error.status : 503, error);
        await this.logFailure('trendsee.live', error, { op: 'spy_blogger_add' });
      if (info.block) await this.block(info.reason, info.block);
      return { ok: false, reason: info.reason, retryAfterSec: info.retryAfterSec };
    }
  }

  /** Публикации подключённого аккаунта. Чтение не тарифицируется, но кешируется и учитывается как API-запрос. */
  async spyPosts(userId: number, username: string): Promise<SearchOutcome> {
    const key = `spy:${this.cfg.mode}:${username}`;
    const hit = await this.serveCache(key, userId, 'spy_posts', false);
    if (hit) return hit;
    const connected = await this.connectBlogger(userId, username);
    if (!connected.ok) return (await this.serveCache(key, userId, 'spy_posts', true)) ?? { kind: 'unavailable', reason: connected.reason, retryAfterSec: connected.retryAfterSec };
    try {
      const reels = await this.adapter!.posts(connected.bloggerId);
      await this.record({ kind: 'api', op: 'spy_posts', userId, cacheKey: key, credits: 0 });
      const ids = await this.db.tx(q => this.storePosts(q, reels, { subscribers: connected.subscribers, account: username }));
      await this.db.query(
        `INSERT INTO trend_cache (cache_key, niche, subniche, period, provider, status, query_text, mode, payload, fetched_at, expires_at)
         VALUES ($1,'spy',$2,'recent','trendsee','ready',$2,$3,$4::jsonb, now(), now() + ($5 || ' hours')::interval)
         ON CONFLICT (cache_key) DO UPDATE SET payload = EXCLUDED.payload, status = 'ready', fetched_at = now(), expires_at = EXCLUDED.expires_at`,
        [key, username, this.cfg.mode, JSON.stringify(ids), String(this.cfg.spyTtlHours)]);
      return { kind: 'ok', posts: await this.postsByIds(ids), fromCache: false, stale: false, credits: 0, key };
    } catch (error) {
      const info = this.handleError(error);
      if (info.block) await this.block(info.reason, info.block);
      return (await this.serveCache(key, userId, 'spy_posts', true)) ?? { kind: 'unavailable', reason: info.reason, retryAfterSec: info.retryAfterSec };
    }
  }
}
