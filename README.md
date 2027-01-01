# 江汉历书 · Ephemeris Wuhanensis

专为 **7 寸 23 款 Kindle Paperwhite（300 PPI 16 阶灰阶墨水屏）** 打造的武汉竖屏常亮生活历书看板，支持基于 **Cloudflare D1** 的多设备长期事件记录、离线暂存补传与任意日期范围 CSV / JSON 导出。

## 特性
- **零滚动铜版画一屏版式**：开放式顶栏融合、一键「疏朗 / 全景」切换、零动画、零外链字体/CDN（在武汉网络环境秒开）。
- **纯本地天象历算 + 边缘气象聚合**：离线计算武汉（`30.5928°N, 114.3055°E`）太阳高度弧、日出日落、月相、农历干支与二十四节气七十二候；通过 `/api/data` 在 Cloudflare 边缘聚合武汉气象、AQI 与汇率。
- **Cloudflare D1 通用指标与事件溯源存储（`/api/keel` · 支持扩展至 50～100+ 指标与多台独立 Kindle）**：
  - 每次点击 0 毫秒本地反馈并写入 `localStorage` 缓存与离线队列，后台异步同步至 D1；
  - 通过指标注册表 `metric_defs` 统一定义任意生活/工作指标的数据类型（`integer` / `float` / `boolean` / `enum` / `text`）、单位、取值边界与汇总方式（`sum` / `last` / `max` / `min` / `avg` / `count`）；
  - 保留每次打卡的独立事件与精确时间戳（`keel_events`），按 `(day_date, metric_key)` 确定性折叠生成通用每日汇总（`metric_daily`），并持续双写兼容 `keel_daily`；
  - 通过 `terminal_devices` 与 `?board=<id>` 看板组支持多台独立 Kindle / Mac / 手机共享或分屏订阅指标，互不覆盖；
  - 接口强制校验 Cloudflare Pages 加密环境变量 `KEEL_AUTH_TOKEN`，前端公开源码不包含任何凭证。

## 数据查询、导出与指标注册接口（`/api/keel`）
需在请求头携带 `Authorization: Bearer <KEEL_AUTH_TOKEN>`（或在浏览器 `?` 设置面板配置一次口令后直接点击下载）：

```bash
# 1. 导出经典每日汇总 CSV（向后兼容）
curl -H "Authorization: Bearer <YOUR_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=daily&format=csv&download=1" \
  -o wuhan-daily.csv

# 2. 导出通用指标宽表 CSV（每行一日、每列一个指标，适合 Excel/Numbers）
curl -H "Authorization: Bearer <YOUR_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=wide_daily&format=csv&download=1" \
  -o wuhan-wide.csv

# 3. 导出通用指标长表 CSV（含单位、类型、样本数、日最值，适合 Pandas/SQL）
curl -H "Authorization: Bearer <YOUR_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=metrics_daily&format=csv&download=1" \
  -o wuhan-metrics-long.csv

# 4. 导出每次打卡独立事件明细 CSV（支持 metrics=、category=、board=、device= 过滤）
curl -H "Authorization: Bearer <YOUR_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=events&format=csv&download=1" \
  -o wuhan-events.csv

# 5. 查看全部已注册指标定义与多台终端设备状态
curl -H "Authorization: Bearer <YOUR_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?type=meta"

# 6. 新增/更新自定义生活或工作指标定义（无需改表结构）
curl -X POST -H "Authorization: Bearer <YOUR_TOKEN>" -H "Content-Type: application/json" \
  "https://wuhan-almanac.pages.dev/api/keel" \
  -d '{"action":"upsert_metrics","metrics":[{"metricKey":"deep_work_min","labelZh":"深度工作","category":"work","dataType":"integer","unit":"min","aggMode":"sum","defaultVal":0,"minNum":0,"boards":["work"]}]}'
```

## Kindle Paperwhite 常亮使用步骤
1. **固件 5.18 / 5.19+（含 5.19.2）**：在 Kindle USB 根目录创建无后缀空文件 `TESTD_PREVENT_SCREENSAVER`，安全弹出后重启即可关闭自动锁屏（删除该文件并重启可恢复）。较早固件可用搜索框 `~ds`，5.19 原生菜单也可在「设置 → 设备选项 → 休眠定时器」设为最长 1 小时。
2. 首次绑定同步口令：点页面右上角 **`设置`**（或右下角同步状态栏），或者直接访问极简独立配置页 **`https://wuhan-almanac.pages.dev/setup`** 填入同步口令保存；也可在设备浏览器访问一次 `https://wuhan-almanac.pages.dev/#token=<YOUR_TOKEN>`（页面会自动保存口令到本地并立即清除地址栏中的 `#token=`）。

## 部署与维护
```bash
# 应用 D1 表结构
npx wrangler d1 execute wuhan-almanac-db --remote --file=migrations/0001_init.sql

# 轮换认证口令
npx wrangler pages secret put KEEL_AUTH_TOKEN --project-name wuhan-almanac

# 部署到 Cloudflare Pages
npx wrangler pages deploy --branch main
```
