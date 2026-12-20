# @tctony/codex-acp

Use an ACP editor and the Codex CLI in the same conversation. Prompts from other clients appear alongside responses, and closing the editor leaves the task running.

## Connect an editor

Install Node.js 22.14 or later and sign in to the Codex CLI. Use the same `CODEX_HOME` for the editor and the CLI.

```sh
npm install -g @tctony/codex-acp
```

Configure your ACP client to launch `codex-acp` with no arguments. If another package already provides that command, use a separate installation prefix and point the editor to the full path of the new executable.

## How it works

```mermaid
flowchart TD
    Editor[Editor] -->|ACP over stdio| Adapter[codex-acp]
    Adapter -->|WebSocket over Unix socket| Server[Codex app-server]
    Terminal[Codex CLI] --> Server
    Remote[Remote client] --> Server
    Server --> Session[Shared session]
```

Each client starts its own adapter. If the control socket is missing or refuses connections, the adapter runs `codex app-server daemon start` and retries once.

## Shared sessions

Agent Shell receives live external turns through `session/push`. Clients using ACP v2 receive session updates directly. Reopen a conversation to replay history or recover pending questions. Use an explicit cancel action to interrupt a turn.

The adapter uses the shared server’s configuration. Process-level overrides, custom gateway changes and per-client MCP server configurations are unsupported.
