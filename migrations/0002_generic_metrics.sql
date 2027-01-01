-- 江汉历书 · v2 Generic Metrics & Multi-Terminal Migration (Additive, Zero-Downtime)
-- Scales cleanly to 50-100+ personal life/work metrics and multiple independent Kindle terminals
-- while preserving 100% backwards compatibility with keel_events and keel_daily.

-- 1. Extend keel_events additively for float/decimal metrics, units, terminal boards, and notes
ALTER TABLE keel_events ADD COLUMN delta_num REAL NOT NULL DEFAULT 0;
ALTER TABLE keel_events ADD COLUMN value_num REAL;
ALTER TABLE keel_events ADD COLUMN unit TEXT NOT NULL DEFAULT '';
ALTER TABLE keel_events ADD COLUMN board_id TEXT NOT NULL DEFAULT 'home';
ALTER TABLE keel_events ADD COLUMN note TEXT;

-- Composite index for O(touched metric) per-day folding even at 100+ metrics
CREATE INDEX IF NOT EXISTS idx_keel_events_day_field_ts
  ON keel_events (day_date, field, event_ts_ms, event_id);

-- Backfill numeric columns for any pre-existing v1 rows
UPDATE keel_events
   SET delta_num = COALESCE(delta_int, 0),
       value_num = CASE WHEN value_int IS NOT NULL THEN CAST(value_int AS REAL) ELSE NULL END
 WHERE value_num IS NULL AND (delta_int != 0 OR value_int IS NOT NULL);

-- 2. Generic Metric Definition Registry (supports 50-100+ metrics without schema changes)
CREATE TABLE IF NOT EXISTS metric_defs (
  metric_key TEXT PRIMARY KEY,
  label_zh TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'life',
  data_type TEXT NOT NULL,                  -- 'integer' | 'float' | 'boolean' | 'enum' | 'text'
  unit TEXT NOT NULL DEFAULT '',
  agg_mode TEXT NOT NULL,                   -- 'sum' | 'last' | 'max' | 'min' | 'avg' | 'count'
  default_json TEXT NOT NULL DEFAULT 'null',
  min_num REAL,
  max_num REAL,
  step_num REAL,
  enum_json TEXT,
  boards_json TEXT NOT NULL DEFAULT '["home"]',
  sort_order INTEGER NOT NULL DEFAULT 100,
  active INTEGER NOT NULL DEFAULT 1,
  updated_time_cst TEXT NOT NULL
);

-- Seed the 5 current Keelbook production metrics
INSERT OR IGNORE INTO metric_defs
  (metric_key, label_zh, category, data_type, unit, agg_mode, default_json, min_num, max_num, step_num, enum_json, boards_json, sort_order, active, updated_time_cst)
VALUES
  ('sounding', '测深状态', 'mind', 'enum', '', 'last', '"cruise"', NULL, NULL, NULL, '["shallow","cruise","deep"]', '["home","work"]', 5, 1, '2027-01-01T00:00:00+08:00'),
  ('water', '饮水 · 四刻', 'health', 'integer', '杯', 'sum', '0', 0, 4, 1, NULL, '["home"]', 10, 1, '2027-01-01T00:00:00+08:00'),
  ('move', '动身 · 江风', 'health', 'boolean', '', 'last', 'false', 0, 1, 1, NULL, '["home"]', 20, 1, '2027-01-01T00:00:00+08:00'),
  ('craft', '留白 · 亲手', 'mind', 'boolean', '', 'last', 'false', 0, 1, 1, NULL, '["home"]', 30, 1, '2027-01-01T00:00:00+08:00'),
  ('sleep', '止键 · 早息', 'life', 'boolean', '', 'last', 'false', 0, 1, 1, NULL, '["home"]', 40, 1, '2027-01-01T00:00:00+08:00');

-- 3. Normalized Generic Daily Summary Table: (day_date, metric_key)
CREATE TABLE IF NOT EXISTS metric_daily (
  day_date TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  data_type TEXT NOT NULL,
  agg_mode TEXT NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  value_num REAL,
  value_text TEXT,
  sample_count INTEGER NOT NULL DEFAULT 0,
  event_count INTEGER NOT NULL DEFAULT 0,
  min_num REAL,
  max_num REAL,
  sum_num REAL,
  last_num REAL,
  first_event_ts_ms INTEGER,
  last_event_ts_ms INTEGER,
  last_device_id TEXT,
  updated_time_cst TEXT NOT NULL,
  PRIMARY KEY (day_date, metric_key)
);

CREATE INDEX IF NOT EXISTS idx_metric_daily_metric_day
  ON metric_daily (metric_key, day_date);

-- 4. Multi-Terminal Registry (tracks multiple independent Kindles, Mac, phones)
CREATE TABLE IF NOT EXISTS terminal_devices (
  device_id TEXT PRIMARY KEY,
  device_label TEXT NOT NULL DEFAULT '',
  board_id TEXT NOT NULL DEFAULT 'home',
  subscribed_metrics_json TEXT,
  first_seen_cst TEXT NOT NULL,
  last_seen_cst TEXT NOT NULL,
  last_seen_ts_ms INTEGER NOT NULL
);
