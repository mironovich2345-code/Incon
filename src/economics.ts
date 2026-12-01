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
