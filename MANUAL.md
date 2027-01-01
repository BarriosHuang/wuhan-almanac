# 江汉历书 · Ephemeris Wuhanensis — 系统架构、数据流与操作手册 (MANUAL)

> 版本：Rev 1.3 · 2027-01-02 · 武汉（`30.5928°N, 114.3055°E` · `Asia/Shanghai UTC+8`）  
> 状态：源码、Cloudflare D1 五表结构与生产环境（`/` · `/rosa` · `/setup`）已双重实测验证  
> 图文交互完整版：[江汉历书_EPHEMERIS_WUHANENSIS_系统架构与操作手册_MANUAL.html](file:///Users/wilson/agy/%E6%B1%9F%E6%B1%89%E5%8E%86%E4%B9%A6_EPHEMERIS_WUHANENSIS_%E7%B3%BB%E7%BB%9F%E6%9E%B6%E6%9E%84%E4%B8%8E%E6%93%8D%E4%BD%9C%E6%89%8B%E5%86%8C_MANUAL.html)

---

## 01 · 设计哲学与墨水屏工程约束

- **目标设备**：Kindle Paperwhite 5（11th Gen，`PW5`，6.8 寸 300 PPI 16 阶灰阶墨水屏，物理分辨率 `1236×1648`，固件 `5.19.2`），同时兼容 Mac 与手机浏览器访问。
- **铜版画排线替代中间灰**：禁用 CSS 阴影与渐变，使用 5 组内联 SVG `<pattern>`（45° 斜纹、加密斜纹、交叉排线、点刻、两江水纹）在 300 PPI 黑白屏上呈现清晰层次。
- **零动画与防残影机制**：禁用全部 CSS 动画与过渡；时钟按分钟整点静默更新（无秒针）；提供手动 `[清屏]`（260ms 黑 → 170ms 白全屏反色重绘）与默认开启的整点自动清屏。
- **武汉网络零外链秒开**：前端单文件零 Google Fonts、零第三方 CDN；公共气象、AQI 与汇率由同源边缘接口 `/api/data` 统一拉取。
- **免越狱「顶栏视觉消隐」与「疏朗 / 全景」模式**：
  - Kindle 原生浏览器顶部保留白色地址栏（且 KOReader 属于本地电子书阅读器，不能直接运行动态网页看板）。
  - 页面采用去除顶边框的开放式报头与浏览器白色顶栏融合，并提供一键切换 **`疏朗`**（`?airy=1`）大字模式，隐藏跨区航尺与汇率条，将释放出的纵向空间让给天象、气温、月历、龙骨四事与压舱铭文。
- **Kindle WebKit 设置页兼容与 `/setup` 独立备用入口**：
  - Kindle 浏览器对 `position: fixed` + `inset: 0` 浮层支持不佳，且虚拟键盘弹出时无法滚动 fixed 浮层；因此点击右上角 **`设置`**（或点击右下角同步状态栏）时，页面直接切换为**全屏文档流设置页**（避开 `inset` 简写，口令框采用明文显示便于墨水屏核对，并保持 ES5 兼容）。
  - 额外提供零浮层的 **`/setup`** 极简独立配置页（`public/setup.html`），与主页共享同源 `localStorage`，方便 Kindle 首次绑定口令与排查云端连接。

---

## 02 · 五栏版面与纯本地历算引擎

1. **Band 1 · 报头与纪年栏**：公历、农历干支、二十四节气与七十二候、武汉静默时钟及工具栏（`疏朗 / 清屏 / 反色 / A± / 设置`）。
2. **Band 2 · 双联铜版画**：
   - **左盘（江汉浑天 · 纯本地离线计算）**：基于儒略日、太阳黄经 `λ`、赤纬与均时差计算武汉真实日出/日中/日落、太阳实时仰角与昼长；以朔望月周期 `29.53059` 日渲染交叉排线月相盘；底部附 **2027 年轮刻度尺**。
   - **右盘（江城气象 · `/api/data` 实况）**：实时温度/体感/湿度/气压/AQI、8 方位风向玫瑰、武汉湿冷/暑热生活提示、24 小时温雨曲线与未来 4 日预报。
3. **Band 3 · 同轴三地航尺**（疏朗模式可收起）：`武汉·BGC (UTC+8)`、`欧洲 CET`、`美东 EST` 24 小时昼夜标尺与 `15–22h` 欧亚协同窗。
4. **Band 4 · 当月历表 × 龙骨每日四事**：
   - 左栏：周一起始月历（含节气日点标）+ 下节气、岁时节日与自定义锚点倒计时。
   - 右栏：测深状态（浅滩 / 巡航 / 深水）+ 饮水四刻、动身、留白、止键 4 枚 0ms 反色打卡格 + 汇率/日照速览条。
5. **Band 5 · 压舱铭文与微缩状态栏**：36 则按日轮换铭文（点按左侧印章手动切换）、实况更新时间、D1 同步状态（点按右下角状态栏同样可进入 `设置`）与整点清屏状态。

---

## 03 · 整体架构与三路数据流

```text
[01 发布网页 · 更新代码时执行]
  Mac · AGY (public/, functions/, migrations/, wrangler.toml)
    ──(Wrangler / git push)──> Cloudflare Pages (/ · /setup · Functions) + GitHub
    ──(访问网址)──> Kindle / 手机 / Mac 浏览器

[02 更新公共信息 · 打开页面时及每 15 分钟]
  看板页面 (每分钟本地重算时钟与天象)
    <──(同源 GET /api/data)──> Cloudflare Pages Function (边缘缓存 10m)
    <──(三路并行查询, 4.5s 超时)──> Open-Meteo 天气 · Open-Meteo AQI · Open ER-API 汇率

[03 同步打卡与测深 · 配置口令后点击 350ms 防抖上传 + 每 5 分钟拉取]
  Kindle / 手机 / Mac (0ms 本地写入 localStorage + outbox 队列)
    <──(Bearer / HttpOnly Cookie → /api/keel)──> 鉴权去重与折叠引擎
    <──(SQL 事务)──> Cloudflare D1 (wuhan-almanac-db, APAC): metric_defs + keel_events + metric_daily + keel_daily + terminal_devices
```

- **部署后，Mac 可以关机**：日常运行时 Kindle 直接访问 Cloudflare 边缘网络。
- **状态栏判读**：右下角显示 `本地存储` 表示尚未配置同步口令（仅保存在当前设备本地）；显示 `D1 已同步` 表示云端同步正常；显示 `待补传 N` 表示离线队列仍有未确认事件。

---

## 04 · 看板自动刷新与三级降级时序

1. `GET /` 加载单文件页面后，0ms 读取本地缓存配置、打卡状态与上一次天气实况。
2. 定时器对齐整分，每分钟在本地重算时钟、太阳仰角、月相、农历与航尺（整点按需执行清屏）。
3. 打开页面时及每 15 分钟发起 `GET /api/data`，边缘并行查询天气、AQI 与汇率（天气为主数据，AQI 或汇率超时可独立留空而不阻断主响应）。
4. 若 `/api/data` 不可用（例如双击打开本地单文件 HTML），客户端自动降级直连 Open-Meteo 获取天气并沿用缓存 AQI/汇率；完全断网时保留上次实况与全部本地天象历算。
5. **如何判断数据是否新鲜**：右上角时钟走动仅代表本机页面运行中；判断天气新鲜度请看左下角 **`实况 HH:MM`**。

---

## 05 · 打卡同步、断网补传与幂等去重

### 正常跨设备同步（Kindle → 手机）
1. 在 Kindle 点一次「饮水」，本地 0ms 将杯数从 `1` 改为 `2` 并立即刷新墨水屏，同时生成唯一 `event_id`、当前毫秒戳 `tsMs` 与 `delta: +1` 的事件写入离线队列 `wuhan_almanac_outbox_v1`。
2. 停止点击约 `350ms` 后合批发送 `POST /api/keel`（连续点击自动合并为一次请求）。
3. 服务端恒定时间比对 `KEEL_AUTH_TOKEN` 的 SHA-256 摘要，以 `INSERT OR IGNORE` 写入 `keel_events`，随后按 `(event_ts_ms ASC, event_id ASC)` 重新折叠当日 `keel_daily` 并返回 `acceptedIds` 与最新 `today`。
4. 客户端移除已确认事件，并将请求在途期间新产生的点击叠加在服务端 `today` 上。
5. 手机在打开页面、切回前台或每 5 分钟定时发起 `events: []` 的同步拉取，自动更新为 `2` 杯。

### 断网并发打卡与丢包重试去重
- 假设起始为 `1` 杯：`08:30` Kindle 断网记 1 杯（事件 A 暂存本地队列）；`08:40` 手机在线记 1 杯（事件 B 入库，云端 `2` 杯）；`09:00` Kindle 恢复联网 `0.5s` 后自动补传事件 A（沿用 `08:30` 原时间戳与原 ID），服务端按时间线合并为 **`3` 杯**，互不覆盖。
- 若确认响应丢包导致 Kindle 重发同一事件 A，因 `event_id` 主键唯一，D1 严格忽略重复插入，仍为 `3` 杯。
- **注意区别**：网络重发沿用同一 `event_id` 只计一次；如果人手为同一杯水在两台设备分别各点一次，会生成两个不同 `event_id`，会计作两杯。

---

## 06 · 本机与云端数据结构字典

### 浏览器 `localStorage`（每台设备各存一份）
- `wuhan_almanac_cfg_v1`：字号、疏朗/全景、反色、整点清屏、自定义倒计时与设备名。
- `wuhan_almanac_device_id_v1`：当前设备持久随机 ID（`dev_xxxxxxxx`）。
- `wuhan_almanac_sync_token_v1`：当前设备本地保存的同步口令（绝不写入源码）。
- `wuhan_almanac_wx_v1`：最近一次成功的武汉公共实况缓存。
- `wuhan_almanac_keel_YYYY-MM-DD`：按武汉日期（`UTC+8`）划分的每日状态缓存。
- `wuhan_almanac_outbox_v1`：断网待传事件队列（上限 2000 条）。
- `wuhan_almanac_migrated_v1`：本机旧记录迁移完成日期表。

### Cloudflare D1（`wuhan-almanac-db` · APAC · v2 通用 50–100+ 指标模型）
- **`metric_defs`**（指标注册表）：`metric_key (PK)`, `label_zh`, `category`, `data_type (integer|float|boolean|enum|text)`, `unit`, `agg_mode (sum|last|max|min|avg|count)`, `default_json`, `min_num`, `max_num`, `step_num`, `enum_json`, `boards_json`, `sort_order`, `active`, `updated_time_cst`。新增指标无需改表结构，通过 `POST /api/keel`（`action: "upsert_metrics"`）注册即可，也支持未注册合法键名自动推断入表。
- **`keel_events`**（统一事件明细表）：`event_id (PK)`, `day_date`, `event_ts_ms`, `event_time_cst`, `received_ts_ms`, `device_id`, `device_label`, `board_id`, `field (metric_key)`, `op`, `delta_int`, `delta_num`, `value_int`, `value_num`, `value_text`, `unit`, `note`；建有复合索引 `(day_date, field, event_ts_ms, event_id)`，100 指标下每次打卡只折叠被触发的单个 `(day_date, metric_key)`。
- **`metric_daily`**（通用窄表每日汇总）：`PRIMARY KEY (day_date, metric_key)`，保存 `value_num`, `value_text`, `unit`, `sample_count`, `event_count`, `min_num`, `max_num`, `sum_num`, `last_num`, `first_event_ts_ms`, `last_event_ts_ms`, `last_device_id`, `updated_time_cst`。
- **`terminal_devices`**（多终端注册表）：`device_id (PK)`, `device_label`, `board_id`, `subscribed_metrics_json`, `first_seen_cst`, `last_seen_cst`, `last_seen_ts_ms`；不同 Kindle 可通过 `?board=home`、`/rosa`（`board=rosa`）、`/work`（`board=work`）订阅不同指标组并共享同一 D1 数据库（空拉取心跳每 15 分钟节流一次写盘）。
- **`board_configs`**（看板云端配置表 · `0004`）：`board_id (PK)`, `config_json`, `updated_ts_ms`, `updated_time_cst`, `updated_device_id`；专门存放跨日持久配置（如 Rosa 的期待日程清单、家里小便签、自定义卡片名，以及后续 `/work` 的多 AI 订阅账期、积分与冷却时间戳），随 `POST /api/keel` 自动在 Mac / 手机 / Kindle 之间同步。
- **`keel_daily`**（经典 5 项向后兼容汇总表）：当 5 项核心指标（`water, move, craft, sleep, sounding`）更新时自动同步维护，保证旧接口与已有查询 100% 兼容。

### 合并规则要点
- `water`：逐杯累加（`delta +1`，上限 4）；满 4 再点写入 `reset` 归零；`migrate` 仅在当日尚无实时饮水事件时生效。
- `move / craft / sleep`：各字段独立保留最后一次 `set` 状态，互不覆盖。
- `sounding`：取最后一次选择的 `shallow / cruise / deep`。
- `event_count`：包含迁移与归零事件总数，不能直接当作饮水杯数。
- **选表建议**：查某日最终结果看 `keel_daily`，查具体打卡时刻、设备来源或重置历史看 `keel_events`。

---

## 07 · 旧记录自动迁移与 CSV / JSON 导出

1. **自动迁移**：在存有旧记录的原设备浏览器填入同步口令保存，客户端自动扫描未迁移日期，按非默认字段生成固定 ID `mig_<deviceId>_<day>_<field>`（时间戳取当天 `00:00:01+08:00` 占位值），每批最多 120 条上传，剩余项 `1.2s` 后续传。
2. **清除缓存前核对**：先确认原设备无「待补传」，再导出一份完整 JSON 抽查旧日期；旧记录迁移占位时间不可用来推断实际饮水时刻。
3. **导出接口（`GET /api/keel`）**：支持 `from`、`to`（`YYYY-MM-DD`，默认近 30 天）、过滤参数 `metrics=` / `category=` / `board=` / `device=`、`type`（`daily | metrics_daily | wide_daily | events | meta | both`）、`format`（`json | csv`）、`download=1`（CSV 自动附 UTF-8 BOM）。

```bash
# 1. 经典每日汇总 CSV（5 项核心指标）
curl -H "Authorization: Bearer <YOUR_KEEL_AUTH_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=daily&format=csv&download=1" \
  -o wuhan-daily.csv

# 2. 通用指标宽表 CSV（每行一日、每列一个指标）
curl -H "Authorization: Bearer <YOUR_KEEL_AUTH_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=wide_daily&format=csv&download=1" \
  -o wuhan-wide.csv

# 3. 通用指标长表 CSV（含单位、类型、样本数、日最值）
curl -H "Authorization: Bearer <YOUR_KEEL_AUTH_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=metrics_daily&format=csv&download=1" \
  -o wuhan-metrics-long.csv

# 4. 逐条打卡明细 CSV
curl -H "Authorization: Bearer <YOUR_KEEL_AUTH_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?from=2027-01-01&to=2027-01-31&type=events&format=csv&download=1" \
  -o wuhan-events.csv

# 5. 查看全部指标定义与多台终端在线状态
curl -H "Authorization: Bearer <YOUR_KEEL_AUTH_TOKEN>" \
  "https://wuhan-almanac.pages.dev/api/keel?type=meta"
```

---

## 08 · Kindle 5.19.2 调校与日常运维命令

- **Kindle PW5 (`5.19.2`) 常亮**：在 USB 根目录创建无后缀空文件 `TESTD_PREVENT_SCREENSAVER`，安全弹出并重启 Kindle 即可关闭自动锁屏（删除该文件并重启可恢复）；5.19 原生菜单另可在「设置 → 设备选项 → 休眠定时器」设为最长 1 小时，页面同时内置 Chromium Screen Wake Lock。
- **口令绑定与配置入口（三种方式）**：
  1. **看板内置设置页**：点右上角 `设置`（或点右下角同步状态栏），进入全屏文档流设置面板，明文填入同步口令保存。
  2. **极简独立配置页 `/setup`（推荐 Kindle 首次配置）**：访问 **`https://wuhan-almanac.pages.dev/setup`**，17px 大字单列无弹窗、与主页共享 `localStorage`，保存时实时校验 `/api/keel` 连通性并自动触发本机旧记录迁移，支持直接导出 CSV / JSON 或一键返回历书主页。
  3. **一次性链接导入**：访问一次 `https://wuhan-almanac.pages.dev/#token=<YOUR_KEEL_AUTH_TOKEN>`，页面自动保存口令并清除地址栏中的 `#token=`。
- **核心目录清单（`wuhan-almanac`）**：
  - `public/index.html`：主看板单文件前端（根目录同步副本 `江汉历书_WUHAN_ALMANAC_Kindle_Paperwhite.html`）。
  - `public/rosa.html`：给 Rosa 定制的博物手帐看板（路由 `/rosa`，彩绘/墨水双模式，独立 `board=rosa` 轻打卡同步，根目录同步副本 `罗莎博物手帐_ROSA_FIELD_NOTES_Kindle.html`）。
  - `public/setup.html`：极简独立配置页（路由 `/setup`），支持口令绑定、D1 实时连通测试、显示偏好与 CSV/JSON 导出。
  - `public/_headers`：UTF-8、缓存策略与 `/api/keel` `no-store` 响应头（注：静态 `.html` 依赖 Cloudflare Pages 原生 Pretty URLs，切勿在 `_redirects` 中写 `/setup /setup.html 200`，否则会触发 `308` 自重定向循环）。
  - `functions/api/data.js`：武汉天气、AQI 与汇率三路边缘聚合接口。
  - `functions/api/keel.js`：SHA-256 恒定时间鉴权、v2 通用指标管理、幂等入库、单指标折叠与多格式 CSV/JSON 导出。
  - `migrations/0001_init.sql`、`migrations/0002_generic_metrics.sql`、`migrations/0003_rosa_metrics.sql`、`migrations/0004_board_configs.sql`：D1 核心表、通用多指标/多终端演进建表、`board=rosa` 指标注册与 `board_configs` 云端配置表脚本。
  - `wrangler.toml`、`MANUAL.md`：Cloudflare Pages 构建目录（`public`）、D1 绑定配置与随仓操作手册。
- **日常运维命令**：
  ```bash
  # 重新部署 Pages（自动同步 D1 绑定）
  npx wrangler pages deploy --branch main --cwd /Users/wilson/agy/wuhan-almanac

  # 轮换同步口令
  npx wrangler pages secret put KEEL_AUTH_TOKEN --project-name wuhan-almanac

  # 全量冷备份 D1 数据库
  npx wrangler d1 export wuhan-almanac-db --remote --output=wuhan-almanac-backup.sql
  ```

---

## 09 · 多终端家族看板与《罗莎的博物手帐》(`/rosa`)

- **上线地址**：`https://wuhan-almanac.pages.dev/rosa`（保留原 `/` 主页不变；可在 `/`「设置」顶部或 `/setup` 一键切换，免敲 Kindle 地址栏）。
- **视觉与墨水屏适配**：
  - 博物手帐风（暖棉纸 + 铁胆墨线 + Rosa 琥珀 / 橘宝姜橘 / 苔绿 / 江天青），所有状态均配双线框、排线与 `✓` 印章，支持一键切 **`墨水`**（`?mono=1`）纯黑白模式；
  - 四个直觉板块（去掉成人抽象概念）：① 今日天空与真实月相拱窗 + 未来 4 日小画片；② 橘宝观察角（早/午/雨/夜四态钢笔淡彩猫）+ 武汉出门穿衣建议 + 早中晚三段气温；③ 今日小采集（心情印章 + 玻璃花器小水壶 `0→4` 逐杯长叶 / 陪橘宝 / 尤克里里 / 读一页书银杏标本）；④ 期待的日子（周末 + 最近两项日程自动倒数与顺延）× 36 则每日自然小好奇翻牌卡 + 家里小便签；
  - **`疏朗` 模式实机适配**：2×2 卡片切为左图右文横排布局，已在 `618×685` Kindle 实机视口比例下验证零溢出。
- **免重输口令与数据隔离**：复用同源 `wuhan_almanac_sync_token_v1` 与武汉天气缓存，但 `localStorage`（`rosa_almanac_*`）、设备 ID（`rdev_*`）与 D1 指标（`rosa_mood` / `rosa_water` / `rosa_jubao` / `rosa_ukulele` / `rosa_read`）全部隔离在 `board=rosa` 下。
- **零代码管理日程与便签**：
  1. **已上线可用（推荐）**：在 Mac 或手机打开 `/rosa` → 点右上角 `设置` → 在「期待日程清单」按每行 `YYYY-MM-DD 名称`（如 `2027-01-23 寒假开始`，过期自动翻篇）或 `MM-DD 名称`（如 `02-08 Rosa 生日 ★`，每年自动循环）增删，并可填写「家里小便签」；保存后写入 D1 `board_configs`，桌面 Kindle 5 分钟内（或点刷新）自动同步。
  2. **可选快捷推送**：通过 `POST /api/keel` 提交 `boardConfig`，可接入 iPhone 快捷指令或 Mac 终端 1 秒推便签。
  3. **可选进阶联动（Phase 4）**：接入 Apple Calendar / Google Calendar 私有只读 `.ics` 订阅，手机日历新增事件自动同步倒计时。

---

## 10 · 后续演进路线图与 `/work` 工作及多 AI 额度看板蓝图

### 一、多平台 AI 额度显示方案（Gemini · GPT · Kimi · Muse/Manus · Grok · Claude）
- **明确技术边界（拒绝脆弱 Cookie 爬虫）**：
  - **开发者 API 账户（可自动拉取）**：Kimi Moonshot（`GET /v1/users/me/balance`）、OpenAI Org（`GET /v1/organization/costs`，需 Admin Key）、xAI Team（`GET /v1/billing/teams/{team_id}/billing-info`）均可通过新增的受鉴权边缘接口 `/api/work` + Cloudflare Pages 加密 Secrets 每 30 分钟自动同步余额或本月花费；Gemini API 账单归属 GCP Billing，默认不强接重型 OAuth。
  - **个人网页会员订阅（无公开 API）**：ChatGPT Plus/Pro、Google AI Pro/Ultra（含 AGY Credits）、Kimi 会员/Kimi Code、SuperGrok、Muse/Manus 积分包均受登录态与反爬机制保护，不在云端硬抓 Cookie。
- **三层混合驱动架构（复用现有 Cloudflare Pages + D1 `board=work`）**：
  1. **Layer 1 · 云端 API 自动探针**：`GET /api/work` 定时拉取已配置的 API 余额与月花费；
  2. **Layer 2 · 规则自推算引擎（零人工维护）**：固定账单日自动回满并滚动周期、60 天续费扣款时间轴（标出「已退订但未到期」沉没期）、滚动窗口（3h/5h）一键「触发冷却」自动倒计时回血；
  3. **Layer 3 · 3 秒极速同步 + 双针燃尽刻度尺**：对比「本账期已过天数 %」与「剩余积分 %」一眼识别燃尽过快或闲置浪费；支持在网页设置页、Mac 终端快捷命令（如 `aiq muse 1200` / `aiq gpt cool 3h`）或 iOS 快捷指令 0.2 秒写入 D1 `board_configs`，桌面 Kindle 自动刷新。

### 二、`/work` 开工前待拍板 4 项决策
1. **平台清单与账户形态**：确认 Gemini、GPT、Kimi、Muse（确认是否指 Manus 及是否纳入 Claude）、Grok 中哪些走网页会员、哪些接 API Key 自动拉取。
2. **网页会员追踪颗粒度**：轻量档（状态/一键冷却/续费日历）还是进阶档（含双针燃尽尺 + Mac `aiq` 命令行小工具）。
3. **配套工作模块**：除 AI 算力舱外，选定 2～3 个核心模块（跨时区协同航尺、今日三桩要事、深度工作打卡、项目节点倒计时、工作挡位牌）。
4. **视觉气质**：延续《江汉历书》古典铜版画精密仪器风，还是更硬朗现代的工程师配电盘/工业网格风（同样支持彩绘 + 黑白墨水双模式）。

### 三、分阶段路线图
- **Phase 1–2（已完成上线）**：`/`《江汉历书》、`/setup` 独立配置页、`/rosa`《罗莎博物手帐》、D1 五表通用事件与配置引擎（`0001`–`0004`）、Kindle 5.19.2 常亮与实机适配。
- **Phase 3（下一阶段）**：`/work` 工作与多 AI 算力额度看板 + `/api/work` API 余额探针 + Mac `aiq` 命令行工具。
- **Phase 4**：可选 Apple / Google 日历 `.ics` 只读订阅桥接。
- **Phase 5**：多台物理 Kindle（黑白 Paperwhite + 彩墨 Colorsoft）分屏常驻与月度/年度数据归档报告。
