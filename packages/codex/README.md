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

## Images and embedded resources

Use ACP `image` or `resource.blob` with an image MIME type and Base64 data for PNG, JPEG, WebP or GIF. Both `session/prompt` and `_session/steering` preserve the order of images, text and `resource.text` blocks. Invalid Base64 or an unsupported attachment type rejects the entire message.

When you send or steer a message, a `resource_link` with a local `file:` URI and an image extension or image MIME type sends the image bytes to Codex. The adapter checks the file header and any declared image MIME type. Missing, unreadable or mismatched images reject the entire message. Other links remain URI text. Paths in plain text and references in history never trigger a local file read.

Live updates and history replay show inline images and request saved image references from Codex using `thread/images/read`. Local image paths and HTTP(S) URLs remain links. An unavailable image leaves a placeholder so the rest of the message can still be displayed.

## Session titles

For a new unnamed session, the adapter uses the first text prompt to generate a title in the background. This adds one model request in a temporary, read-only session with tools disabled. With a ChatGPT login and the OpenAI provider, the adapter prefers `gpt-6-luna` at low reasoning effort when available. Otherwise it uses the session model.

Codex saves the title on the original session so other clients can see it. Use `/rename` to choose your own title. Sessions without a name display the first nonempty line of the preview. Loading a saved session does not trigger title generation.
