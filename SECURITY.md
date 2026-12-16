# Security Policy

## Supported Versions

| Version | Supported |
| ------- | --------- |
| 1.2.x   | :white_check_mark: |
| 1.1.x   | :white_check_mark: |

## 报告漏洞

本项目处理你的 **Ollama Cloud API Key** 与用量数据，安全至上。请**不要**在公开 Issue 提交安全问题，改用私密报告（GitHub Security Advisory 或邮件 `[SECURITY]`）。

## 已知注意事项

- API Key 默认保存在本机 Electron `safeStorage`（系统级加密）；当系统加密不可用时会降级为配置文件明文存储。若未手动设置，也会尝试读取本机 Maka credential vault 或环境变量 `OLLAMA_CLOUD_KEY`，这些来源的 Key 由对应工具管理。
- 核心网络请求仅指向 `api.ollama.com` / `ollama.com`。可选的 NewAPI 消耗明细实验功能会把请求发往你自行配置的 NewAPI 地址；其管理员凭证同样经 `safeStorage` 加密保存（不可用时降级明文），请仅配置可信地址。
- 勿分享你的 Key / `quota-history.jsonl` / `cost-detail-history.jsonl`。
