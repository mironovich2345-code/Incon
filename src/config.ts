import { z } from 'zod';

const schema = z.object({
  DATABASE_URL: z.string().min(1),
  TELEGRAM_BOT_TOKEN: z.string().optional(),
  TELEGRAM_WEBHOOK_URL: z.string().url().optional(),
  TELEGRAM_WEBHOOK_SECRET: z.string().min(16).optional(),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LLM_PROVIDER: z.enum(['offline', 'openai']).default('offline'),
  OPENAI_API_KEY: z.string().optional(),
  OPENAI_MODEL: z.string().default('gpt-4.1-mini'),
  OPENAI_PRICE_IN_USD_PER_MTOK: z.coerce.number().nonnegative().default(0.4),
  OPENAI_PRICE_OUT_USD_PER_MTOK: z.coerce.number().nonnegative().default(1.6),
  GLOBAL_DAILY_COST_MICRO_USD: z.coerce.number().int().nonnegative().default(5_000_000),
  // Trendsee Public API. По умолчанию mock; live платный и выключен, пока явно не разрешён.
  TRENDSEE_MODE: z.enum(['disabled', 'mock', 'live']).default('mock'),
  TRENDSEE_API_BASE: z.string().url().optional(),
  TRENDSEE_API_KEY: z.string().optional(),
  TRENDSEE_ALLOW_PAID: z.enum(['true', 'false']).default('false'),
  TRENDSEE_ALLOW_CACHE: z.enum(['true', 'false']).default('false'),
  TRENDSEE_DAILY_CREDITS_CAP: z.coerce.number().int().nonnegative().default(400),
  TRENDSEE_MONTHLY_CREDITS_CAP: z.coerce.number().int().nonnegative().default(10_000),
  TRENDSEE_CACHE_TTL_HOURS: z.coerce.number().positive().default(24),
  // По OpenAPI min_views не может быть меньше 10 000 (иначе 422 validation_error).
  TRENDSEE_MIN_VIEWS: z.coerce.number().int().min(10_000).max(100_000_000).default(10_000),
  TRENDSEE_FRESHNESS_DAYS: z.enum(['30', '90', '180']).default('90'),
  TRENDSEE_EMPTY_TTL_HOURS: z.coerce.number().positive().max(48).default(6),
  TRENDSEE_MAX_REFRESH_PER_DAY: z.coerce.number().int().min(1).max(5).default(2),
  // Расширенный AI-поиск (платный, 50 кредитов): включается отдельно и только вместе с TRENDSEE_ALLOW_PAID.
  TRENDSEE_ALLOW_AI_SEARCH: z.enum(['true', 'false']).default('false'),
  // По документации Trendsee: 1 кредит = 0,10 ₽.
  TRENDSEE_CREDIT_RUB: z.coerce.number().nonnegative().default(0.1),
  // Закрытый пилот: доступ только по списку Telegram ID; админы управляют списком командой /pilot.
  PILOT_MODE: z.enum(['true', 'false']).default('false'),
  PILOT_ADMIN_IDS: z.string().default(''),
  PILOT_PAUSED: z.enum(['true', 'false']).default('false'),
  PILOT_SCRIPTS_PER_MONTH: z.coerce.number().int().positive().default(30),
  PILOT_MONTHLY_COST_MICRO_USD: z.coerce.number().int().positive().default(1_500_000),
  NODE_ENV: z.string().optional(),
  // true — разрешить синтетические данные (mock Trendsee, тестовые сценарии) в рабочей среде: только для staging.
  ALLOW_SYNTHETIC: z.enum(['true', 'false']).default('false'),
  OPENAI_SCRIPT_MODEL: z.string().optional(),
  SCHEDULER_ENABLED: z.enum(['true', 'false']).default('true'),
});
export type Config = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const emptyToUndefined = Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v === '' ? undefined : v]));
  const parsed = schema.safeParse(emptyToUndefined);
  if (!parsed.success) {
    // Печатаем только имена полей: значения могут быть секретами.
    throw new Error('Некорректная конфигурация: ' + parsed.error.issues.map(i => i.path.join('.')).join(', '));
  }
  const config = parsed.data;
  if (config.LLM_PROVIDER === 'openai' && !config.OPENAI_API_KEY) throw new Error('LLM_PROVIDER=openai требует OPENAI_API_KEY.');
  if (config.TRENDSEE_MODE === 'live' && (!config.TRENDSEE_API_BASE || !config.TRENDSEE_API_KEY)) throw new Error('TRENDSEE_MODE=live требует TRENDSEE_API_BASE и TRENDSEE_API_KEY.');
  return config;
}

export function secretValues(config: Config) {
  return [config.TELEGRAM_BOT_TOKEN, config.TELEGRAM_WEBHOOK_SECRET, config.OPENAI_API_KEY, config.TRENDSEE_API_KEY, config.DATABASE_URL]
    .filter((value): value is string => Boolean(value && value.length >= 8));
}
