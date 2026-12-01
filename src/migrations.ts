import type { Db } from './db.js';

const MIGRATIONS: { id: number; sql: string }[] = [
  {
    id: 1,
    sql: `
CREATE TABLE users (
  id bigserial PRIMARY KEY,
  tg_id bigint NOT NULL UNIQUE,
  chat_id bigint NOT NULL,
  username text,
  first_name text,
  plan text NOT NULL DEFAULT 'trial',
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dialog_state (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  step text NOT NULL,
  data jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE profiles (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  niche text, subniche text, company_name text, website text,
  region text, goals text, description text,
  competitors jsonb NOT NULL DEFAULT '[]'::jsonb,
  knowledge jsonb NOT NULL DEFAULT '{"facts":[],"assumptions":[],"sources":[]}'::jsonb,
  site_status text, site_error text,
  status text NOT NULL DEFAULT 'draft',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  confirmed_at timestamptz
);
CREATE TABLE processed_updates (
  update_id bigint PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);
-- Учёт себестоимости каждого платного действия. user_id без FK: при удалении данных пользователя
-- запись остаётся для бухгалтерии, а user_id обнуляется приложением.
CREATE TABLE usage_ledger (
  id bigserial PRIMARY KEY,
  user_id bigint,
  action text NOT NULL,
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'reserved',
  est_cost_micro bigint NOT NULL DEFAULT 0,
  cost_micro bigint NOT NULL DEFAULT 0,
  units integer NOT NULL DEFAULT 0,
  meta jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  settled_at timestamptz
);
CREATE INDEX usage_ledger_user_day ON usage_ledger (user_id, action, created_at);
CREATE INDEX usage_ledger_day ON usage_ledger (created_at);
-- Настраиваемые лимиты будущей подписки.
CREATE TABLE plan_limits (
  plan text NOT NULL,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (plan, key)
);
CREATE TABLE error_log (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  scope text NOT NULL,
  user_id bigint,
  message text NOT NULL,
  details jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE INDEX error_log_at ON error_log (at DESC);
-- Общий кеш трендов по поднишам (этап 2). Сейчас не используется кодом: схема зафиксирована заранее.
CREATE TABLE trend_cache (
  cache_key text PRIMARY KEY,
  niche text NOT NULL,
  subniche text NOT NULL,
  period text NOT NULL,
  provider text NOT NULL,
  status text NOT NULL DEFAULT 'ready',
  payload jsonb NOT NULL DEFAULT '[]'::jsonb,
  cost_micro bigint NOT NULL DEFAULT 0,
  fetched_at timestamptz,
  expires_at timestamptz,
  lock_until timestamptz
);
`,
  },
  {
    id: 2,
    sql: `
INSERT INTO plan_limits (plan, key, value) VALUES
  ('trial','site_analyses_per_day',6),
  ('trial','monthly_cost_micro_usd',2000000),
  ('trial','competitors_max',5),
  ('trial','top_reels_views_per_day',3),
  ('trial','scripts_per_month',10),
  ('trial','reel_analyses_per_month',5),
  ('standard','site_analyses_per_day',10),
  ('standard','monthly_cost_micro_usd',3000000),
  ('standard','competitors_max',10),
  ('standard','top_reels_views_per_day',10),
  ('standard','scripts_per_month',60),
  ('standard','reel_analyses_per_month',30)
ON CONFLICT DO NOTHING;
`,
  },
  {
    id: 3,
    sql: `
ALTER TABLE trend_cache ADD COLUMN query_text text;
ALTER TABLE trend_cache ADD COLUMN mode text NOT NULL DEFAULT 'mock';
ALTER TABLE trend_cache ADD COLUMN credits integer NOT NULL DEFAULT 0;
ALTER TABLE trend_cache ADD COLUMN hits integer NOT NULL DEFAULT 0;
ALTER TABLE trend_cache ADD COLUMN retry_after timestamptz;
CREATE TABLE trend_posts (
  id bigserial PRIMARY KEY,
  provider_post_id bigint NOT NULL,
  mode text NOT NULL,
  url text, account text, caption text, taken_at timestamptz,
  views integer, likes integer, comments integer, subscribers integer,
  evidence_reason text,
  fetched_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (mode, provider_post_id)
);
CREATE TABLE trendsee_ops (
  id bigserial PRIMARY KEY,
  kind text NOT NULL,
  op text NOT NULL,
  mode text NOT NULL,
  user_id bigint,
  cache_key text,
  idem_key text,
  status text NOT NULL DEFAULT 'reserved',
  credits_quoted integer NOT NULL DEFAULT 0,
  credits integer NOT NULL DEFAULT 0,
  http_status integer,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX trendsee_ops_at ON trendsee_ops (created_at);
CREATE UNIQUE INDEX trendsee_ops_idem ON trendsee_ops (idem_key) WHERE idem_key IS NOT NULL AND kind = 'api' AND status IN ('reserved','done');
CREATE TABLE provider_state (
  key text PRIMARY KEY, value jsonb NOT NULL DEFAULT '{}'::jsonb, until timestamptz
);
CREATE TABLE provider_bloggers (
  username text PRIMARY KEY,
  provider_blogger_id bigint NOT NULL,
  mode text NOT NULL,
  subscribers integer,
  connected_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE competitors (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  username text NOT NULL,
  url text NOT NULL,
  status text NOT NULL DEFAULT 'pending',
  note text,
  added_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, username)
);
CREATE TABLE user_settings (
  user_id bigint PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  daily_enabled boolean NOT NULL DEFAULT true,
  daily_time text NOT NULL DEFAULT '09:00'
);
CREATE TABLE digest_deliveries (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  local_date date NOT NULL,
  kind text NOT NULL DEFAULT 'daily',
  status text NOT NULL DEFAULT 'claimed',
  attempts integer NOT NULL DEFAULT 1,
  items jsonb,
  claimed_at timestamptz NOT NULL DEFAULT now(),
  sent_at timestamptz,
  UNIQUE (user_id, local_date)
);
CREATE TABLE digest_items (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id bigint NOT NULL REFERENCES trend_posts(id),
  digest_id bigint,
  shown_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, post_id)
);
CREATE TABLE script_requests (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  post_id bigint NOT NULL REFERENCES trend_posts(id),
  source text NOT NULL,
  status text NOT NULL DEFAULT 'waiting_rs03',
  context jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (user_id, post_id)
);
UPDATE plan_limits SET value = 5 WHERE key = 'competitors_max';
`,
  },
  {
    id: 4,
    sql: `
ALTER TABLE user_settings ADD COLUMN script_duration text NOT NULL DEFAULT '45-60';
ALTER TABLE user_settings ADD COLUMN script_goal text;
ALTER TABLE user_settings ADD COLUMN script_format text NOT NULL DEFAULT 'talking';
ALTER TABLE user_settings ADD COLUMN script_style text NOT NULL DEFAULT 'casual';
CREATE TABLE script_formulas (
  id text NOT NULL,
  version text NOT NULL,
  status text NOT NULL,
  source text NOT NULL,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version)
);
CREATE TABLE formula_audit (
  id bigserial PRIMARY KEY,
  at timestamptz NOT NULL DEFAULT now(),
  actor text NOT NULL,
  action text NOT NULL,
  formula_id text,
  version text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb
);
CREATE TABLE scripts (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  post_id bigint REFERENCES trend_posts(id),
  topic text NOT NULL,
  source jsonb NOT NULL DEFAULT '{}'::jsonb,
  settings jsonb NOT NULL DEFAULT '{}'::jsonb,
  formula_id text NOT NULL,
  formula_version text NOT NULL,
  current_version integer NOT NULL DEFAULT 1,
  used_formulas jsonb NOT NULL DEFAULT '[]'::jsonb,
  saved boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX scripts_user ON scripts (user_id, created_at DESC);
CREATE TABLE script_versions (
  id bigserial PRIMARY KEY,
  script_id bigint NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  n integer NOT NULL,
  kind text NOT NULL,
  content jsonb NOT NULL,
  provider text NOT NULL,
  model text NOT NULL,
  prompt_version text NOT NULL,
  synthetic boolean NOT NULL DEFAULT false,
  cost_micro bigint NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (script_id, n)
);
CREATE TABLE script_jobs (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  request_key text NOT NULL,
  status text NOT NULL DEFAULT 'running',
  script_id bigint,
  ledger_id bigint,
  created_at timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz,
  UNIQUE (user_id, request_key)
);
CREATE TABLE script_feedback (
  id bigserial PRIMARY KEY,
  script_id bigint NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  version integer NOT NULL,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason text NOT NULL,
  formula_id text NOT NULL,
  formula_version text NOT NULL,
  prompt_version text NOT NULL,
  model text NOT NULL,
  synthetic boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (script_id, version, user_id)
);
UPDATE plan_limits SET value = 60 WHERE plan = 'standard' AND key = 'scripts_per_month';
UPDATE plan_limits SET value = 20 WHERE plan = 'standard' AND key = 'reel_analyses_per_month';
INSERT INTO plan_limits (plan, key, value) VALUES ('trial','free_scripts',1), ('standard','free_scripts',1) ON CONFLICT DO NOTHING;
`,
  },
  {
    id: 5,
    sql: `
ALTER TABLE profiles ADD COLUMN lore jsonb NOT NULL DEFAULT '{}'::jsonb;
CREATE TABLE methodology_items (
  id text NOT NULL,
  version text NOT NULL,
  type text NOT NULL,
  origin text NOT NULL,
  scope text NOT NULL DEFAULT 'universal',
  visibility text NOT NULL DEFAULT 'public',
  source text NOT NULL,
  derived_from text,
  data jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (id, version)
);
CREATE TABLE script_evaluations (
  id bigserial PRIMARY KEY,
  script_id bigint NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  version integer NOT NULL,
  evaluator text NOT NULL,
  scores jsonb NOT NULL,
  notes text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (script_id, version, evaluator)
);
`,
  },
  {
    id: 6,
    sql: `
CREATE TABLE pilot_users (
  tg_id bigint PRIMARY KEY,
  added_by bigint,
  note text,
  added_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE user_limits (
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key text NOT NULL,
  value bigint NOT NULL,
  PRIMARY KEY (user_id, key)
);
ALTER TABLE script_versions ADD COLUMN latency_ms integer;
ALTER TABLE script_versions ADD COLUMN tokens integer NOT NULL DEFAULT 0;
CREATE TABLE script_reviews (
  id bigserial PRIMARY KEY,
  script_id bigint NOT NULL REFERENCES scripts(id) ON DELETE CASCADE,
  version integer NOT NULL,
  reviewer_user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  rating integer,
  comment text,
  good_parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  bad_parts jsonb NOT NULL DEFAULT '[]'::jsonb,
  formula_id text NOT NULL,
  formula_version text NOT NULL,
  prompt_version text NOT NULL,
  model text NOT NULL,
  synthetic boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (script_id, version, reviewer_user_id)
);
INSERT INTO plan_limits (plan, key, value) VALUES
  ('pilot','scripts_per_month',30), ('pilot','free_scripts',1), ('pilot','site_analyses_per_day',6), ('pilot','monthly_cost_micro_usd',1500000),
  ('pilot','competitors_max',5), ('pilot','top_reels_views_per_day',5), ('pilot','reel_analyses_per_month',20)
ON CONFLICT DO NOTHING;
`,
  },
  {
    id: 7,
    sql: `
ALTER TABLE trendsee_ops ADD COLUMN error_kind text;
ALTER TABLE trendsee_ops ADD COLUMN diag jsonb;
`,
  },
  {
    id: 8,
    sql: `
ALTER TABLE trend_posts ADD COLUMN viral_coef double precision;
ALTER TABLE trend_posts ADD COLUMN reshares integer;
ALTER TABLE trend_posts ADD COLUMN transcript text;
ALTER TABLE trend_posts ADD COLUMN context_status text;
ALTER TABLE trend_posts ADD COLUMN preview_url text;
ALTER TABLE trend_cache ADD COLUMN meta jsonb;
ALTER TABLE trend_cache ADD COLUMN attempts integer NOT NULL DEFAULT 0;
ALTER TABLE trend_cache ADD COLUMN empty boolean NOT NULL DEFAULT false;
ALTER TABLE user_settings ADD COLUMN trend_days integer;
CREATE TABLE ai_searches (
  id bigserial PRIMARY KEY,
  query_key text NOT NULL UNIQUE,
  query text NOT NULL,
  mode text NOT NULL,
  provider_id text,
  status text NOT NULL DEFAULT 'creating',
  price_units integer NOT NULL DEFAULT 0,
  result_count integer,
  error_code text,
  last_error text,
  op_id bigint,
  created_by bigint,
  results jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  polled_at timestamptz,
  completed_at timestamptz
);
CREATE TABLE ai_search_waiters (
  search_id bigint NOT NULL REFERENCES ai_searches(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  notified boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (search_id, user_id)
);
CREATE TABLE digest_reports (
  id bigserial PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  kind text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  report jsonb NOT NULL
);
INSERT INTO plan_limits (plan, key, value) VALUES ('trial','ai_searches_per_day',1), ('pilot','ai_searches_per_day',1), ('standard','ai_searches_per_day',2) ON CONFLICT DO NOTHING;
`,
  },
];

export async function migrate(db: Db) {
  await db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (id integer PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())');
  const done = new Set((await db.query<{ id: number }>('SELECT id FROM schema_migrations')).map(row => Number(row.id)));
  for (const migration of MIGRATIONS) {
    if (done.has(migration.id)) continue;
    await db.tx(async q => {
      for (const statement of migration.sql.split(/;\s*\n/).map(part => part.trim()).filter(Boolean)) await q.query(statement);
      await q.query('INSERT INTO schema_migrations (id) VALUES ($1)', [migration.id]);
    });
  }
}
