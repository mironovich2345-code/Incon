import { BotEngine, type SiteAnalyzerPort } from './bot/engine.js';
import type { Config } from './config.js';
import type { Db } from './db.js';
import { DailyScheduler, type Deliver } from './scheduler.js';
import { createAdapter, type TrendseeAdapter } from './trendsee/adapter.js';
import { CompetitorService } from './trendsee/competitors.js';
import { DigestService } from './trendsee/digest.js';
import { TrendseeService, defaultTrendseeConfig, type TrendseeConfig } from './trendsee/service.js';

export function trendseeConfig(c: Config): TrendseeConfig {
  return { ...defaultTrendseeConfig, mode: c.TRENDSEE_MODE, allowPaid: c.TRENDSEE_ALLOW_PAID === 'true', allowCache: c.TRENDSEE_ALLOW_CACHE === 'true',
    dailyCreditsCap: c.TRENDSEE_DAILY_CREDITS_CAP, monthlyCreditsCap: c.TRENDSEE_MONTHLY_CREDITS_CAP, cacheTtlHours: c.TRENDSEE_CACHE_TTL_HOURS, minViews: c.TRENDSEE_MIN_VIEWS };
}

export function buildServices(o: { db: Db; analyzer: SiteAnalyzerPort; adapter: TrendseeAdapter | null; trendsee: TrendseeConfig; globalDailyCapMicro: number; now?: () => number }) {
  const trends = new TrendseeService(o.db, o.adapter, o.trendsee, o.now);
  const digest = new DigestService(o.db, trends, o.now);
  const competitors = new CompetitorService(o.db, trends, o.now);
  const engine = new BotEngine({ db: o.db, analyzer: o.analyzer, globalDailyCapMicro: o.globalDailyCapMicro, now: o.now, digest, competitors });
  const scheduler = (deliver: Deliver) => new DailyScheduler(o.db, digest, deliver, o.now);
  return { trends, digest, competitors, engine, scheduler };
}
export { createAdapter };
