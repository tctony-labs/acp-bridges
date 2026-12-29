# @tctony/agy-acp

Use an ACP editor and Antigravity CLI or Remote Control in the same conversation.

## Connect an editor

1. Install the Antigravity CLI and sign in with Google. Use Node.js 22.14 or later.
2. Configure your ACP client to launch `agy-acp` with no arguments. Run it as the same OS user as the CLI.
3. Open a conversation from the session list or start a new one.

## How it works

Each ACP client starts its own `agy-acp` process. The editor, terminal, and Remote Control share the same conversation through the official Antigravity Shared Server.

```mermaid
flowchart TD
    Editor[Editor] -->|ACP over stdio| Adapter[agy-acp]
    Adapter -->|Connect RPC| Server[Antigravity Shared Server]
    Terminal[Antigravity CLI] --> Server
    Remote[Remote Control] --> Server
    Server --> Session[Shared session]
```

If the server is unavailable, the adapter runs `agy remote-control start` unless the CLI setting `sharedServer` is `off` or `attach`.

## Shared conversations

Conversation updates and the session list stay subscribed while idle. The five-second timeout applies to the initial snapshot. If the connection drops, the adapter resubscribes to open conversations and refreshes the list on the next request.

Disconnecting stdio detaches the editor and leaves the task running. Use the client's cancel action to interrupt it. In ACP v1, `session/close` also detaches. In ACP v2, an explicit `session/close` cancels foreground work before closing. You can reopen the conversation by ID.

ACP v1 uses `session/push` for live external turns. Clients without push support can use `session/load` to replay history. ACP v2 delivers updates directly. Clients that support form elicitation can answer questions. Answering elsewhere withdraws the corresponding request via `$/cancel_request`.

Both ACP versions use the step index to identify each reply during streaming and replay. Chunks from the same step stay together. Replies before and after a tool call remain separate even if the server reuses a message ID.

Native MCP calls and calls through `call_mcp_tool` show the same `server: tool` title, tool arguments and available result or error. If the server name is missing, the title uses the tool name. During v1 `session/load`, a completed or failed tool with details gets a `tool_call` followed by a `tool_call_update` with the same ID. V2 replays one update.

In Agent Shell and other clients that support `_session/steering`, you can send follow-up instructions during a running turn. The model receives them on its next call. If a question or permission request is blocking the turn, respond to it separately.

If you send a follow-up in Agent Shell during cancellation, the adapter waits for the turn to end before asking Agent Shell to submit it as a new prompt. A second follow-up during that wait returns `Busy`. If cancellation fails, the follow-up stays unsent and the running turn can finish normally.

If a connection loss prevents an answer from reaching the server, the adapter shows the question again when the server reports it is still waiting. It never resends your answer automatically.

The adapter uses the server's existing `oauth-personal` login. The server controls permissions. Changing the session's planning mode does not override a global approval policy. This adapter does not accept standalone `agy acp` startup flags.

Loading or resuming a conversation restores the model and reasoning effort recorded in its latest user request with a model selection. If that model is unavailable or the history has no selection, the adapter uses the current default.

## Background tasks

Clients that support the `_session/background` extension can show a running task as soon as the Shared Server marks it as moved to the background. You can keep chatting while it runs. Reopening the conversation restores running tasks from the session snapshot.

The adapter prefers a short title from the Shared Server. If the title is missing, generic, or repeats a command, the adapter can show the program name or a literal `just` recipe. For scripts it only considers a final, standalone top-level `exec`. Unnamed subagents appear as `Subagent` and other unidentified tasks as `Task`.

To stop one task, send `_session/background/stop` with `sessionId` and `taskId`. The adapter checks the session and step against the live task list before cancelling that step. The next snapshot reflects completion.

## ACP sessions

