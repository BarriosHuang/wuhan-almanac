-- 罗莎的博物手帐 (Rosa's Field Notes) · board = 'rosa' 独立指标注册
-- 与 Wilson 的 board = 'home' 指标完全隔离，共享同一 Cloudflare D1 数据库。

INSERT OR REPLACE INTO metric_defs
  (metric_key, label_zh, category, data_type, unit, agg_mode, default_json, min_num, max_num, step_num, enum_json, boards_json, sort_order, active, updated_time_cst)
VALUES
  ('rosa_mood', 'Rosa · 今日心情', 'rosa', 'enum', '', 'last', '"sunny"', NULL, NULL, NULL, '["sunny","breezy","cozy","curious"]', '["rosa"]', 205, 1, '2027-01-02T00:45:00+08:00'),
  ('rosa_water', 'Rosa · 小水壶', 'rosa', 'integer', '杯', 'sum', '0', 0, 4, 1, NULL, '["rosa"]', 210, 1, '2027-01-02T00:45:00+08:00'),
  ('rosa_jubao', 'Rosa · 陪橘宝', 'rosa', 'boolean', '', 'last', 'false', 0, 1, 1, NULL, '["rosa"]', 220, 1, '2027-01-02T00:45:00+08:00'),
  ('rosa_ukulele', 'Rosa · 尤克里里', 'rosa', 'boolean', '', 'last', 'false', 0, 1, 1, NULL, '["rosa"]', 230, 1, '2027-01-02T00:45:00+08:00'),
  ('rosa_read', 'Rosa · 读一页书', 'rosa', 'boolean', '', 'last', 'false', 0, 1, 1, NULL, '["rosa"]', 240, 1, '2027-01-02T00:45:00+08:00');
