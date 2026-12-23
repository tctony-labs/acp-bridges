# acp-bridges

[简体中文](README.md) · English

ACP adapters for shared agent servers. Access the same sessions across your terminal, editor, and remote clients.

Start a task in the terminal, follow its progress in your editor, and answer a pending question from another client. Reopen the session to see the conversation so far and any requests that still need your attention.

## Adapters

| Agent | npm package | ACP command | Shared server |
| --- | --- | --- | --- |
| Codex | `@tctony/codex-acp` | `codex-acp` | Codex app-server |
| Antigravity | `@tctony/agy-acp` | `agy-acp` | Antigravity Shared Server |
| [Cursor / Grok Build](packages/cursor/README.md) | `@tctony/cursor-acp` | `cursor-acp` | Grok agent-host |

Each adapter is a separate npm package with its own version. [Compare adapter features (in Chinese)](FEATURES.md) before choosing one.

Both adapters support ACP v1 and v2. Send `/usage` or `/status` to check session settings, usage and quota. To check quota from a terminal, run `agy-acp usage` or `codex-acp usage`. Both accept `status` as an alias.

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

### Cursor in the terminal and editor

Set the editor’s ACP command to `cursor-acp`. To follow the same session in a terminal, run `cursor-acp daemon start`, then select that session with `cursor-agent --leader --leader-socket "${GROK_HOME:-$HOME/.grok}/agent-host/cursor-acp.sock"`. The first session loads the existing login and model catalog. Subsequent windows reuse the service. See the [Cursor setup and command reference (Chinese)](packages/cursor/README.md).

For phone access, pair your device with `/remote` in the official TUI, close that window, then run `cursor-acp remote start`. Starting the daemon or connecting via ACP attempts to restore [background Remote Control](packages/cursor/README.md#后台远程控制) for paired devices unless paused. This feature requires Python 3.

The shared service generates a title from the first text prompt. Run `cursor-acp usage` or `cursor-acp status` to check your allowance without opening a session.

## Shared sessions

- **Follow the conversation.** Prompts from other clients appear alongside responses and tool activity. Your own messages appear only once.
- **Disconnect and resume.** Disconnecting stdio leaves the task running. An explicit ACP v2 `session/close` in Antigravity cancels the session’s foreground work.
- **Answer once.** Answering a question or resolving a permission request on one client dismisses that request on the others. Unrelated requests stay open.
