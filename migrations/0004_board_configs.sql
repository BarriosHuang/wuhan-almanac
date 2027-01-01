-- 看板云端配置表 (board_configs)：用于在 Mac / 手机 / Kindle 之间自动同步日程倒数、便签与看板自定义配置
CREATE TABLE IF NOT EXISTS board_configs (
  board_id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL DEFAULT '{}',
  updated_ts_ms INTEGER NOT NULL,
  updated_time_cst TEXT NOT NULL,
  updated_device_id TEXT NOT NULL DEFAULT ''
);

-- 预置 Rosa 的期待日程（1.23 寒假开始 · 每年 2.8 Rosa 生日 ★ · 7.1 暑假开始）
INSERT OR REPLACE INTO board_configs
  (board_id, config_json, updated_ts_ms, updated_time_cst, updated_device_id)
VALUES
  (
    'rosa',
    '{"milestones":[{"date":"2027-01-23","title":"寒假开始"},{"date":"02-08","title":"Rosa 生日 ★"},{"date":"2027-07-01","title":"暑假开始"}],"familyNote":"","lblJubao":"陪橘宝","lblUkulele":"尤克里里","lblRead":"读一页书"}',
    1798824240000,
    '2027-01-02T01:24:00+08:00',
    'seed'
  );
