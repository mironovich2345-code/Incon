/**
 * Адаптер Trendsee Public API 1.0.0. Контракт и схемы ответов взяты из Growth Club
 * (growth-club/lib/trendsee/adapter.ts, docs/gc051-trendsee.md); код переписан, секреты не копировались.
 * Режимы: disabled | mock (по умолчанию) | live (платный, выключен без явных флагов).
 */
import { createHash } from 'node:crypto';
import { z } from 'zod';

const count = z.number().int().nonnegative().nullish();
export const reelSchema = z.object({
  post_id: z.number().int(), social_url: z.string().max(2048).nullish(),
  caption: z.string().nullish(), caption_excerpt: z.string().nullish(),
  play_count: count, like_count: count, comment_count: count, taken_at: z.string().nullish(),
  blogger_username: z.string().nullish(), context_status: z.string().nullish(), evidence_reason: z.string().nullish(),
});
export const bloggerSchema = z.object({
  blogger_id: z.number().int().positive(), username: z.string(), full_name: z.string().nullish(),
  social_type: z.enum(['instagram', 'tiktok', 'youtube']), subscribers_count: count,
  subscribers_count_pending: z.boolean().optional(), is_active: z.boolean(), is_blocked: z.boolean().optional(), tracked_at: z.string(),
});
export const walletSchema = z.object({
  available_balance: z.number().int().nonnegative(),
  operation_prices: z.array(z.object({ operation: z.string(), price_units: z.number().int().nonnegative(), max_results: count })),
});
const addedSchema = z.object({ status: z.string(), price_units: z.number().int().nonnegative(), already_tracked: z.boolean().default(false), blogger: bloggerSchema });
const searchSchema = z.object({ status: z.string(), price_units: z.number().int().nonnegative(), items: z.array(reelSchema) });

export type Reel = z.infer<typeof reelSchema>;
export type Blogger = z.infer<typeof bloggerSchema>;
export type Wallet = z.infer<typeof walletSchema>;
export type Added = z.infer<typeof addedSchema>;
export type Search = z.infer<typeof searchSchema>;
export type EvidenceQuery = { query: string; max_results: number; freshness_days: number; min_views: number; max_views?: number };
export type Operation = 'spy_blogger_add' | 'evidence_research';
export type SpyPost = Reel & { blogger_id: number };

export interface TrendseeAdapter {
  readonly mode: 'mock' | 'live';
  wallet(): Promise<Wallet>;
  evidence(query: EvidenceQuery, idempotencyKey: string): Promise<Search>;
  addBlogger(url: string, idempotencyKey: string): Promise<Added>;
  bloggers(): Promise<Blogger[]>;
  posts(bloggerId: number): Promise<Reel[]>;
}

/** Класс ошибки: по нему различаются авторизация, сеть, баланс, лимиты, неверный запрос и несовместимость формата ответа. */
export type ErrorKind = 'auth' | 'network' | 'balance' | 'rate_limit' | 'bad_request' | 'not_found' | 'provider_error' | 'format' | 'redirect';
/** Безопасная диагностика: только статус, типы и имена полей. Значений из ответа и ключа здесь нет. */
export interface Diag { kind: ErrorKind; status: number; /** DNS, TLS, connect, timeout, reset… */ network?: string; contentType?: string; bodyKind?: 'json' | 'html' | 'text' | 'empty'; shape?: unknown; issues?: string[]; message?: string; path?: string }
export class TrendseeError extends Error {
  /** charged: 'no' — запрос заведомо не дошёл до обработки (DNS, TLS, отказ в доступе); 'maybe' — провайдер мог списать кредиты (таймаут, 5xx, неразобранный 200). */
  constructor(readonly status: number, readonly retryAfter?: number, readonly diag: Diag = { kind: status === 402 ? 'balance' : status === 429 ? 'rate_limit' : status === 404 ? 'not_found' : status === 401 || status === 403 ? 'auth' : status >= 500 ? 'provider_error' : status >= 400 ? 'bad_request' : 'format', status }, readonly charged: 'no' | 'maybe' = status >= 500 ? 'maybe' : 'no') { super(`Trendsee: HTTP ${status} (${diag.kind})`); this.name = 'TrendseeError'; }
}

