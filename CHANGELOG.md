# Changelog

本项目遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 与 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

## [Unreleased]

### 变更
- **NewAPI 消耗明细 → NewAPI 数据看板**：原来的「消耗明细（成本）」页是个从未跑通的半成品（凭证始终为空，`cost-detail-history.jsonl` 一直 0 字节），本次整体重做为真正可用的看板。
  - 数据源改为 NewAPI 自身的聚合接口：`GET /api/data/`（服务端已按「模型 × 小时」聚合，含 `token_used` / `count` / `cache_read_tokens`）与 `GET /api/log/`（逐条使用日志），不再遍历日志做客户端成本估算，也不再使用 Ollama Usage Level 权重。
  - 新增 `lib/newapi-view.js`（纯函数）：时间范围窗口、时间桶补齐、按模型汇总；配套 `test/newapi.test.js` 单测并纳入 `npm test`。
  - 详情窗口支持今日 / 7 天 / 30 天切换、总览卡（总 token / 请求数 / 缓存读 / RPM / TPM）、Canvas 双轴趋势图（柱=token、线=请求数，悬停查看数值）、可排序模型表，以及分页的使用日志面板。
  - 登录会话按响应里的 `access_expires_at` 缓存（v1.0 的 `access_token` 仅 15 分钟有效），401 时自动重登一次并共享并发登录，避免触发 NewAPI 的 429 登录限流；登录失败时对「已开启二次验证」和「旧版 v0.9」给出明确提示而非静默失败。
  - 新增 `scripts/probe-newapi.js`，用已保存的凭证验证登录 → 用户 → 看板 → 日志 → 统计整条链路。

### 修复
- **内网明文 http 不再每次保存都弹确认框**：NewAPI 地址指向 RFC1918（`10/8`、`172.16/12`、`192.168/16`）、回环 `127/8`、链路本地 `169.254/16`（及 `localhost`、IPv6 `::1` / `fc00::/7` / `fe80::/10`）时，明文 http 直接放行，不再要求 `allowInsecure` 确认、也不再弹「仍要使用明文 http」对话框；公网 http（如 `http://8.8.8.8:3000`）仍然默认拒绝并需要显式确认，https 行为不变。判定统一收在 `lib/newapi.js` 的 `isPrivateHost` / `needsInsecureConfirmation`，`main.js` 的保存与启动路径共用同一判据。

### 移除
- 消耗明细的历史落盘（`cost-detail-history.jsonl`）、详情页「历史文件」按钮及对应的 `detail:openHistory` IPC。

## [1.2.1] - 2026-12-17

### 修复
- **额度历史图表窗口结束归零**：每个 5h 会话 / 每周窗口结束时曲线落到 0（在窗口真实结束时刻 `reset_at` 归零，而非等到下一次采样或落到新窗口的非零值）；关机/休眠跨过多个窗口时逐个边界补 0。新采样记录写入 `session_reset_at` / `weekly_reset_at`，旧记录按实测 5h 网格 / 周一 00:00 UTC 回退。摘要卡片窗口起点同步改为真实窗口起点。

## [1.2.0] - 2026-12-16

### 新增
- **额度历史图表窗口**：托盘菜单「额度历史」打开本地趋势图，直接读取 `quota-history*.jsonl`（含归档），绘制 5h 会话与每周额度曲线；支持 24h / 7d / 30d / 全部切换、重置点标记、当前窗口已用/峰值卡片、悬停查看采样值；原「打开历史数据」保留为「打开历史原始文件」。
  - 曲线使用单调三次插值（PCHIP）平滑；按额度窗口分段绘制，窗口内只增不减，窗口末点水平延伸到下一窗口起点后垂直落到新值（通常 0%），避免在重置点前画成斜向下降。
  - 图表改为上下双分区（5h 会话 / 每周各自 0–100% 坐标），增加面积填充、5h 窗口交替底色、重置虚线、末端数值标签与悬停双点提示；统计卡片改为当前 5h/每周已用（含窗口起点）、所选区间峰值与窗口数。
- **额度告警通知**：周额度达到 70% / 90% 时发送系统通知；按周窗口 `reset_at` 去重，每个窗口每个阈值只提醒一次（首次启动已高于阈值时只提醒最高档）。
- **刷新设置**：设置页可调整自动刷新间隔（≥10s）与弹窗过期自动刷新阈值（≥5s），保存后立即生效。
- **历史数据维护**：`quota-history.jsonl` 超过 20MB 自动归档为 `quota-history-<时间>.jsonl`；`scripts/analyze-history.js` 自动合并读取归档文件，并按实际重置切分 5h/周窗口（不再使用固定 epoch 网格）。

### 修复
- 历史重置判定：额度恢复时用量会直接归零，`1%→0%` 等小幅归零原先会被最小降幅阈值漏掉；现改为归零必定识别为窗口重置，并同步用于当前窗口峰值统计、图表重置点标记和 `analyze-history.js`。
- 刷新 IPC 竞态：并发 / 启动期刷新共享同一次结果并返回 `{ok, quota, error}`，弹窗不再误报"未设置 API Key"，失败原因可正确透传。
- 设置页保存 API Key 后反馈真实校验 / 刷新结果；清除 Key 后同步重置托盘图标、弹窗与采样快照状态，并提示仍存在的 Maka / 环境变量 Key。
- 修复英文界面每周行仍显示"后重置"（`resetWeekSuffix` 缺少 i18n）；切换语言后托盘菜单与弹窗即时更新。
- 消耗明细（实验）：打开时重复请求、刷新无并发守卫、`currentQuota` 为空时历史落盘抛错、空模型列表仍显示"已更新"等问题修复。

