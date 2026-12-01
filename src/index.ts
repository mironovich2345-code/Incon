import { webhookCallback } from 'grammy';
import { buildServices, createAdapter, trendseeConfig } from './app.js';
import { loadConfig, secretValues } from './config.js';
import { openDb } from './db.js';
import { createHealthServer } from './health.js';
import { logError, registerSecrets } from './log.js';
import { migrate } from './migrations.js';
import { OfflineProvider } from './providers/offline.js';
import { parseIds, type PilotConfig } from './pilot.js';
import { OpenAiProvider } from './providers/openai.js';
import { OfflineScriptProvider } from './scripts/offline.js';
import { OpenAiScriptProvider } from './scripts/openai.js';
import { effectiveTrendseeMode, syntheticAllowed } from './app.js';
import { syncPreliminary } from './scripts/library.js';
import { syncMethodology } from './methodology/bundle.js';
import { SiteAnalyzer } from './site/analyzer.js';
import { SafeFetcher } from './site/safeFetch.js';
import { createBot, sendReplies } from './telegram.js';

async function main() {
  const config = loadConfig();
  registerSecrets(secretValues(config));
  if (!config.TELEGRAM_BOT_TOKEN) throw new Error('TELEGRAM_BOT_TOKEN не задан.');
  const db = await openDb(config.DATABASE_URL);
  await migrate(db);

  const llm = config.LLM_PROVIDER === 'openai'
    ? new OpenAiProvider({ apiKey: config.OPENAI_API_KEY!, model: config.OPENAI_MODEL, priceInPerMTokUsd: config.OPENAI_PRICE_IN_USD_PER_MTOK, priceOutPerMTokUsd: config.OPENAI_PRICE_OUT_USD_PER_MTOK })
    : new OfflineProvider();
  await syncPreliminary(db);
  await syncMethodology(db);
  const synthetic = syntheticAllowed(config);
  const pilot: PilotConfig = { enabled: config.PILOT_MODE === 'true', adminIds: parseIds(config.PILOT_ADMIN_IDS), paused: config.PILOT_PAUSED === 'true' };
  if (pilot.enabled) {
    if (!pilot.adminIds.size) throw new Error('PILOT_MODE=true требует PILOT_ADMIN_IDS.');
    await db.query("INSERT INTO plan_limits (plan, key, value) VALUES ('pilot','scripts_per_month',$1), ('pilot','monthly_cost_micro_usd',$2) ON CONFLICT (plan, key) DO UPDATE SET value = EXCLUDED.value", [config.PILOT_SCRIPTS_PER_MONTH, config.PILOT_MONTHLY_COST_MICRO_USD]);
  }
  // В рабочей среде mock Trendsee отключается: синтетические ролики обычным пользователям не показываются.
  const trendsee = trendseeConfig(config);
  const requested = trendsee.mode;
  trendsee.mode = effectiveTrendseeMode(trendsee.mode, synthetic);
  if (requested === 'mock' && trendsee.mode === 'disabled') { console.warn(JSON.stringify({ level: 'warn', msg: 'TRENDSEE_MODE=mock отключён в production (ALLOW_SYNTHETIC=false)' })); }
  const adapter = createAdapter({ mode: trendsee.mode, base: config.TRENDSEE_API_BASE, key: config.TRENDSEE_API_KEY });
  const scriptProvider = config.LLM_PROVIDER === 'openai'
    ? new OpenAiScriptProvider({ apiKey: config.OPENAI_API_KEY!, model: config.OPENAI_SCRIPT_MODEL ?? config.OPENAI_MODEL, priceInPerMTokUsd: config.OPENAI_PRICE_IN_USD_PER_MTOK, priceOutPerMTokUsd: config.OPENAI_PRICE_OUT_USD_PER_MTOK })
    : new OfflineScriptProvider();
  const services = buildServices({ db, analyzer: new SiteAnalyzer(new SafeFetcher(), llm), adapter, trendsee, globalDailyCapMicro: config.GLOBAL_DAILY_COST_MICRO_USD, scriptProvider, syntheticAllowed: synthetic, pilot });
  const bot = createBot(config.TELEGRAM_BOT_TOKEN, services.engine, db);
  const scheduler = services.scheduler(async (chatId, replies) => { await sendReplies(bot, chatId, replies); });

  const webhookPath = config.TELEGRAM_WEBHOOK_URL && config.TELEGRAM_WEBHOOK_SECRET ? `/telegram/${config.TELEGRAM_WEBHOOK_SECRET}` : null;
  const handler = webhookPath ? webhookCallback(bot, 'http', { secretToken: config.TELEGRAM_WEBHOOK_SECRET }) : null;
  const server = createHealthServer(db, async (req, res) => {
    if (handler && webhookPath && req.method === 'POST' && req.url === webhookPath) { await handler(req, res); return true; }
    return false;
  });
  server.listen(config.PORT, () => console.log(JSON.stringify({ level: 'info', msg: 'listening', port: config.PORT, llm: llm.name, trendsee: config.TRENDSEE_MODE, mode: webhookPath ? 'webhook' : 'polling' })));

  await bot.init();
  if (webhookPath) await bot.api.setWebhook(`${config.TELEGRAM_WEBHOOK_URL!.replace(/\/$/, '')}${webhookPath}`, { secret_token: config.TELEGRAM_WEBHOOK_SECRET });
  else { await bot.api.deleteWebhook(); void bot.start({ drop_pending_updates: false }); }

  if (config.SCHEDULER_ENABLED === 'true') scheduler.start();
  const ai = services.aiWorker(async (chatId, replies) => { await sendReplies(bot, chatId, replies); });
  if (services.trends.aiEnabled()) ai.start();
  const stop = async () => { scheduler.stop(); ai.stop(); await bot.stop().catch(() => undefined); server.close(); await db.close().catch(() => undefined); process.exit(0); };
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
  process.on('unhandledRejection', reason => { void logError(db, 'unhandledRejection', reason); });
}

main().catch(error => { console.error(JSON.stringify({ level: 'fatal', message: String(error instanceof Error ? error.message : error).slice(0, 300) })); process.exit(1); });
