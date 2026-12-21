# @tctony/cursor-acp

Share local Cursor conversations across ACP editors. Each editor starts one `cursor-acp` process. The processes connect to the same Agent Host over HTTP/2 and a Unix socket.

## Start a session

1. Install Node.js 22.14 or later, Cursor for macOS (provides Agent Host), and the Cursor CLI. Make sure `cursor-agent` is on the editor's `PATH`.
2. Run `pnpm --filter @tctony/cursor-acp build` in the repository.
3. Set your ACP client's command to the absolute path of `packages/cursor/dist/cli.js` with no arguments. With an installed package, use `cursor-acp`.
4. If a browser tab opens, sign in to Cursor there. The CLI saves credentials in plain text in `~/.cursor/auth.json`. Keep this file private.

Tested with Cursor 3.35.11 and Cursor CLI 2026.12.15-99da7c2. The adapter uses Cursor's internal `agent.v1.AgentHostService` and expects its socket at `~/.grok/agent-host-daemon/daemon.sock`. Future Cursor releases may change these interfaces.

## Shared login and token renewal

The adapter reuses a running Agent Host and its active account. If the socket is unavailable, the adapter starts the bundled daemon. All clients connected to that daemon share its login.

When Agent Host needs authentication, the adapter checks the saved login with `cursor-agent models`. If the login is missing or rejected, the adapter runs `cursor-agent login` with `AGENT_CLI_CREDENTIAL_STORE=file`. The CLI opens the sign-in page in your default browser unless it detects an SSH session or `NO_OPEN_BROWSER` is set. After sign-in, the adapter sends the current access token to the local Agent Host and verifies it by fetching a fresh model list.

During sign-in your editor may show a loading indicator. The adapter waits up to two minutes for browser authorization, then returns an error if sign-in has not finished. Closing a browser tab alone may leave the CLI waiting until timeout. Disconnecting the ACP client stops its login process. Retry the connection or request to start sign-in again.

The bridge retries a session creation or prompt once when the daemon rejects the request for lack of authentication. If a turn has already started, it may have run tools. The bridge reports the failed turn and leaves it to you to check the session before retrying.

The bridge keeps a client channel open even without a selected conversation. Disconnecting detaches the editor without sending a cancellation. Cursor may stop work and exit when the last client leaves. Keep one client connected for background work. To stop an active turn explicitly, use Cancel.

## Model and reasoning effort

For new sessions, explicit [ACP config options](https://agentclientprotocol.com/protocol/v1/session-config-options) take priority over `selectedModel` in `~/.cursor/cli-config.json`. The bridge reads the file for each new session and never writes to it. If the file is missing, unreadable, or names an unavailable model, the bridge uses the Agent Host default.

For example, this CLI selection starts Gemini Neon with a 300K context window and high reasoning effort.

```json
{
  "selectedModel": {
    "modelId": "gemini-4-neon",
    "parameters": [
      { "id": "context", "value": "300k" },
      { "id": "reasoning_effort", "value": "high" }
    ]
  }
}
```

Use `session/options` to preview the choices. To override them at setup, pass `configOptions` entries in order, for example `[{"configId":"model","value":"gemini-4-neon"},{"configId":"reasoning_effort","value":"medium"}]`. Loading or resuming a session uses its existing selection before applying overrides.

Use `session/set_config_option` to change `model` or `reasoning_effort` for the next prompt. The effort selector appears only on models that expose it. Switching models keeps compatible context and effort values. Agent Host resolves the final parameter combination, including Max mode. The bridge uses that same result for the displayed choices and the next request. An invalid runtime choice leaves the current settings unchanged.

## Steering a running turn

In Agent Shell and other clients that support `_session/steering`, you can send a text follow-up during a running turn, including one started by another client. The original prompt stays open. A second ordinary `session/prompt` still returns `Session busy`. Answer pending questions and permission requests separately.

The bridge reports `injected` only when Cursor confirms delivery to the running turn. If Cursor queues the message as a separate turn, the bridge reports `startedNewTurn` so the client knows Cursor already accepted the message. If no turn is running or the turn is being cancelled, the bridge returns `promptRequired` without sending the message.

## Supported operations

- Create, list by workspace, load, resume, rename, and close local sessions.
- Send text, select a model, stream replies, thoughts, and tool activity, and cancel turns.
- Follow other clients' turns with Agent Shell's `session/push` extension.
- Replay user and assistant text and available thoughts from session history. Historical tool details and attachments are omitted.
- Handle execution approvals and question forms in compatible clients. Other interaction types require a compatible client.

The adapter speaks ACP v1. Per-client MCP server overrides are unsupported.
