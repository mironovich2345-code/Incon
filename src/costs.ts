import type { Db } from './db.js';

export class LimitError extends Error {
  constructor(readonly userMessage: string) { super(userMessage); this.name = 'LimitError'; }
}

/** Платное/лимитируемое действие → ключ лимита подписки. */
export const ACTION_LIMITS: Record<string, { key: string; period: 'day' | 'month'; countFailed?: boolean }> = {
  site_analysis: { key: 'site_analyses_per_day', period: 'day' },
  top_reels_view: { key: 'top_reels_views_per_day', period: 'day' },
  // Сценарии: считаются успешные и неподтверждённые генерации; первая бесплатная (meta.free) квоту не расходует.
  script: { key: 'scripts_per_month', period: 'month', countFailed: false },
  // Следующие этапы: top_reels → top_reels_views_per_day, script → scripts_per_month, reel_analysis → reel_analyses_per_month.
};

export async function getLimits(db: { query: Db['query'] }, plan: string, userId?: number): Promise<Record<string, number>> {
  const rows = await db.query<{ key: string; value: number }>('SELECT key, value::float8 AS value FROM plan_limits WHERE plan = $1', [plan]);
  const limits = Object.fromEntries(rows.map(r => [r.key, Number(r.value)]));
  // Индивидуальные квоты (пилот) перекрывают тариф.
  if (userId !== undefined) for (const r of await db.query<{ key: string; value: number }>('SELECT key, value::float8 AS value FROM user_limits WHERE user_id = $1', [userId])) limits[r.key] = Number(r.value);
  return limits;
}

export interface ReserveInput { userId: number; action: string; provider: string; estimateMicro: number; globalDailyCapMicro: number; meta?: Record<string, unknown> }

/** Атомарно проверяет лимиты и бюджет и резервирует запись в журнале расходов. */
export async function reserve(db: Db, input: ReserveInput): Promise<number> {
  return db.tx(async q => {
    const [user] = await q.query<{ plan: string }>('SELECT plan FROM users WHERE id = $1 FOR UPDATE', [input.userId]);
    if (!user) throw new LimitError('Пользователь не найден.');
    const limits = await getLimits(q, user.plan, input.userId);
    const rule = ACTION_LIMITS[input.action];
    if (rule && rule.key in limits) {
      const since = rule.period === 'day' ? "date_trunc('day', now())" : "date_trunc('month', now())";
      const [{ n }] = await q.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM usage_ledger WHERE user_id = $1 AND action = $2 AND created_at >= ${since}${rule.countFailed === false ? " AND status NOT IN ('failed','unconfirmed') AND COALESCE(meta->>'free','') <> 'true'" : ''}`, [input.userId, input.action]);
      if (n >= limits[rule.key]) throw new LimitError(`Лимит действия исчерпан (${limits[rule.key]} ${rule.period === 'day' ? 'в сутки' : 'в месяц'}). Попробуйте позже или обновите подписку.`);
    }
    const monthCap = limits.monthly_cost_micro_usd;
    if (monthCap !== undefined) {
      const [{ s }] = await q.query<{ s: number }>(
        `SELECT COALESCE(SUM(GREATEST(cost_micro, CASE WHEN status IN ('reserved','unconfirmed') THEN est_cost_micro ELSE 0 END)),0)::float8 AS s
         FROM usage_ledger WHERE user_id = $1 AND status <> 'failed' AND created_at >= date_trunc('month', now())`, [input.userId]);
      if (Number(s) + input.estimateMicro > monthCap) throw new LimitError('Месячный бюджет расходов на ИИ для вашего тарифа исчерпан.');
    }
    const [{ g }] = await q.query<{ g: number }>(
      `SELECT COALESCE(SUM(GREATEST(cost_micro, CASE WHEN status IN ('reserved','unconfirmed') THEN est_cost_micro ELSE 0 END)),0)::float8 AS g
       FROM usage_ledger WHERE status <> 'failed' AND created_at >= date_trunc('day', now())`);
    if (Number(g) + input.estimateMicro > input.globalDailyCapMicro) throw new LimitError('Сервис временно перегружен. Попробуйте позже.');
    const [row] = await q.query<{ id: number }>(
      'INSERT INTO usage_ledger (user_id, action, provider, est_cost_micro, meta) VALUES ($1,$2,$3,$4,$5::jsonb) RETURNING id::int AS id',
      [input.userId, input.action, input.provider, Math.round(input.estimateMicro), JSON.stringify(input.meta ?? {})]);
    return row.id;
  });
}

export async function settle(db: Db, id: number, costMicro: number, units = 0) {
  await db.query("UPDATE usage_ledger SET status = 'done', cost_micro = $2, units = $3, settled_at = now() WHERE id = $1", [id, Math.round(costMicro), units]);
}
/** Сбой: если вызов мог быть оплачен, передайте costMicro — расход остаётся учтённым. */
export async function fail(db: Db, id: number, costMicro = 0) {
  await db.query('UPDATE usage_ledger SET status = $2, cost_micro = $3, settled_at = now() WHERE id = $1',
    [id, costMicro > 0 ? 'done' : 'failed', Math.round(costMicro)]);
}

/** Резервы, оставшиеся после падения процесса, не считаются нулевыми: они остаются в бюджете по оценке до ручной сверки. */
export async function markStale(db: Db, minutes = 10) {
  await db.query(`UPDATE usage_ledger SET status = 'unconfirmed' WHERE status = 'reserved' AND created_at < now() - ($1 || ' minutes')::interval`, [String(minutes)]);
}
/** Сверка неопределённой операции: итог и фактическая стоимость. */
export async function resolveLedger(db: Db, id: number, outcome: 'done' | 'failed', costMicro = 0) {
  await db.query("UPDATE usage_ledger SET status = $2, cost_micro = $3, settled_at = now() WHERE id = $1 AND status IN ('reserved','unconfirmed')", [id, outcome, Math.round(costMicro)]);
}
