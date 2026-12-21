# acp-bridges

[简体中文](README.md) · English

ACP adapters for shared agent servers. Access the same sessions across your terminal, editor, and remote clients.

Start a task in the terminal, follow its progress in your editor, and answer a pending question from another client. Reopen the session to see the conversation so far and any requests that still need your attention.

## Adapters

| Agent | npm package | ACP command | Shared server |
| --- | --- | --- | --- |
| Codex | `@tctony/codex-acp` | `codex-acp` | Codex app-server |
| Antigravity | `@tctony/agy-acp` | `agy-acp` | Antigravity Shared Server |
| Cursor | `@tctony/cursor-acp` | [`cursor-acp`](packages/cursor/README.md) | Cursor Agent Host |

Each adapter is a separate npm package with its own version. Install only the one you need.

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

Codex uses WebSocket over a Unix socket. Antigravity and Cursor use Connect RPC. No additional bridge daemon is needed.

On macOS, `cursor-acp` connects to the existing Agent Host or starts one if needed. When sign-in is required, the Cursor CLI opens your browser and the adapter waits for authorization. See the [Cursor setup guide](packages/cursor/README.md).

## Shared sessions

- **Follow the conversation.** Prompts from other clients appear alongside responses and tool activity. Your own messages appear only once.
- **Disconnect and resume.** Closing your editor detaches it. Cursor may stop tasks when its last client disconnects. Cancel the task explicitly to stop it.
- **Answer once.** Answering a question or resolving a permission request on one client dismisses that request on the others. Unrelated requests stay open.
