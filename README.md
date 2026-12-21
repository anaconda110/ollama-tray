# Ollama Tray

一个**开源、轻量、跨平台**的桌面托盘小工具，用于实时监控 [Ollama Cloud](https://ollama.com) 账号的模型用量配额。

![License](https://img.shields.io/github/license/anaconda110/ollama-tray)
![CI](https://github.com/anaconda110/ollama-tray/actions/workflows/ci.yml/badge.svg)
![Platform](https://img.shields.io/badge/platform-macOS%20%7C%20Windows%20%7C%20Linux-blue)
![Electron](https://img.shields.io/badge/electron-43.4-9feaf9)

**文档**：[README](#) · [Changelog](./CHANGELOG.md) · [配额重置规律](./docs/quota-reset-rules.md) · [贡献指南](./CONTRIBUTING.md) · [行为准则](./CODE_OF_CONDUCT.md) · [安全](./SECURITY.md) · [License](./LICENSE)

## ✨ 功能

核心定位：**记录和监控 Ollama Cloud 额度变化**。

- 🖥 **系统托盘常驻**：悬停/点击托盘图标弹出用量卡片
- 📊 **实时配额面板**：5h 会话 + 每周双进度条（credit 计划自动改显 USD 余额）
- ⏳ **精确倒计时**：优先采用 API 权威 `resets_at`，无则按固定锚点推算（5h 整点网格 / 周额度周一 08:00 北京）
- 🔔 **额度告警通知**：周额度达到 70% / 90% 时发系统通知（每个窗口只提醒一次）
- 📈 **额度历史图表**：本地趋势图窗口展示 5h 会话 / 每周额度曲线，支持 24h / 7d / 30d / 全部、重置点标记、峰值与悬停采样值
- 🎨 **托盘状态角标**：按每周配额自动变色（绿/橙/红/灰）
- 🔄 **自动刷新**：默认 60s 定时 + 弹出时智能刷新（默认超 30s 自动重拉），间隔可在设置页调整
- 🔑 **API Key 模式**：`api.ollama.com/api/balance`（主）+ `/api/usage`（请求量），本机加密存储，自动读 Maka vault
- 📈 **历史日志**：每次抓取记录 5h/周额度到 `quota-history.jsonl`（超过 20MB 自动归档轮转）
- 🧪 **可选实验功能**：NewAPI 数据看板——需自建 NewAPI 网关（v1.0+）并单独配置管理员凭证，不参与核心额度监控；配置后才在托盘菜单显示入口
- 🌍 **中英文**、🔓 **跨平台**、📦 **一键打包**

## 快速开始

```bash
npm install
npm start            # 启动
npm test             # 单测
node scripts/analyze-history.js   # 分析历史配额（自动合并归档文件）
npm run shot         # popup UI 冒烟截图（可选）
npx electron scripts/probe-newapi.js   # 用已保存的 NewAPI 凭证验证整条链路
npx electron scripts/detail-shot.js    # 用真实数据渲染看板窗口并截图（输出到 dist/）
npm run build:win    # 打包 Windows（默认不发布）
```

## 范围说明

- **核心**：配额抓取、托盘状态、倒计时、告警通知、历史记录/归档/分析、刷新设置。
- **可选实验**：NewAPI 数据看板。用管理员账号登录自建 NewAPI（v1.0+），在独立窗口查看全局的按模型 token/请求量、按小时/按天的用量趋势，以及逐条使用日志。
  数据直接来自 NewAPI 的 `/api/data/`（服务端已按「模型 × 小时」聚合）和 `/api/log/`，本应用只做展示，**不采用 NewAPI 的 quota 计费口径**，也不做成本估算。
- 未配置 NewAPI 时，托盘菜单不显示看板入口；相关凭证仍在设置页「NewAPI 数据看板（可选 · 实验性）」中配置。

## 发布

产物名带空格（`Ollama Tray Setup 1.2.1.exe`），而 `latest.yml` 引用的是连字符名
（`Ollama-Tray-Setup-1.2.1.exe`）。应用当前未内置自动更新器，`latest.yml` 由 electron-builder 生成留作发布/更新工具使用。手动上传 Release 资产时，
**必须把文件名里的空格换成连字符**，否则 `latest.yml` 会指向一个不存在的文件。
注意 `gh release create/upload` 不会把空格替换成连字符（GitHub 会把空格变成 `.`），
需先把产物复制或重命名为连字符文件名再上传：

```bash
npm run build:win

# 复制为 latest.yml 引用的连字符文件名
cp "dist/Ollama Tray Setup 1.2.1.exe" "dist/Ollama-Tray-Setup-1.2.1.exe"
cp "dist/Ollama Tray 1.2.1.exe" "dist/Ollama-Tray-1.2.1.exe"
cp "dist/Ollama Tray Setup 1.2.1.exe.blockmap" "dist/Ollama-Tray-Setup-1.2.1.exe.blockmap"

gh release create v1.2.1 \
  "dist/Ollama-Tray-Setup-1.2.1.exe" \
  "dist/Ollama-Tray-1.2.1.exe" \
  "dist/Ollama-Tray-Setup-1.2.1.exe.blockmap" \
  "dist/latest.yml"
```

CI 只构建并上传 artifact，不发布（`--publish never`）；发布由维护者手动执行。

## 已知环境问题

- **杀软 TLS 拦截**（如 Kaspersky）：Node 原生 fetch 会对 `api.ollama.com` 间歇性抛 `SELF_SIGNED_CERT_IN_CHAIN`，本应用主进程已改用 Electron `net.fetch` 规避（无需额外配置）；用纯 Node 脚本直连该 API 时仍可能遇到。
- **`NODE_EXTRA_CA_CERTS` 指向已删除文件**时，每次启动打印 `Warning: Ignoring extra certs from ...`，无害但可通过清理该用户环境变量消除。

## 数据来源

| 端点 | 用途 | 关键字段 |
|------|------|---------|
| `GET api.ollama.com/api/balance` | **主数据源**：剩余额度 | legacy 计划：`included.session.remaining_percent` / `included.weekly.remaining_percent`（0–100 剩余）+ 权威 `resets_at`；credit 计划：`included.balance_usd` / `allowance_usd` / `period.until` |
| `GET api.ollama.com/api/usage?range=24h` | 附注：24 小时请求量（best-effort） | `totals.request_count`（credit 计划另有 `usage_usd`） |

> **2026-10-07 API 改版**：旧 `/api/usage` 的 `limits.session/weekly` + `activity.cost` 结构被移除（同一路径改为按天请求量序列），配额百分比与重置时间迁至 `/api/balance`。本项目已适配；旧结构解析分支保留作为自建代理 / 回滚兜底，无法识别的响应会显式报错而非静默显示 0。参考 [ollama/ollama#18829](https://github.com/ollama/ollama/pull/18829)。

刷新规律详见 [docs/quota-reset-rules.md](./docs/quota-reset-rules.md)（重置时间现以 API 返回的 `resets_at` 为准，本地锚点推算仅作无 `resets_at` 时的兜底）。

## 结构

```
ollama-tray/
├── main.js / preload.js
├── lib/
│   ├── quota.js       # 配额抓取与归一化（核心）
│   ├── history.js     # 历史快照读取、重置切分与降采样（核心）
│   ├── cost.js        # 成本分摊（已停用，保留备用）
│   ├── newapi.js      # NewAPI 数据源：登录/看板/日志/统计（实验）
│   └── newapi-view.js # 看板视图聚合：时间桶补齐、按模型汇总（实验，纯函数）
├── renderer/   # popup / settings / history / detail（实验） / about
├── scripts/    # gen-tray-icons.ps1 / analyze-history.js / popup-shot.js
├── test/       # 单测
├── docs/       # 配额重置规律
└── .github/    # CI + Issue/PR 模板
```

## 免责声明

本项目**不是 Ollama 官方出品**。通过你主动提供的 API Key 访问数据，全部本地完成，请妥善保管 Key。

## 许可证

[MIT](LICENSE)