/** Форма JSON без значений: ключи и типы, глубина до 3, массивы — по первому элементу. */
export function describeShape(v: unknown, depth = 0): unknown {
  if (v === null) return 'null';
  if (Array.isArray(v)) return depth >= 3 ? 'array' : [v.length ? describeShape(v[0], depth + 1) : 'empty'];
  if (typeof v === 'object') return depth >= 3 ? 'object' : Object.fromEntries(Object.entries(v as Record<string, unknown>).slice(0, 30).map(([k, x]) => [k, describeShape(x, depth + 1)]));
  return typeof v;
}
const SECRETISH = /(Bearer\s+[A-Za-z0-9._~+/=-]{6,}|\b[A-Za-z0-9_-]{24,}\b)/g;
const clipMsg = (s: string) => s.replace(SECRETISH, '[скрыто]').replace(/\s+/g, ' ').slice(0, 200);
/** Сетевую ошибку fetch (undici) приводим к коду. DNS, TLS и отказ соединения — до отправки запроса, списания быть не может. */
export function classifyNetwork(e: unknown): { network: string; charged: 'no' | 'maybe'; kind: ErrorKind } {
  const err = e as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  const code = String(err?.cause?.code ?? '');
  const msg = `${err?.message ?? ''} ${err?.cause?.message ?? ''}`;
  if (/redirect/i.test(msg)) return { network: 'redirect', charged: 'no', kind: 'redirect' };
  if (/^(ENOTFOUND|EAI_AGAIN)$/.test(code)) return { network: 'dns', charged: 'no', kind: 'network' };
  if (/^(ECONNREFUSED|EHOSTUNREACH|ENETUNREACH)$/.test(code)) return { network: 'connect', charged: 'no', kind: 'network' };
  if (/CERT|SSL|TLS|SELF_SIGNED|UNABLE_TO_VERIFY/i.test(code + msg)) return { network: 'tls', charged: 'no', kind: 'network' };
  if (err?.name === 'TimeoutError' || err?.name === 'AbortError' || code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'ETIMEDOUT') return { network: 'timeout', charged: 'maybe', kind: 'network' };
  if (/^(ECONNRESET|EPIPE|UND_ERR_SOCKET)$/.test(code)) return { network: 'reset', charged: 'maybe', kind: 'network' };
  return { network: code || 'unknown', charged: 'maybe', kind: 'network' };
}

/** Цена поиска по тарифной сетке Growth Club; фактическая цена всегда берётся из кошелька (/v1/account). */
export function priceFromWallet(wallet: Wallet, operation: Operation, maxResults?: number): number | null {
  const options = wallet.operation_prices.filter(p => p.operation === operation);
  if (!options.length) return null;
  if (operation === 'spy_blogger_add' || maxResults === undefined) return options[0].price_units;
  const fit = options.filter(p => p.max_results === null || p.max_results === undefined || p.max_results >= maxResults)
    .sort((a, b) => (a.max_results ?? Infinity) - (b.max_results ?? Infinity));
  return fit.length ? fit[0].price_units : null;
}

