# 新增或扩展 ACP 适配器

先按 [适配器功能清单](FEATURES.md) 逐项对照已有实现，优先对齐 P0，按需实现 P1，P2 不要求各适配器补齐。新增适配器时补一列，新增能力时补一行并标明优先级。遇到差异，先检查共享服务是否有其他可用接口，区分适配器未实现、上游限制和待确认项。

所有适配器都应提供等效的 `/usage` 和 `/status`，在会话内查询状态和用量，不启动模型回合。独立 CLI 的 `usage` 和 `status` 也应等效，无需创建会话。

通过 ACP 入口测试能力声明、实际请求和失败行为。更新清单和受影响的包文档，说明仍有的差异。

## Cursor 联调

`pnpm test:cursor` 构建适配器，使用模拟 agent-host 测试 ACP 和独立安装。真实服务联调使用 `node --test scripts/cursor-smoke.cjs`，会新建并归档两个测试会话。区分冷启动和复用已有进程的耗时，同时核对 leader 和 agent-host 的 PID。终端联调按照 [Cursor 包文档](packages/cursor/README.md) 指定同一个 leader socket。

验证自动标题时使用隔离的 `GROK_HOME` 启动新 leader，检查首条文字、另一端提前改名和列表恢复。真实标题测试需要发送模型消息，默认 smoke 测试不发送。

远控测试用隔离的 `GROK_HOME` 和模拟 TUI 验证隧道锁、暂停、恢复及外部窗口占用。真实 `remote status` 只能确认本机持锁状态。手机收发需要另行验证。不要输出配对文件、配对码或终端内容。

联调时只记录方法、耗时、状态和必要的计数。不要打印登录文件、认证请求、原始日志或用户消息。模拟服务覆盖 MCP 重连和停机拒绝，不要为了测试刷新正在使用的 MCP 或终止其他会话。

# 发布 npm 包

Git 标签格式为 `<适配器名>-acp-v<version>`，其中 `<version>` 与目标包的 `package.json` 完全一致。不要在 Git 标签中额外添加 npm 渠道名。

| npm 包 | 版本文件 | 正式版 → `latest` | 预发布版 → `next` |
| --- | --- | --- | --- |
| `@tctony/agy-acp` | `packages/agy/package.json` | `agy-acp-v1.2.3` | `agy-acp-v1.2.3-rc.1` |
| `@tctony/codex-acp` | `packages/codex/package.json` | `codex-acp-v1.2.3` | `codex-acp-v1.2.3-rc.1` |
| `@tctony/cursor-acp` | `packages/cursor/package.json` | `cursor-acp-v1.2.3` | `cursor-acp-v1.2.3-rc.1` |

1. 在 `main` 上更新目标包的 `version` 并提交。发布 patch 时将补丁号加一。
2. 执行 `git push origin main`。推送失败时停止发布，不创建或推送标签。
3. 主干推送成功后，执行 `git tag <tag> main` 从 `main` 创建发布标签，再执行 `git push origin <tag>`。多个包同时发布时，只需推送一次 `main`，然后分别创建并推送各自的标签。

**发布标签推送成功后，默认结束操作。** 不等待 CI 完成，不轮询 npm，也不下载或安装发布包做验证。仅在用户明确要求安装最新版时，才下载安装并验证。

[GitHub Actions](.github/workflows/publish.yml) 收到标签后自动测试并发布。无预发布后缀的版本发布到 `latest`，带 `-rc.1`、`-beta.1` 等预发布后缀的版本发布到 `next`。
