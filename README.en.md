# acp-bridges

[简体中文](README.md) · English

ACP adapters for shared agent servers. Access the same sessions across your terminal, editor, and remote clients.

Start a task in the terminal, follow its progress in your editor, and answer a pending question from another client. Reopen the session to see the conversation so far and any requests that still need your attention.

## Adapters

| Agent | npm package | ACP command | Shared server |
| --- | --- | --- | --- |
| [Codex](packages/codex/README.md) | `@tctony/codex-acp` | `codex-acp` | Codex app-server |
| [Antigravity](packages/agy/README.md) | `@tctony/agy-acp` | `agy-acp` | Antigravity Shared Server |
| [Cursor / Grok Build](packages/cursor/README.md) | `@tctony/cursor-acp` | `cursor-acp` | Grok agent-host |

Each adapter is a separate npm package with its own version. See each package’s README for setup, requirements, and adapter-specific behavior, or [compare adapter features (in Chinese)](FEATURES.md) before choosing one.

All three adapters support ACP v1 and v2. Send `/usage` or `/status` in a session to check settings, usage, and quota. To check quota from a terminal without opening a session, run the adapter’s `usage` or `status` subcommand (for example, `codex-acp usage`, `agy-acp usage`, or `cursor-acp usage`).

## How it works

Each [Agent Client Protocol (ACP)](https://agentclientprotocol.com/) client starts its own adapter process and communicates with it over standard input and output. The adapter connects directly to the agent’s official server, which owns the session and runs the task.

```mermaid
flowchart TD
    Editor[Editor] -->|ACP over stdio| Adapter[Adapter process]
    Adapter --> Server[Official shared server]
    Terminal[Terminal CLI] --> Server
    Remote[Remote client] --> Server
    Server --> Session[Shared session]
```

Codex uses WebSocket over a Unix socket. Antigravity and Cursor use Connect RPC. All three adapters connect directly to the agent’s server.

## Shared sessions

- **Start and resume sessions quickly.** Once the shared server is running, the adapter reuses it so you don’t have to wait for it to start each time.
- **Follow the conversation.** Prompts from other clients appear alongside responses and tool activity. Your own messages appear only once.
- **Disconnect and resume.** Disconnecting stdio leaves the task running.
- **Answer once.** Answering a question or resolving a permission request on one client dismisses that request on the others. Unrelated requests stay open.
