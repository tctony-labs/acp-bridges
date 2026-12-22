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

If you send a follow-up in Agent Shell during cancellation, the adapter waits for the turn to end before asking Agent Shell to submit it as a new prompt. A second follow-up during that wait returns `Busy`. If cancellation fails, the follow-up stays unsent and the running turn can finish normally.

If a connection loss prevents an answer from reaching the server, the adapter shows the question again when the server reports it is still waiting. It never resends your answer automatically.

The adapter uses ACP v1 and the server's existing `oauth-personal` login. The server controls permissions. Changing the session's planning mode does not override a global approval policy. This adapter does not accept standalone `agy acp` startup flags.

Loading or resuming a conversation restores the model and reasoning effort recorded in its latest user request with a model selection. If that model is unavailable or the history has no selection, the adapter uses the current default.

## Commands and skills

- Send `/skills` to refresh completions and list the skills available in this workspace.
- Start a message with `/$skill-name` followed by your instructions to invoke a listed skill. Unknown names and paths remain plain text.
- Send `/compact` to summarize the conversation when the Shared Server offers this command. You can cancel it like a regular turn. The adapter reports success only after the server completes a checkpoint.

## Network approvals and unsupported requests

The editor asks for permission only when the Shared Server sends a waiting interaction. Search and URL tool updates alone never prompt. Shared Server 1.6.1 has a dedicated `readUrlContent` confirmation. A `searchWeb` step can carry a generic permission or confirmation request. It has no dedicated search approval.

Network prompts show the available action and target, such as a domain, URL or search query. You can allow once or reject. Cancelling the prompt also denies that request. These choices do not grant session access.

If the adapter cannot handle a request, it leaves it unanswered. Check the CLI or Remote Control to resolve it. The adapter reports the interaction type on stderr once per pending request, omitting arguments and reply contents. Repeated updates do not reopen a pending prompt. Answers arriving after another client resolves the request are ignored.

## Images and embedded text

Send one or more images with or without text, including during `_session/steering`. Both ACP `image` and `resource.blob` require an image MIME type and base64 data. The adapter accepts PNG, JPEG, WebP and GIF. An invalid encoding or unsupported attachment type rejects the entire message before delivery.

The Shared Server receives text and images in separate lists. Each list preserves its own order. Embedded `resource.text` contributes its text directly. Only a text-only `/usage` prompt runs the quota command.

For prompts and steering, a `resource_link` with a local `file:` URI sends the image bytes when its extension or MIME type identifies a supported image. The adapter checks the file header. Missing, unreadable or invalid images reject the whole message. Other files and remote links remain `@` references. Paths in plain text are never opened.

Other clients can see inline user images live and when loading history. The adapter reads image bytes returned in `userInput.media` or `userInput.images` and skips missing or malformed images. It does not open URIs from live updates or history.

## Check quota

Run `agy-acp usage` to print account quota and reset times in Markdown. It asks the Shared Server to refresh the quota without opening a conversation. The five-second timeout includes server startup. If the query fails, the command exits with a nonzero status and leaves standard output empty.

In an active conversation, send `/usage` to refresh the same quota and include the session's context usage when available.

The editor shows the current usage and effective window reported together by the Shared Server. A custom CLI status line can show the model's full window alongside a percentage based on the effective window and an earlier estimate.
