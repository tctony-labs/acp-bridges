# acp-bridges

简体中文 · [English](README.en.md)

acp-bridges 为 Codex、Antigravity 和 Cursor 的共享服务提供 ACP 适配器，让你在终端、编辑器和远程客户端之间共用同一个会话。

你可以在终端发起任务，在编辑器里跟踪进度，再从另一台设备回答问题。重新打开会话时，你可以查看之前的对话和仍待处理的请求。

## 适配器

| 智能体 | npm 包 | ACP 启动命令 | 共享服务 |
| --- | --- | --- | --- |
| Codex | `@tctony/codex-acp` | `codex-acp` | Codex app-server |
| Antigravity | `@tctony/agy-acp` | `agy-acp` | Antigravity Shared Server |
| [Cursor / Grok Build](packages/cursor/README.md) | `@tctony/cursor-acp` | `cursor-acp` | Grok agent-host |

各适配器分别发布 npm 包，独立维护版本。可先[对比适配器功能](FEATURES.md)，再按需安装。

两个适配器都支持 ACP v1 和 v2。会话内用 `/usage` 或 `/status` 查看当前配置、用量和额度。只查额度时，在终端运行 `agy-acp usage` 或 `codex-acp usage`，也可以将 `usage` 换成 `status`。

## 工作原理

每个 [Agent Client Protocol（ACP）](https://agentclientprotocol.com/) 客户端都会启动一个独立的适配器进程，通过标准输入输出与它通信。适配器直接连接智能体的官方共享服务，由该服务管理会话并执行任务。

```mermaid
flowchart TD
    Editor[编辑器] -->|ACP 标准输入输出| Adapter[适配器进程]
    Adapter --> Server[官方共享服务]
    Terminal[终端 CLI] --> Server
    Remote[远程客户端] --> Server
    Server --> Session[共享会话]
```

Codex 适配器通过 Unix 套接字建立 WebSocket 连接，Antigravity 和 Cursor 适配器使用 Connect RPC。三个适配器都直接连接已有的智能体服务。

### Cursor 终端与编辑器

将编辑器的 ACP 启动命令设为 `cursor-acp`。要在终端跟随同一个会话，先运行 `cursor-acp daemon start`，再用 `cursor-agent --leader --leader-socket "${GROK_HOME:-$HOME/.grok}/agent-host/cursor-acp.sock"` 选择同一个会话。首次启动需要加载登录和模型目录，后续窗口复用同一服务。详见 [Cursor 安装、命令和兼容性](packages/cursor/README.md)。

需要手机远控时，在官方终端用 `/remote` 完成配对，关闭该窗口后运行 `cursor-acp remote start`。已配对且未暂停时，启动共享服务或连接 ACP 会自动尝试恢复[后台远控](packages/cursor/README.md#后台远程控制)。此功能需要 Python 3。

共享服务收到首条文字后自动生成会话标题。运行 `cursor-acp usage` 或 `cursor-acp status` 可直接查看额度。

## 共享会话

- **同步对话。** 其他客户端发来的消息、智能体的回复和工具执行进度都会显示在同一会话中。你在当前客户端发送的消息只显示一次。
- **断开后继续执行。** 断开标准输入输出连接后，任务仍会继续运行。Antigravity 客户端若显式发送 ACP v2 的 `session/close`，会取消该会话的前台任务。
- **跨端处理请求。** 在任一客户端回答问题或处理权限请求后，其他客户端会同步收起对应的请求，其余请求仍可继续处理。