- Preview default model, reasoning and mode choices with `session/options`. Use `session/set_config_option` to change a selection after opening.
- Read a saved conversation without subscribing via `_session/read`. The result contains `sessionId` and an array of ACP history `updates`. Use `session/set_title` to rename an open or saved conversation.
- `session/resume` follows new events by default. For ACP v2 history, pass `replayFrom: { "type": "start" }`. The adapter sends `replay_complete` before the current context and foreground state. Other cursors are unsupported.
- A v2 `session/prompt` returns the user `messageId` on insertion. Follow `state_update` for progress and completion. Messages submitted during active work use the next model call.
- Reuse the same v2 `idempotencyKey` only when retrying a submission. Concurrent retries through one adapter share the pending result. After reconnecting, deduplication depends on the Shared Server retaining the user step and its `clientMessageId`. Local command results are remembered only in the active session.

Automatic compaction appears in tool activity when the Shared Server reports a conversation checkpoint. Intent-only checkpoints stay hidden. If the server only reports the final step, the editor shows the result without a progress phase.

## Commands and skills

- Send `/rename New title` to rename the shared conversation.
- Send `/mcp` to list MCP server names and states. Use `/mcp reconnect` to refresh the existing servers and check their state again.
- Send `/mcp login <name>` to sign in to an existing server in the system browser. The adapter requests a redirect and checks the shared server for a new token or a ready connection for up to five minutes. Cancelling stops the wait. Paste-code flows require the official client.
- Send `/skills` to refresh completions and list the skills available in this workspace.
- Start a message with `/$skill-name` followed by your instructions to invoke a listed skill. Unknown names and paths remain plain text.
- Send `/compact` to summarize the conversation when the Shared Server offers this command. You can cancel it like a regular turn. The adapter reports success only after the server completes a checkpoint.

When an MCP server requests a URL during a turn, clients with form support show the server and destination origin. Only an explicit sign-in choice opens the HTTPS page. The reply tells the server whether you chose to visit the page. Complete authentication in the browser. Setting `NO_BROWSER` disables browser launch.

## Network approvals and unsupported requests

The editor asks for permission only when the Shared Server sends a waiting interaction. Search and URL tool updates alone never prompt. Shared Server 1.6.1 has a dedicated `readUrlContent` confirmation. A `searchWeb` step can carry a generic permission or confirmation request. It has no dedicated search approval.

Network prompts show the available action and target, such as a domain, URL or search query. You can allow once or reject. Cancelling the prompt also denies that request. These choices do not grant session access.

If the adapter cannot handle a request, it leaves it unanswered. Check the CLI or Remote Control to resolve it. The adapter reports the interaction type on stderr once per pending request, omitting arguments and reply contents. Repeated updates do not reopen a pending prompt. Answers arriving after another client resolves the request are ignored.

## Images and embedded text

Send one or more images with or without text, including during `_session/steering`. Both ACP `image` and `resource.blob` require an image MIME type and base64 data. The adapter accepts PNG, JPEG, WebP and GIF. An invalid encoding or unsupported attachment type rejects the entire message before delivery.

The Shared Server receives text and images in separate lists. Each list preserves its own order. Embedded `resource.text` contributes its text directly. Quota commands require a text-only prompt.

For prompts and steering, a `resource_link` with a local `file:` URI sends the image bytes when its extension or MIME type identifies a supported image. The adapter checks the file header. Missing, unreadable or invalid images reject the whole message. Other files and remote links remain `@` references. Paths in plain text are never opened.

Other clients can see inline user images live and when loading history. The adapter reads image bytes returned in `userInput.media` or `userInput.images` and skips missing or malformed images. It does not open URIs from live updates or history.

## Check quota

Run `agy-acp usage` or `agy-acp status` to print account quota and reset times in Markdown. It asks the Shared Server to refresh the quota without opening a conversation. The five-second timeout includes server startup. If the query fails, the command exits with a nonzero status and leaves standard output empty.

In a conversation, `/usage` and `/status` show the selected model and reasoning level, mode, workspace, session ID, available context usage and refreshed quota. Neither command starts a model turn.

When the server reports token counts, the v1 prompt response or the v2 idle state includes per-turn `usage`. Repeated snapshots of one model call count once. Thinking tokens are part of output. When joining an active turn, counting starts at the most recent user message.

The editor shows the current usage and effective window reported together by the Shared Server. A custom CLI status line can show the model's full window alongside a percentage based on the effective window and an earlier estimate.
