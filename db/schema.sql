-- ============================================================
-- CS2 Market Tracker v2 — PostgreSQL Schema
-- Сумісно з Neon, Supabase, Railway, Vercel Postgres
-- ============================================================

CREATE TABLE IF NOT EXISTS items (
  id SERIAL PRIMARY KEY,
  market_hash_name TEXT NOT NULL UNIQUE,
  icon_url TEXT,
  category TEXT NOT NULL DEFAULT 'Інше',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS price_snapshots (
  id BIGSERIAL PRIMARY KEY,
  market_hash_name TEXT NOT NULL,
  currency SMALLINT NOT NULL DEFAULT 1,
  price_cents INTEGER NOT NULL CHECK (price_cents > 0),
  volume INTEGER,
  source TEXT NOT NULL DEFAULT 'steam_overview',
  recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_price_snapshots_dedup
  ON price_snapshots (market_hash_name, currency, recorded_at);

CREATE INDEX IF NOT EXISTS idx_price_snapshots_lookup
  ON price_snapshots (market_hash_name, currency, recorded_at DESC);

CREATE TABLE IF NOT EXISTS ai_forecasts (
  id BIGSERIAL PRIMARY KEY,
  market_hash_name TEXT NOT NULL,
  currency SMALLINT NOT NULL DEFAULT 1,
  model TEXT NOT NULL,
  current_price_cents INTEGER NOT NULL,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_forecasts_lookup
  ON ai_forecasts (market_hash_name, currency, created_at DESC);

CREATE TABLE IF NOT EXISTS user_watchlists (
  steam_id TEXT NOT NULL,
  market_hash_name TEXT NOT NULL,
  icon_url TEXT,
  category TEXT NOT NULL DEFAULT 'Інше',
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (steam_id, market_hash_name)
);

CREATE INDEX IF NOT EXISTS idx_watchlists_steam
  ON user_watchlists (steam_id, added_at DESC);

CREATE TABLE IF NOT EXISTS user_preferences (
  steam_id TEXT PRIMARY KEY,
  pinned_hash_name TEXT,
  currency SMALLINT NOT NULL DEFAULT 1,
  price_mode TEXT NOT NULL DEFAULT 'buyer',
  period TEXT NOT NULL DEFAULT '30d',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Представлення для швидкого пошуку предметів до автооновлення Cron
CREATE OR REPLACE VIEW v_tracked_items AS
  SELECT DISTINCT market_hash_name FROM (
    SELECT market_hash_name FROM user_watchlists
    UNION
    SELECT market_hash_name FROM items
    ORDER BY market_hash_name
  ) t
  LIMIT 60;
