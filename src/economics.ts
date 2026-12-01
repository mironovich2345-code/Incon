/**
 * Экономическая модель в кредитах Public API Trendsee (не смешивать с токенами обычной подписки Trendsee).
 * Пересчёт в рубли — параметрический: creditRub пока не подтверждён поставщиком.
 */
export interface EconParams {
  subscribers: number;
  /** Поднише-специфичных запросов в системе (по таблице поднише). */
  subQueries: number;
  categoryQueries: number;
  evidenceCredits: number;
  addCredits: number;
  /** Сколько раз в сутки обновляется кеш одного запроса (TTL 24 ч → 1). */
  refreshesPerDay: number;
  days: number;
  competitorsPerUser: number;
  /** Доля подписчиков, подключающих конкурентов. */
  competitorAdoption: number;
  /** Число «популярных» аккаунтов-конкурентов, из которых пользователи выбирают. */
  accountUniverse: number;
  priceRub: number;
}
export const defaultParams: Omit<EconParams, 'subscribers'> = {
  subQueries: 12, categoryQueries: 5, evidenceCredits: 15, addCredits: 50, refreshesPerDay: 1, days: 30,
  competitorsPerUser: 5, competitorAdoption: 0.5, accountUniverse: 300, priceRub: 990,
};
/** Ожидаемое число различных значений при k независимых равновероятных выборах из u. */
export const occupancy = (u: number, k: number) => u * (1 - Math.pow(1 - 1 / u, k));

export interface EconResult {
  subscribers: number; sharedQueries: number; trendCredits: number; competitorCredits: number; totalWithCache: number;
  perUserWithCache: number; totalWithoutCache: number; perUserWithoutCache: number; savingPct: number;
}
export function model(p: EconParams): EconResult {
  const sharedQueries = occupancy(p.subQueries, p.subscribers) + occupancy(p.categoryQueries, p.subscribers);
  const trendCredits = sharedQueries * p.evidenceCredits * p.refreshesPerDay * p.days;
  const accountsWanted = p.subscribers * p.competitorAdoption * p.competitorsPerUser;
  const competitorCredits = occupancy(p.accountUniverse, accountsWanted) * p.addCredits; // разовая плата за уникальные аккаунты
  const totalWithCache = trendCredits + competitorCredits;
  const totalWithoutCache = p.subscribers * (2 * p.evidenceCredits * p.refreshesPerDay * p.days + p.competitorAdoption * p.competitorsPerUser * p.addCredits);
  return { subscribers: p.subscribers, sharedQueries, trendCredits, competitorCredits, totalWithCache, perUserWithCache: totalWithCache / p.subscribers,
    totalWithoutCache, perUserWithoutCache: totalWithoutCache / p.subscribers, savingPct: (1 - totalWithCache / totalWithoutCache) * 100 };
}
/** Допустимая цена кредита в рублях, при которой себестоимость тренд-данных не превышает долю выручки. */
export const breakEvenCreditRub = (r: EconResult, priceRub: number, revenueShare = 0.3) => (priceRub * revenueShare) / r.perUserWithCache;

export function table(subs = [10, 100, 500, 1000], creditRub?: number): string {
  const rows = subs.map(n => model({ ...defaultParams, subscribers: n }));
  const f = (x: number) => Math.round(x).toLocaleString('ru-RU');
  const head = '| Подписчиков | Общих запросов/сутки | Кредитов/мес с кешем | Кредитов/мес без кеша | На пользователя (с кешем) | Экономия | Макс. цена кредита при доле 30% выручки |';
  const lines = rows.map(r => `| ${r.subscribers} | ${r.sharedQueries.toFixed(1)} | ${f(r.totalWithCache)} | ${f(r.totalWithoutCache)} | ${f(r.perUserWithCache)} | ${r.savingPct.toFixed(0)}% | ${breakEvenCreditRub(r, defaultParams.priceRub).toFixed(2)} ₽ |`);
  const rub = creditRub ? `\nПри заданной цене кредита ${creditRub} ₽: ${rows.map(r => `${r.subscribers} подписч. → ${f(r.totalWithCache * creditRub)} ₽/мес`).join('; ')}.` : '';
  return [head, '|---|---|---|---|---|---|---|', ...lines].join('\n') + rub;
}

// ---------------- RS-03: полная себестоимость с учётом сценариста ----------------
/** Все значения — параметры модели. Не подтверждённые поставщиками значения подставлены как примеры: замените реальными. */
export interface FullCostParams {
  subscribers: number; priceRub: number;
  /** Генерации сценариев на пользователя в месяц (тариф до 60; доработки тоже считаются) и доля исправлений со вторым платным вызовом. */
  scriptsPerUser: number; repairShare: number;
  /** Токены одной генерации (оценка) и цены модели, USD за 1 млн токенов. */
  inTokens: number; outTokens: number; priceInUsd: number; priceOutUsd: number;
  /** Курс и цена кредита Trendsee в рублях (не подтверждены). */
  usdRub: number; creditRub: number;
  /** Инфраструктура в месяц, USD, и комиссия платёжной системы, доля (не подтверждены). */
  infraUsd: number; paymentFee: number;
}
export const defaultFullCost: Omit<FullCostParams, 'subscribers'> = {
  priceRub: 990, scriptsPerUser: 30, repairShare: 0.15, inTokens: 3500, outTokens: 1800, priceInUsd: 0.4, priceOutUsd: 1.6,
  usdRub: 90, creditRub: 1, infraUsd: 20, paymentFee: 0.04,
};
export const scriptCostUsd = (p: Pick<FullCostParams, 'inTokens' | 'outTokens' | 'priceInUsd' | 'priceOutUsd'>) => (p.inTokens * p.priceInUsd + p.outTokens * p.priceOutUsd) / 1e6;

export interface FullCostRow { subscribers: number; llmRub: number; trendRub: number; infraRub: number; feeRub: number; totalRub: number; marginRub: number; marginPct: number; scriptUsd: number }
export function fullCost(p: FullCostParams): FullCostRow {
  const scriptUsd = scriptCostUsd(p);
  const llmRub = p.scriptsPerUser * (1 + p.repairShare) * scriptUsd * p.usdRub;
  const trendRub = model({ ...defaultParams, subscribers: p.subscribers }).perUserWithCache * p.creditRub;
  const infraRub = (p.infraUsd * p.usdRub) / p.subscribers;
  const feeRub = p.priceRub * p.paymentFee;
  const totalRub = llmRub + trendRub + infraRub + feeRub;
  return { subscribers: p.subscribers, llmRub, trendRub, infraRub, feeRub, totalRub, marginRub: p.priceRub - totalRub, marginPct: ((p.priceRub - totalRub) / p.priceRub) * 100, scriptUsd };
}
export function fullCostTable(subs = [10, 100, 500, 1000], over: Partial<FullCostParams> = {}): string {
  const rows = subs.map(n => fullCost({ ...defaultFullCost, ...over, subscribers: n }));
  const r2 = (x: number) => x.toFixed(2).replace('.', ',');
  return ['| Подписчиков | LLM, ₽ | Тренды Trendsee, ₽ | Инфраструктура, ₽ | Комиссия, ₽ | Итого, ₽ | Маржа с 990 ₽ | Маржа, % |', '|---|---|---|---|---|---|---|---|',
    ...rows.map(r => `| ${r.subscribers} | ${r2(r.llmRub)} | ${r2(r.trendRub)} | ${r2(r.infraRub)} | ${r2(r.feeRub)} | ${r2(r.totalRub)} | ${r2(r.marginRub)} | ${r.marginPct.toFixed(0)}% |`)].join('\n');
}