### 变更
- 项目定位收敛为**额度记录器优先**：NewAPI 消耗明细（成本）降级为可选实验功能，仅在配置 NewAPI 凭证后于托盘菜单显示入口；Usage Level / 成本估算不再作为核心能力。
- 从计划中移除「每周 Top 模型展示」（无可靠数据源时不做虚假成本归因）。
- 文档更新：README 明确核心范围与实验功能边界，SECURITY 补充凭证降级与可选 NewAPI 网络访问说明，配额规律文档以 `resets_at` 为准。

## [1.1.1] - 2026-10-07

### 修复
- **刷新间歇性 `fetch failed`**：主进程改用 Electron `net.fetch`（Chromium 网络栈）。本机杀软（Kaspersky）对 `api.ollama.com` 做 TLS 拦截时，Node 原生 fetch（undici）会抛 `SELF_SIGNED_CERT_IN_CHAIN`，表现为随机刷新失败、`requests24h` 时有时无；`net.fetch` 走系统信任链，同机实测 10/10 成功、部署后连续运行零失败。
- 请求增加 15s 超时，避免单端点挂起拖死整轮刷新。
- `/api/usage` 请求量改为 best-effort：超时/限流只记 `null`，不再影响主数据（此前它失败会连带整轮刷新报错）。

### 新增
- `npm run shot`：popup UI 离屏冒烟工具（`scripts/popup-shot.js`），三种模式（session-weekly / credit / error）渲染截图并 dump 可见文本，便于改样式后快速自检。

## [1.1.0] - 2026-10-07

### 修复
- **适配 Ollama Cloud 2026-10-07 API 改版**：旧 `/api/usage` 的 `limits.session/weekly` + `activity.cost` 已移除（同路径改为按天请求量序列），配额改从新端点 **`/api/balance`** 读取（legacy 计划 `included.session/weekly.remaining_percent` + 权威 `resets_at`；credit 计划 `balance_usd/allowance_usd/period.until`）。
- 重置时间优先采用 API 返回的 `resets_at`（权威值），本地整点/周一锚点推算降级为无 `resets_at` 时的兜底。
- 无法识别的响应结构现在**显式报错**（不再静默归一化成 0/null——此前该行为让改版故障表现为"面板全 0 且日志无错误"）。
- 多 key 候选降级：本机加密存储 / Maka vault / 环境变量按优先级去重，某个来源 401 时自动尝试下一个。
- credit 计划（USD 余额制）适配：popup 改显「本期已用% + 余额 $x / $y」，无 5h/周倒计时。
- popup 页脚新增 24h 请求量（来自 `/api/usage?range=24h`，拉取失败不影响主流程）。

### 新增
- `/api/balance` 与 `/api/usage` 新契约的单元测试（legacy / credit / 边界 / 未知结构）。
- `quota-history.jsonl` 记录新增 `source` / `mode` / `requests24h` 字段（向后兼容，旧字段不变）。

### 变更
- `appId` 修正为 `com.anaconda110.ollama-tray`。

## [1.0.0] - 2026-08-21

### 新增
- 系统托盘常驻，悬停/点击弹出用量卡片。
- 实时配额面板：5 小时 + 每周双进度条。
- **固定锚点倒计时**：5h 整点网格滚动 + 周额度每周一 08:00 北京（详见 docs/quota-reset-rules.md）。
- 托盘状态角标：按每周配额自动变色（绿/橙/红/灰）。
- 弹出时智能刷新 + 配额历史日志（quota-history.jsonl）。
- API Key 模式 + 自动读取 Maka 凭据库。
- **单实例锁**：避免重复打开多个托盘图标。
- **失败指数退避**：断网/限流时 30s→10m，防狂刷；手动刷新可强制。
- **运行日志**：写入 userData/app.log。
- **彩色线稿羊驼图标**（官网）+ 正方形底座，UI/托盘不变形。
- **NewAPI 数据源 + 成本明细页**：按模型 token × Ollama Usage Level 权重估算额度成本（可选，需自建 NewAPI 网关）。

### 变更
- 数据源从 Cookie 抓取改为 Bearer API（api.ollama.com/api/usage）。
- 卡片标题/副标题去掉套餐与 "API ·" 字样。
- 移除托盘 tooltip，悬停只弹面板。

### 安全
- API Key 仅本机 safeStorage 加密存储，不落盘明文、不上传。

[Unreleased]: https://github.com/anaconda110/ollama-tray/compare/v1.2.1...HEAD
[1.2.1]: https://github.com/anaconda110/ollama-tray/releases/tag/v1.2.1
[1.2.0]: https://github.com/anaconda110/ollama-tray/releases/tag/v1.2.0
[1.1.1]: https://github.com/anaconda110/ollama-tray/releases/tag/v1.1.1
[1.1.0]: https://github.com/anaconda110/ollama-tray/releases/tag/v1.1.0
[1.0.0]: https://github.com/anaconda110/ollama-tray/releases/tag/v1.0.0
