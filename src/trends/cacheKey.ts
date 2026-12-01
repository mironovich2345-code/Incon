/**
 * Общий кеш трендов (этап 2, пока не подключён к API): один платный запрос на ключ вместо запроса на пользователя.
 * Ключ не содержит данных пользователя — только нормализованная ниша, поднища, период и тип выборки.
 */
export type TrendPeriod = '7d' | '30d';
export function trendCacheKey(input: { niche: string; subniche: string; period: TrendPeriod; kind?: 'top' | 'keyword'; keyword?: string }): string {
  const norm = (s: string) => s.trim().toLowerCase().replace(/ё/g, 'е').replace(/[^a-zа-я0-9]+/g, '-').replace(/^-|-$/g, '');
  const parts = [norm(input.niche), norm(input.subniche), input.period, input.kind ?? 'top'];
  if (input.kind === 'keyword') parts.push(norm(input.keyword ?? ''));
  return parts.join(':');
}
/** Время жизни записи: тренды за 7 дней обновляем раз в сутки, за 30 — раз в трое суток. */
export const TREND_TTL_HOURS: Record<TrendPeriod, number> = { '7d': 24, '30d': 72 };
