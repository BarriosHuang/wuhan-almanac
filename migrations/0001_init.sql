-- 江汉历书 · Cloudflare D1 Schema
-- 1. Immutable tap & migration event log (Asia/Shanghai UTC+8 day partitioning)
CREATE TABLE IF NOT EXISTS keel_events (
  event_id TEXT PRIMARY KEY,
  day_date TEXT NOT NULL,
  event_ts_ms INTEGER NOT NULL,
  event_time_cst TEXT NOT NULL,
  received_ts_ms INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  device_label TEXT NOT NULL DEFAULT '',
  field TEXT NOT NULL,
  op TEXT NOT NULL,
  delta_int INTEGER NOT NULL DEFAULT 0,
  value_int INTEGER,
  value_text TEXT
);

CREATE INDEX IF NOT EXISTS idx_keel_events_day_ts
  ON keel_events (day_date, event_ts_ms, event_id);

CREATE INDEX IF NOT EXISTS idx_keel_events_ts
  ON keel_events (event_ts_ms);

-- 2. Materialized daily summary table (deterministically recomputed from keel_events)
CREATE TABLE IF NOT EXISTS keel_daily (
  day_date TEXT PRIMARY KEY,
  water INTEGER NOT NULL DEFAULT 0,
  move INTEGER NOT NULL DEFAULT 0,
  craft INTEGER NOT NULL DEFAULT 0,
  sleep INTEGER NOT NULL DEFAULT 0,
  sounding TEXT NOT NULL DEFAULT 'cruise',
  event_count INTEGER NOT NULL DEFAULT 0,
  first_event_ts_ms INTEGER,
  last_event_ts_ms INTEGER,
  updated_time_cst TEXT NOT NULL
);
