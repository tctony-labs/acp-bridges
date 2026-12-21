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

Closing the editor detaches it from the conversation. Use the client's cancel action to interrupt a running task. Reload the session to replay conversation history.

Live external turns use the `session/push` extension. A client that lacks push support can reload the session to see new messages. Clients that support form elicitation can answer questions. Answering elsewhere withdraws the corresponding request via `$/cancel_request`.

In Agent Shell and other clients that support `_session/steering`, you can send follow-up instructions during a running turn. The model receives them on its next call. If a question or permission request is blocking the turn, respond to it separately.

The adapter uses ACP v1 and the server's existing `oauth-personal` login. The server controls permissions. Changing the session's planning mode does not override a global approval policy. This adapter does not accept standalone `agy acp` startup flags.

## Check quota

Run `agy-acp usage` to print account quota and reset times in Markdown. It asks the Shared Server to refresh the quota without opening a conversation. The five-second timeout includes server startup. If the query fails, the command exits with a nonzero status and leaves standard output empty.

In an active conversation, send `/usage` to refresh the same quota and include the session's context usage when available.
