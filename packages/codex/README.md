# @tctony/codex-acp

Use an ACP editor and the Codex CLI in the same conversation. Prompts from other clients appear alongside responses, and closing the editor leaves the task running.

## Connect an editor

Install Node.js 22.14 or later and sign in to the Codex CLI. Use the same `CODEX_HOME` for the editor and the CLI.

```sh
npm install -g @tctony/codex-acp
```

Configure your ACP client to launch `codex-acp` with no arguments. If another package already provides that command, use a separate installation prefix and point the editor to the full path of the new executable.

## Check account quota

Run `codex-acp usage` or `codex-acp status` in a terminal to check the default provider without opening a conversation. In an existing session, use `/status` or `/usage` to check that session’s provider. Both show the percentage remaining in each window and the local reset time with its time zone when available.

If the query fails, returns no usable limits or takes longer than five seconds, either terminal command writes a diagnostic to stderr, leaves stdout empty and exits with status 1.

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

Context compaction appears in tool activity from the time Codex announces it. Codex can delay that announcement until the summary is ready. History and completion-only events retain the short “Context compacted.” message.

MCP calls show the `server: tool` title, tool arguments and returned text or error. If the server name is missing, the title uses the tool name. Structured results remain available in `rawOutput` and appear as JSON when there is no text. During v1 `session/load`, a completed or failed tool with details gets a `tool_call` followed by a `tool_call_update` with the same ID. V2 replays one update.

If the shared server disconnects, the adapter reconnects, reopens saved conversations and fills in missing messages. It withdraws stale prompts and shows questions and approvals that are still pending. It never resends an interrupted task. If the server restarts before you send your first message, start a new session.

When you switch models, the adapter keeps your reasoning effort if the new model supports it. Otherwise it uses the new model’s default.

If you steer a message in Agent Shell while cancellation is in progress, the adapter waits for the turn to end before asking Agent Shell to send it as a new prompt. A second follow-up during that wait returns `Busy`. If cancellation fails, the adapter reports that the follow-up was not sent.

The adapter uses the shared server’s configuration. Process-level overrides, custom gateway changes and per-client MCP server configurations are unsupported.

## Background terminals

The app-server terminal list can include foreground commands. The adapter identifies new background terminals when a turn ends or an idle conversation reopens. While any remain, it checks for exits every two seconds, including during later turns.

Background titles show the program name and, for `just`, a short literal recipe name. A script that ends with a standalone top-level `exec just site` can appear as `just site`. The adapter does not run the script or inspect child processes. Ambiguous scripts appear as `Shell`.

Clients receive the running list through `_session/background`. Send `_session/background/stop` with `sessionId` and `taskId` to terminate one terminal without interrupting the current turn. This requires the app-server's experimental `thread/backgroundTerminals/list` and `thread/backgroundTerminals/terminate` methods.

## MCP sign-in

Use `/mcp` to check connection and authentication status. Run `/mcp login <name>` to open the system browser for an existing OAuth server. The adapter waits up to five minutes for the app-server to confirm that login for the current thread. Cancelling stops the local wait. Use `/mcp reconnect` to reload the configuration separately.

During a turn, a URL request from an MCP server appears as a separate choice in clients that support forms. The form shows the server and destination origin. Accepting opens the HTTPS page and tells the server you chose to visit it. Complete authentication in the browser. The adapter leaves generic MCP forms and device verification to other clients. Browser login is unavailable with `NO_BROWSER` set.

## Custom answers

When a question allows free text, the adapter links its `<id>_note` field to the choice field with `_meta._askUserQuestionCustomAnswer.questionId`. For asynchronous questions, a custom answer needs only the text field. Blocking questions require a choice too, so the marker includes the enum value to send in `optionValue`. Editors can present both fields as a single “Other” option.

The adapter still accepts a selected option with a note from older clients. See the [shared form convention](../../FEATURES.md#自填答案) for an example.

## Network approvals and unsupported requests

The editor receives a permission prompt only when Codex requests approval. A command approval shows the protocol and host when Codex supplies them, along with the command or reason. You can allow a command for the session only if Codex offers that choice. The adapter does not apply persistent network policy amendments.

A separate network permission request can grant access for a turn or session. This request specifies a network switch and an optional reason. It does not specify a host. Rejecting or cancelling grants nothing. Ordinary tool and network events never trigger permission prompts.

For an unsupported request or a client that cannot handle it, the adapter reports the method name on stderr once per pending request. It leaves the request unanswered so another connected client can handle it. When Codex reports a resolution, the adapter withdraws the matching editor prompt and ignores late answers.

## Images and embedded resources

Use ACP `image` or `resource.blob` with an image MIME type and Base64 data for PNG, JPEG, WebP or GIF. Both `session/prompt` and `_session/steering` preserve the order of images, text and `resource.text` blocks. Invalid Base64 or an unsupported attachment type rejects the entire message.

When you send or steer a message, a `resource_link` with a local `file:` URI and an image extension or image MIME type sends the image bytes to Codex. The adapter checks the file header and any declared image MIME type. Missing, unreadable or mismatched images reject the entire message. Other links remain URI text. Paths in plain text and references in history never trigger a local file read.

Live updates and history replay show inline images and request saved image references from Codex using `thread/images/read`. Local image paths and HTTP(S) URLs remain links. An unavailable image leaves a placeholder so the rest of the message can still be displayed.

## Session titles

For a new unnamed session, the adapter uses the first text prompt to generate a title in the background. This adds one model request in a temporary, read-only session with tools disabled. With a ChatGPT login and the OpenAI provider, the adapter prefers `gpt-6-luna` at low reasoning effort when available. Otherwise it uses the session model.

Codex saves the title on the original session so other clients can see it. Use `/rename` to choose your own title. Sessions without a name display the first nonempty line of the preview. Loading a saved session does not trigger title generation.
