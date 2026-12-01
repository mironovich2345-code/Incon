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
