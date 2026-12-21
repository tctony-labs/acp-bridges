# acp-bridges

简体中文 · [English](README.en.md)

acp-bridges 为 Codex、Antigravity 和 Cursor 的共享服务提供 ACP 适配器，让你在终端、编辑器和远程客户端之间共用同一个会话。

你可以在终端发起任务，在编辑器里跟踪进度，再从另一台设备回答问题。重新打开会话时，你可以查看之前的对话和仍待处理的请求。

## 适配器

| 智能体 | npm 包 | ACP 启动命令 | 共享服务 |
| --- | --- | --- | --- |
| Codex | `@tctony/codex-acp` | `codex-acp` | Codex app-server |
| Antigravity | `@tctony/agy-acp` | `agy-acp` | Antigravity Shared Server |
| Cursor | `@tctony/cursor-acp` | [`cursor-acp`](packages/cursor/README.md) | Cursor Agent Host |

各适配器分别发布 npm 包，独立维护版本。按需安装即可。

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

Codex 适配器通过 Unix 套接字建立 WebSocket 连接，Antigravity 和 Cursor 使用 Connect RPC。各适配器都无需额外运行桥接守护进程。

在 macOS 上，`cursor-acp` 会复用已有的 Agent Host，服务未运行时自动启动。需要登录时，Cursor CLI 会打开浏览器，适配器等待你完成授权。详见 [Cursor 配置说明](packages/cursor/README.md)。

## 共享会话

- **同步对话。** 其他客户端发来的消息、智能体的回复和工具执行进度都会显示在同一会话中。你在当前客户端发送的消息只显示一次。
- **断开后继续执行。** 关闭编辑器后，任务可继续运行。Cursor 的最后一个客户端断开后，服务可能停止任务并退出。要停止任务，请主动取消。
- **跨端处理请求。** 在任一客户端回答问题或处理权限请求后，其他客户端会同步收起对应的请求，其余请求仍可继续处理。
