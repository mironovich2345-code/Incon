import { createHash } from 'node:crypto';
import type { Db, Queryable } from '../db.js';
import { logError } from '../log.js';
import { TrendseeError, priceFromWallet, walletSchema, type Diag, type Reel, type TrendseeAdapter, type Wallet } from './adapter.js';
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
  /** Только для диагностики: хост адреса провайдера и признак наличия ключа (значения ключа здесь нет). */
  baseHost?: string; keyPresent?: boolean;
}
export const defaultTrendseeConfig: TrendseeConfig = {
  mode: 'mock', allowPaid: false, allowCache: false, dailyCreditsCap: 400, monthlyCreditsCap: 10000,
  cacheTtlHours: 24, spyTtlHours: 6, minViews: 5000, freshnessDays: 30, maxResults: 12,
};

export interface PostRow {
  id: number; url: string | null; account: string | null; caption: string | null; taken_at: string | null;
  views: number | null; likes: number | null; comments: number | null; subscribers: number | null; evidence_reason: string | null;
}
export type Unavailable = 'disabled' | 'live_not_approved' | 'budget' | 'balance' | 'rate_limit' | 'provider_error' | 'busy' | 'price_unknown' | 'not_found' | 'auth' | 'network' | 'bad_request' | 'format';
export type SearchOutcome =
  | { kind: 'ok'; posts: PostRow[]; fromCache: boolean; stale: boolean; credits: number; key: string }
  | { kind: 'unavailable'; reason: Unavailable; retryAfterSec?: number };

const POST_COLS = 'id::int AS id, url, account, caption, taken_at, views, likes, comments, subscribers, evidence_reason';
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
        `INSERT INTO trend_posts (provider_post_id, mode, url, account, caption, taken_at, views, likes, comments, subscribers, evidence_reason)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (mode, provider_post_id) DO UPDATE SET views = EXCLUDED.views, likes = EXCLUDED.likes, comments = EXCLUDED.comments,
           subscribers = COALESCE(EXCLUDED.subscribers, trend_posts.subscribers), fetched_at = now()
         RETURNING id::int AS id`,
        [r.post_id, this.cfg.mode, r.social_url ?? null, extra.account ?? r.blogger_username ?? null, (r.caption ?? r.caption_excerpt ?? null)?.slice(0, 500) ?? null,
          r.taken_at && !Number.isNaN(Date.parse(r.taken_at)) ? r.taken_at : null, r.play_count ?? null, r.like_count ?? null, r.comment_count ?? null,
          extra.subscribers ?? null, r.evidence_reason ?? null]);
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
    const [row] = await this.db.query<{ payload: number[]; fresh: boolean; status: string; credits: number }>(
      "SELECT payload, (status = 'ready' AND expires_at > now()) AS fresh, status, credits FROM trend_cache WHERE cache_key = $1", [key]);
    return row;
  }
  private async serveCache(key: string, userId: number | null, op: string, stale: boolean): Promise<SearchOutcome | null> {
    const row = await this.cacheRow(key);
    if (!row || row.status === 'pending' || !Array.isArray(row.payload)) return null;
    if (!stale && !row.fresh) return null;
    await this.db.query('UPDATE trend_cache SET hits = hits + 1 WHERE cache_key = $1', [key]);
    await this.record({ kind: 'cache_hit', op, userId, cacheKey: key });
    return { kind: 'ok', posts: await this.postsByIds(row.payload), fromCache: true, stale: !row.fresh, credits: 0, key };
  }

  /** Общий поиск трендов: один платный запрос на нормализованный запрос независимо от числа пользователей. */
  async search(userId: number, queryText: string): Promise<SearchOutcome> {
    const query = normalizeQuery(queryText);
    const key = `trend:${this.cfg.mode}:${query}:${this.cfg.freshnessDays}d:${this.cfg.minViews}`; // режим в ключе: mock-данные не попадут в live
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
      const idem = await this.idemFor(key, uuidFrom(`evidence:${key}:${new Date(this.now()).toISOString().slice(0, 10)}`));
      const op = await this.reserve({ op: 'evidence_research', userId, cacheKey: key, idem, quoted });
      if (op === 'budget') { await unlock(); return stale('budget'); }
      if (op === 'duplicate') { await unlock(); return stale('busy', 30); }
      try {
        const res = await this.adapter!.evidence({ query, max_results: this.cfg.maxResults, freshness_days: this.cfg.freshnessDays, min_views: this.cfg.minViews }, idem);
        await this.settle(op, 'done', res.price_units);
        await this.supersede(idem);
        await this.invalidateWallet();
        const ids = await this.db.tx(q => this.storePosts(q, res.items));
        await this.db.query(
          `UPDATE trend_cache SET status = 'ready', payload = $2::jsonb, fetched_at = now(), expires_at = now() + ($3 || ' hours')::interval,
             credits = credits + $4, lock_until = NULL, retry_after = NULL WHERE cache_key = $1`, [key, JSON.stringify(ids), String(this.cfg.cacheTtlHours), res.price_units]);
        return { kind: 'ok', posts: await this.postsByIds(ids), fromCache: false, stale: false, credits: res.price_units, key };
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
    out.recent = await this.db.query("SELECT id::int AS id, op, status, credits_quoted AS quoted, credits, http_status, error_kind, to_char(created_at AT TIME ZONE 'UTC', 'MM-DD HH24:MI') AS at FROM trendsee_ops WHERE kind = 'api' ORDER BY id DESC LIMIT 8");
    return out;
  }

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
