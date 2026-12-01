import { BotEngine, type SiteAnalyzerPort } from './bot/engine.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { DailyScheduler, type Deliver } from './scheduler.js';
import { createAdapter, type TrendseeAdapter } from './trendsee/adapter.js';
import { CompetitorService } from './trendsee/competitors.js';
import { DigestService } from './trendsee/digest.js';
import { AiSearchWorker } from './trendsee/aiWorker.js';
import type { PilotConfig } from './pilot.js';
import { ScriptService } from './scripts/service.js';
import type { ScriptProvider } from './scripts/types.js';
import { TrendseeService, defaultTrendseeConfig, type TrendseeConfig } from './trendsee/service.js';

export function trendseeConfig(c: Config): TrendseeConfig {
  return { ...defaultTrendseeConfig, mode: c.TRENDSEE_MODE, allowPaid: c.TRENDSEE_ALLOW_PAID === 'true', allowCache: c.TRENDSEE_ALLOW_CACHE === 'true',
    dailyCreditsCap: c.TRENDSEE_DAILY_CREDITS_CAP, monthlyCreditsCap: c.TRENDSEE_MONTHLY_CREDITS_CAP, cacheTtlHours: c.TRENDSEE_CACHE_TTL_HOURS, minViews: c.TRENDSEE_MIN_VIEWS, freshnessDays: Number(c.TRENDSEE_FRESHNESS_DAYS),
    emptyTtlHours: c.TRENDSEE_EMPTY_TTL_HOURS, maxRefreshPerDay: c.TRENDSEE_MAX_REFRESH_PER_DAY, allowAiSearch: c.TRENDSEE_ALLOW_AI_SEARCH === 'true', creditRub: c.TRENDSEE_CREDIT_RUB,
    baseHost: c.TRENDSEE_API_BASE ? new URL(c.TRENDSEE_API_BASE).host : undefined, keyPresent: Boolean(c.TRENDSEE_API_KEY) };
}

/** Синтетические данные (mock Trendsee, тестовый генератор сценариев) в рабочей среде обычным пользователям недоступны. */
export function syntheticAllowed(c: Pick<Config, 'NODE_ENV' | 'ALLOW_SYNTHETIC'>) { return c.NODE_ENV !== 'production' || c.ALLOW_SYNTHETIC === 'true'; }

/** Эффективный режим Trendsee: mock в рабочей среде отключается, чтобы синтетические ролики не попали к пользователям. */
export function effectiveTrendseeMode(mode: 'disabled' | 'mock' | 'live', synthetic: boolean): 'disabled' | 'mock' | 'live' { return mode === 'mock' && !synthetic ? 'disabled' : mode; }

export function buildServices(o: { db: Db; analyzer: SiteAnalyzerPort; adapter: TrendseeAdapter | null; trendsee: TrendseeConfig; globalDailyCapMicro: number; now?: () => number; scriptProvider?: ScriptProvider | null; syntheticAllowed?: boolean; pilot?: PilotConfig }) {
  const trends = new TrendseeService(o.db, o.adapter, o.trendsee, o.now);
  const digest = new DigestService(o.db, trends, o.now);
  const competitors = new CompetitorService(o.db, trends, o.now);
  const scripts = new ScriptService(o.db, o.scriptProvider ?? null, { globalDailyCapMicro: o.globalDailyCapMicro, now: o.now }, o.syntheticAllowed ?? true);
  const engine = new BotEngine({ db: o.db, analyzer: o.analyzer, globalDailyCapMicro: o.globalDailyCapMicro, now: o.now, digest, competitors, scripts, pilot: o.pilot });
  const aiWorker = (deliver: Deliver) => new AiSearchWorker(o.db, digest, deliver);
  const scheduler = (deliver: Deliver) => new DailyScheduler(o.db, digest, deliver, o.now, o.pilot);
  return { trends, digest, competitors, scripts, engine, scheduler, aiWorker };
}
export { createAdapter };
