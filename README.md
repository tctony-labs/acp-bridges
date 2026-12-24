# acp-bridges

简体中文 · [English](README.en.md)

acp-bridges 为 Codex、Antigravity 和 Cursor 的共享服务提供 ACP 适配器，让你在终端、编辑器和远程客户端之间共用同一个会话。

你可以在终端发起任务，在编辑器里跟踪进度，再从另一台设备回答问题。重新打开会话时，你可以查看之前的对话和仍待处理的请求。

## 适配器

| 智能体 | npm 包 | ACP 启动命令 | 共享服务 |
| --- | --- | --- | --- |
| [Codex](packages/codex/README.md) | `@tctony/codex-acp` | `codex-acp` | Codex app-server |
| [Antigravity](packages/agy/README.md) | `@tctony/agy-acp` | `agy-acp` | Antigravity Shared Server |
| [Cursor / Grok Build](packages/cursor/README.md) | `@tctony/cursor-acp` | `cursor-acp` | Grok agent-host |

各适配器分别发布 npm 包，独立维护版本。安装方式、环境要求与各自特有能力见对应包文档，也可先[对比适配器功能](FEATURES.md)再按需选择。

三个适配器都支持 ACP v1 和 v2。会话内用 `/usage` 或 `/status` 查看当前配置、用量和额度；不打开会话直接查额度时，在终端运行对应命令的 `usage` 或 `status` 子命令（如 `codex-acp usage`、`agy-acp usage`、`cursor-acp usage`）。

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

## 共享会话

- **快速新建和恢复会话。** 适配器会复用已运行的共享服务，无需每次都等待服务启动。
- **同步对话。** 其他客户端发来的消息、智能体的回复和工具执行进度都会显示在同一会话中。你在当前客户端发送的消息只显示一次。
- **断开后继续执行。** 断开标准输入输出连接后，任务仍会继续运行。
- **跨端处理请求。** 在任一客户端回答问题或处理权限请求后，其他客户端会同步收起对应的请求，其余请求仍可继续处理。