export function createLiveClient(base: string, key: string, fetcher: typeof fetch = fetch, timeoutMs = 12_000): TrendseeAdapter {
  const root = new URL(base);
  if (root.protocol !== 'https:' || root.username || root.password || root.search || root.hash || root.pathname.replace(/\/$/, '') !== '/public')
    throw new Error('Ожидается HTTPS-адрес провайдера с путём /public.');
  const endpoint = root.href.replace(/\/$/, '');
  async function api<T>(path: string, schema: z.ZodType<T>, body?: unknown, idempotencyKey?: string): Promise<T> {
    let response: Response;
    const route = path.split('?')[0];
    try {
      response = await fetcher(endpoint + path, {
        method: body === undefined ? 'GET' : 'POST', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(timeoutMs),
        headers: { Authorization: `Bearer ${key}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': idempotencyKey! }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (e) {
      const c = classifyNetwork(e);
      throw new TrendseeError(503, undefined, { kind: c.kind, status: 0, network: c.network, path: route }, c.charged);
    }
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0].toLowerCase();
    const retry = Number(response.headers.get('Retry-After'));
    let raw = ''; try { raw = (await response.text()).slice(0, 200_000); } catch { /* тело недоступно */ }
    let json: unknown; let bodyKind: Diag['bodyKind'] = raw ? 'text' : 'empty';
    if (raw) { try { json = JSON.parse(raw); bodyKind = 'json'; } catch { bodyKind = /^\s*<(!doctype|html)/i.test(raw) ? 'html' : 'text'; } }
    const base: Diag = { kind: 'format', status: response.status, contentType, bodyKind, path: route };
    if (!response.ok) {
      const kind: ErrorKind = response.status === 402 ? 'balance' : response.status === 429 ? 'rate_limit' : response.status === 404 ? 'not_found' : response.status === 401 || response.status === 403 ? 'auth' : response.status >= 500 ? 'provider_error' : 'bad_request';
      const msg = bodyKind === 'json' && json && typeof json === 'object' ? clipMsg(String((json as any).message ?? (json as any).error ?? (json as any).detail ?? '')) : '';
      throw new TrendseeError(response.status, Number.isFinite(retry) && retry > 0 ? Math.min(retry, 86_400) : undefined,
        { ...base, kind, shape: bodyKind === 'json' ? describeShape(json) : undefined, message: msg || undefined }, response.status >= 500 ? 'maybe' : 'no');
    }
    if (bodyKind !== 'json') throw new TrendseeError(502, undefined, { ...base, kind: 'format' }, body === undefined ? 'no' : 'maybe');
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      // Ответ получен (HTTP 2xx), но не совпал со схемой адаптера. Для платного POST провайдер, вероятно, уже списал кредиты.
      throw new TrendseeError(502, undefined, { ...base, kind: 'format', shape: describeShape(json), issues: parsed.error.issues.slice(0, 8).map(i => `${i.path.join('.') || '(корень)'}: ${i.code}${'expected' in i ? ` ожидалось ${(i as any).expected}` : ''}${'received' in i ? `, получено ${(i as any).received}` : ''}`) }, body === undefined ? 'no' : 'maybe');
    }
    return parsed.data;
  }
  return {
    mode: 'live',
    wallet: () => api('/v1/account', walletSchema),
    evidence: (q, k) => api('/v1/evidence-research', searchSchema, q, k),
    addBlogger: (url, k) => api('/v1/spy/bloggers', addedSchema, { social_url: url }, k),
    async bloggers() { return (await api('/v1/spy/bloggers', z.object({ items: z.array(bloggerSchema) }))).items; },
    async posts(id) {
      const rows = new Map<number, Reel>();
      let cursor: string | undefined;
      const visited = new Set<string>();
      for (let page = 0; page < 5; page++) { // не более 250 последних публикаций
        const params = new URLSearchParams({ blogger_id: String(id), limit: '50', ...(cursor ? { cursor } : {}) });
        const res = await api('/v1/spy/posts?' + params, z.object({
          items: z.array(reelSchema.extend({ blogger_id: z.number().int(), social_type: z.string() })), next_cursor: z.string().nullish(),
        }));
        for (const row of res.items) if (row.blogger_id === id && row.social_type === 'instagram') rows.set(row.post_id, reelSchema.parse(row));
        cursor = res.next_cursor ?? undefined;
        if (!cursor || visited.has(cursor)) break;
        visited.add(cursor);
      }
      return [...rows.values()];
    },
  };
}

// ---------------- mock ----------------
const TEMPLATES = [
  'Сколько стоит {t} в 2026 году: честный расчёт', 'Монтаж за 3 дня: {t}', 'Главные ошибки заказчиков при выборе: {t}',
  'До и после: {t}', 'Экскурсия по объекту: {t}', 'Почему дорого? Разбираем {t}', '5 вопросов подрядчику про {t}',
  'Как мы делаем {t}: весь процесс за минуту', 'Сравнили три варианта: {t}', 'Реальный отзыв клиента: {t}', 'Что скрывают про {t}', 'Приёмка работ: {t}',
];
const hash = (s: string) => createHash('sha256').update(s).digest().readUInt32BE(0);

export interface MockOptions {
  balance?: number;
  /** Сколько результатов вернёт поиск по запросу (по умолчанию 12). */
  poolSize?: (query: string) => number;
  now?: () => number;
}
/** Синтетический провайдер без сети. Данные вымышленные, ссылок на ролики нет. Считает вызовы и списания для тестов. */
export class MockTrendsee implements TrendseeAdapter {
  readonly mode = 'mock' as const;
  balance: number;
  calls = { wallet: 0, evidence: 0, addBlogger: 0, bloggers: 0, posts: 0 };
  charges = 0;
  private failures: TrendseeError[] = [];
  private done = new Map<string, unknown>();
  private tracked = new Map<string, Blogger>();
  constructor(private readonly opts: MockOptions = {}) { this.balance = opts.balance ?? 125; }
  private get now() { return (this.opts.now ?? Date.now)(); }
  /** Следующий платный вызов завершится ошибкой (очередь). */
  failNext(status: number, retryAfter?: number) { this.failures.push(new TrendseeError(status, retryAfter)); }

  async wallet(): Promise<Wallet> {
    this.calls.wallet++;
    return { available_balance: this.balance, operation_prices: [
      { operation: 'spy_blogger_add', price_units: 50 },
      { operation: 'evidence_research', price_units: 5, max_results: 4 },
      { operation: 'evidence_research', price_units: 10, max_results: 8 },
      { operation: 'evidence_research', price_units: 15, max_results: 12 },
    ] };
  }
  private charge(units: number) {
    const fail = this.failures.shift();
    if (fail) throw fail;
    if (this.balance < units) throw new TrendseeError(402);
    this.balance -= units; this.charges += units;
  }
  async evidence(q: EvidenceQuery, key: string): Promise<Search> {
    this.calls.evidence++;
    const prev = this.done.get(key) as Search | undefined;
    if (prev) return prev; // идемпотентность: повтор с тем же ключом не тарифицируется
    const units = q.max_results <= 4 ? 5 : q.max_results <= 8 ? 10 : 15;
    this.charge(units);
    const n = Math.min(q.max_results, (this.opts.poolSize ?? (() => 12))(q.query));
    const topic = q.query.replace(/\s+/g, ' ').trim();
    const items: Reel[] = Array.from({ length: n }, (_, i) => {
      const views = Math.round(90_000 / (1 + i * 0.6)) + (hash(q.query + i) % 900);
      const caption = TEMPLATES[i % TEMPLATES.length].replace('{t}', topic);
      return {
        // Первые два результата одинаковы у разных запросов — для проверки дедупликации.
        post_id: i < 2 ? 1000 + i : 2000 + (hash(q.query) % 100_000) * 20 + i,
        caption, caption_excerpt: caption, play_count: views, social_url: null,
        like_count: i % 5 === 4 ? null : Math.round(views / 40), comment_count: i % 7 === 6 ? null : 8 + i * 3,
        taken_at: new Date(this.now - (2 + i * 2) * 86_400_000).toISOString(), blogger_username: `example_${i + 1}`,
        context_status: 'provisional', evidence_reason: 'Синтетический пример',
      };
    }).filter(r => (r.play_count ?? 0) >= q.min_views && (q.max_views === undefined || (r.play_count ?? 0) <= q.max_views));
    const res: Search = { status: 'succeeded', price_units: units, items };
    this.done.set(key, res);
    return res;
  }
  async addBlogger(url: string, key: string): Promise<Added> {
    this.calls.addBlogger++;
    const username = new URL(url).pathname.split('/').filter(Boolean)[0]?.toLowerCase() ?? '';
    const err: Record<string, number> = { missing: 404, rate_limit: 429, no_balance: 402, unavailable: 503 };
    if (err[username]) throw new TrendseeError(err[username], username === 'rate_limit' ? 30 : undefined);
    const prev = this.done.get(key) as Added | undefined;
    if (prev) return { ...prev, price_units: 0, already_tracked: true };
    const existing = this.tracked.get(username);
    if (existing) return { status: 'succeeded', price_units: 0, already_tracked: true, blogger: existing };
    this.charge(50);
    const blogger: Blogger = { blogger_id: hash('b:' + username) % 1_000_000 + 1, username, full_name: 'Тестовый профиль', social_type: 'instagram', is_active: true, tracked_at: new Date(this.now).toISOString(), subscribers_count: 3280 };
    this.tracked.set(username, blogger);
    const res: Added = { status: 'succeeded', price_units: 50, already_tracked: false, blogger };
    this.done.set(key, res);
    return res;
  }
  async bloggers() { this.calls.bloggers++; return [...this.tracked.values()]; }
  async posts(id: number): Promise<Reel[]> {
    this.calls.posts++;
    const fail = this.failures.shift();
    if (fail) throw fail;
    return Array.from({ length: 8 }, (_, i) => {
      const views = 1000 + ((hash(`p${id}${i}`) % 40_000) * (i % 3 + 1));
      return { post_id: id * 100 + i, caption: `Публикация ${i + 1}: ${TEMPLATES[(i + id) % TEMPLATES.length].replace('{t}', 'проект')}`, play_count: views,
        like_count: i === 3 ? null : Math.round(views / 45), comment_count: 3 + i, taken_at: new Date(this.now - (1 + i * 5) * 86_400_000).toISOString(), social_url: null };
    });
  }
}

export function createAdapter(cfg: { mode: 'disabled' | 'mock' | 'live'; base?: string; key?: string }): TrendseeAdapter | null {
  if (cfg.mode === 'disabled') return null;
  if (cfg.mode === 'mock') return new MockTrendsee();
  if (!cfg.base || !cfg.key) throw new Error('Для live нужны TRENDSEE_API_BASE и TRENDSEE_API_KEY.');
  return createLiveClient(cfg.base, cfg.key);
}
