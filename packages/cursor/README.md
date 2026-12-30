# @tctony/cursor-acp

`cursor-acp` 通过 ACP stdio 接入本机 Cursor / Grok Build 的共享 agent-host。每个编辑器可以启动自己的适配器进程。它们直接用 HTTP/2 Connect RPC 连接同一个 Unix socket，不调用 `agent acp`。

## 安装和启动

需要 Node.js 22.14 或更高版本、支持 Unix socket 的系统，以及 PATH 中的 `cursor-agent`。已在 macOS 的 Grok Build 2.0.25 [unified] 上验证。agent-host 协议随 CLI 版本变化。

发布后可用 `npm install -g @tctony/cursor-acp`。从仓库构建时，在仓库根目录执行以下命令。

```sh
pnpm install --frozen-lockfile
pnpm --filter @tctony/cursor-acp build
pnpm --filter @tctony/cursor-acp pack --out dist/cursor-acp.tgz
npm install -g ./packages/cursor/dist/cursor-acp.tgz
```

先用官方 CLI 完成 Cursor 登录，再将编辑器的 ACP 命令设为 `cursor-acp`，不需要参数。日志写入 stderr。首次建立会话时，如果服务尚未运行，适配器会启动 Grok 的共享 leader。首次启动仍可能等待数秒，后续会话复用已有进程。

## 和终端共用会话

```sh
cursor-acp daemon start
cursor-agent --leader --leader-socket "${GROK_HOME:-$HOME/.grok}/agent-host/cursor-acp.sock"
```

选择同一个会话 ID，或者在终端命令后追加 `--resume <session-id>`。终端和 ACP 可以任意先启动。终端需显式指定 `--leader` 和相同的控制 socket，仅开启 `shared_daemon` 时 CLI 仍可能因环境差异另起服务。

```mermaid
flowchart LR
    Editor[Agent Shell] -->|ACP stdio| Adapter[cursor-acp]
    Adapter -->|cursor-acp.sock.daemon| Host[agent-host]
    Terminal[Cursor TUI] -->|cursor-acp.sock| Leader[Grok leader]
    Leader -->|管理| Host
    Terminal -->|会话 RPC| Host
    Phone[已配对的手机] <-->|Remote Control| Remote[后台 Cursor TUI]
    Remote -->|cursor-acp.sock| Leader
    Remote -->|会话 RPC| Host
```

控制 socket 默认为 `~/.grok/agent-host/cursor-acp.sock`，会话 RPC 使用相邻的 `cursor-acp.sock.daemon`。设置 `GROK_HOME` 后，两端应使用相同的目录。关闭编辑器只会断开订阅。要停止任务，请在任一已连接客户端主动取消。

| 命令 | 行为 |
| --- | --- |
| `cursor-acp daemon status` | 查询运行状态、PID、RPC 路径和远控状态，不启动服务 |
| `cursor-acp daemon start` | 启动或复用，等待 RPC 就绪，按已有设置启动远控 |
| `cursor-acp daemon stop` | 有运行中的任务时拒绝停机。服务接受停机后关闭托管的远控客户端，保留配对和暂停设置 |
| `cursor-acp daemon restart` | 安全停机成功后重新启动，已保存会话可恢复订阅 |
| `cursor-acp usage`、`cursor-acp status` | 查询单个套餐周期的剩余比例、重置时间和服务返回的额外消费及限额，不创建会话 |

### 后台远程控制

首次在官方终端用 `/remote` 开通并配对设备。关闭这个终端后，运行 `cursor-acp remote start`。此后可关闭前台终端和编辑器。后台客户端使用 Python 3 标准库创建独立伪终端，在主目录运行官方 Cursor TUI，连接同一个 leader 和 agent-host。它不发送提示词，也不会代答交互请求。已在 macOS 的 Grok Build 2.0.25 上验证。

| 命令 | 行为 |
| --- | --- |
| `cursor-acp remote status` | 只查本机状态和设备名。`managed` 表示后台客户端持有隧道锁，`external` 表示其他窗口持有。手机能否连通还取决于网络和登录状态 |
| `cursor-acp remote start` | 必要时先启动共享服务，恢复已暂停的配对并启动隧道。已有窗口持有隧道时沿用该窗口 |
| `cursor-acp remote stop` | 暂停远控，保留配对。下次启动服务或打开编辑器时仍保持暂停 |
| `cursor-acp remote restart` | 重启托管的远控客户端，保留共享服务和会话。外部窗口持有隧道时，停止和重启都会被拒绝 |

`daemon start`、`daemon restart` 和 ACP 连接共享服务时，会尝试恢复已开通且未暂停的远控。ACP 不等待隧道就绪。自动启动失败时仍可使用本地会话。若状态为 `external`，关闭持有隧道的窗口后可用 `remote start` 转入后台。若后台进程意外退出，可再次运行 `remote start`。

Grok Build 2.0.25 在 `${GROK_HOME:-$HOME/.grok}/agent-host/` 下用 `remote-control.json` 和 `remote-control-paused.json` 保存启用或暂停的配对。暂停和恢复沿用 Grok 的文件锁和重命名方式，适配器不解析或复制配对内容。解除配对请使用官方 `/remote`。leader 的 `--relay-on-demand` 参数不控制手机远控。

### 会话标题

`cursor-acp` 启动 leader 时设置 `GROK_AGENT_HOST_SESSION_TITLER=daemon`。Grok Build 2.0.25 会在收到首条有效文字后异步生成并保存标题。生成期间手动改名会取消自动命名。通过 `WatchSessions` 接收标题变化，列表在缺少标题时用最近一轮的用户文本预览。

已运行的旧服务不会自动获得这个启动设置。等任务结束并关闭使用该服务的终端后，运行一次 `cursor-acp daemon restart`。重启会断开原有连接。

## 登录和权限

适配器从 Grok 主目录的 `auth.json` 读取唯一有效的 Cursor 登录，通过 `UpdateDaemonAuth` 向当前用户私有目录中的同用户 socket 传递已有访问凭据和团队选择。适配器不保存凭据副本，不使用刷新令牌，不修改登录或计费设置。没有可用登录时，请通过官方 CLI 重新登录后再试。断线不会自动重发任务。

每次发起普通回合前，适配器读取 `config.toml` 的 `[ui] permission_mode` 和沙箱配置。完全批准模式支持 `always-approve` 和 `bypassPermissions`。用户或系统 `requirements.toml` 的 `disable_bypass_permissions_mode = true` 或旧版 `yolo = false` 会禁用自动批准。沙箱支持 `off`、`workspace`、`read-only`，会话内不提供授权范围切换。

### 工具审批

共享服务会把网页搜索和抓取交给已连接的客户端处理。官方终端只处理自己订阅的会话，单独运行 leader 不会替编辑器答复。

- 本端发起回合且服务接受权限设置后，普通网页搜索、X 搜索和网页抓取在完全批准模式下自动放行，同一连接内的排队回合和后台唤醒回合沿用该会话权限设置。明确的联网允许规则、服务标记可跳过审批的抓取也可放行。命中 `deny` 时拒绝，命中 `ask`、Hook 要求确认或自动审查要求复核时，必须人工决定。断开重连或未发起过回合的会话不会自动批准。
- 其余普通联网审批和命令、读写、删除、MCP 工具、子任务等执行审批使用 `session/request_permission`。只提供允许一次和拒绝，客户端自己的自动审批设置会生效。取消审批只拒绝该操作。
- 需要人工复核、生成图片或切换 Agent／Plan 模式时，使用独立确认表单。模型问答和 MCP 登录也保留各自的表单。另一端已处理时撤回本端请求。
- 适配器从正在运行的 Grok 运行时加载网页规则检查模块。当前已验证 macOS 上的 Grok Build 2.0.25。无法检查规则、权限设置未被接受或自动批准提交失败时，改为人工确认。策略拒绝提交失败时不会提供放行选项。
- 客户端缺少必要的表单支持，或遇到管理员设置、需要客户端保存计划、配置云环境或连接代码托管服务等专用交互时，会话内会提示处理方式。可在[连接同一服务的终端](#和终端共用会话)用 `--resume <session-id>` 继续，或取消当前回合。不要用追加消息代替审批。

## ACP 功能

每次 `session/new` 创建会话前，适配器都会通知共享服务刷新工作目录和 `additionalDirectories` 的规则。在 Grok Build 2.0.25 上，信任项目或修改 `AGENTS.md`、`.cursor/rules` 后，新建 ACP 会话即可读取新规则，无需重启服务。刷新不会改变目录信任状态。若服务不支持刷新或通知失败，适配器会在 stderr 提示并继续创建会话，此时规则可能仍是旧版。

支持 ACP v1 和 v2。通过 `session/list`、`session/load` 或 `session/resume` 找回本地历史，v2 使用 `session/resume` 的 `replayFrom` 指定回放。可以分叉、改名、归档和关闭会话。旧版官方 ACP 留下的会话需要先由当前 agent-host 读到。若旧窗口仍占用写入权，先关闭旧窗口再重试。2.0.25 可分叉同版官方 ACP 已保存的会话。更老的独立存储需要先迁移，适配器不会自动导入。

- 模型、推理、快速模式和 `context` 选项取自服务的模型目录。模型没有相应参数时会省略该选项。`usage_update` 的 `used` 和 `size` 表示当前上下文用量和上限。回合结束时另行汇报服务提供的 Token 明细。
- 自动压缩和 `/compact` 的进度在工具活动中显示。压缩结束后更新同一条活动，不展示摘要内容。上下文用量随服务的快照刷新。
- 支持文本、内嵌资源和 PNG、JPEG、WebP、GIF 图片。运行中用 `_session/steering` 追加图文。使用 `session/cancel` 中断任务。
- 回合失败时显示上游的错误标题和详情。两者都为空时，依次尝试错误消息和回合详情，仍无内容才显示 `agent-host turn failed: unknown error`。普通 RPC 请求失败时显示上游消息。认证请求的原始错误不会转发，当前账号的访问令牌会被遮盖。
- 追加消息收到投递确认后才返回 `injected`。如果消息错过当前回合（`queuedForNextTurn`），适配器会等原回合正常结束后返回 `promptRequired`，Agent Shell 随即自动发起下一轮。其他客户端需要自行按普通消息发送一次。若 Cursor 已为消息创建新回合，适配器返回 `startedNewTurn`，客户端无需重发。
- v2 的 `session/prompt` 支持 `idempotencyKey`。恢复会话时，适配器从服务快照的近期消息 ID 和本次回放的历史中识别已发送的请求。早于快照且没有回放的消息、两个客户端同时首次发送的请求均无法保证去重。
- 通过 `session/push` 或 v2 更新跟随外部回合。连续的文本分片共用消息 ID，工具调用、思考或用户消息之后的回复另起一条，避免总结被追加到前面的进度消息中。
- 通过 `_session/background` 推送运行中的后台 Shell 和子 Agent，排队中的任务不显示。支持该扩展的客户端可对 `canStop` 为真的任务发送 `_session/background/stop`，传入 `sessionId` 和 `taskId` 单独停止。前台对话可以继续，重新连接后按服务快照恢复。
- 后台子 Agent 显示为 `Subagent`。Shell 的 `metadata.title` 可能是描述，也可能是整条命令。适配器只从中提取可识别的 `just` 配方名，例如脚本末尾独立的顶层 `exec just site` 显示为 `just site`，其余情况显示 `Shell`。
- 工具活动、文字、思考和用户图片可以回放，部分历史工具仅有摘要。超过单页大小的回合会分批读取。读取不完整时显示 `[History unavailable]`，继续回放可用内容。
- MCP 调用显示 `server: tool`、工具参数和返回文本或错误。缺少服务名时只显示工具名。历史回放从已保存的记录恢复参数和结构化结果，路径参数不会把调用标为文件编辑。
- v1 `session/load` 回放有参数或结果的已完成、失败工具时，先发 `tool_call`，再用同一 ID 发 `tool_call_update` 展示详情。v2 仍只发一条更新。
- 问答由 `elicitation/create` 展示，另一端答复后撤回对应请求。
- 新建和分叉时用 `additionalDirectories` 指定工作区。加载或恢复时，额外目录仅用于当前连接的技能发现、提示上下文和权限请求，不改变会话保存的工作区。只读模式不会申请写入权限。`workspace` 模式会请求额外可写路径，2.0.25 实测 Shell 仍可能拒绝写入。支持文本型 `systemPrompt` 追加。非空 `mcpServers` 覆盖会被拒绝。

| 会话命令 | 行为 |
| --- | --- |
| `/status`、`/usage` | 查看模型、模式、工作目录、上下文和账号额度 |
| `/rename 新标题` | 更新共享标题 |
| `/skills`、`/$技能名 指令` | 刷新技能和补全，或请求服务调用技能 |
| `/compact` | 压缩历史，等待完成、失败或取消 |
| `/plan` | 切换计划和执行模式 |
| `/mcp` | 列出当前工作区 MCP 标识和状态 |
| `/mcp login <名称或标识>` | 在浏览器登录已有的 MCP 服务，等待 agent-host 确认 |
| `/mcp reconnect [标识]` | 重新加载指定 MCP 服务，省略标识时刷新全部，再查询状态 |

回合中收到 MCP 登录请求时，支持表单的客户端会显示单独的登录选择。只有明确选择登录并收到成功回执后，适配器才会向原回合确认。拒绝或失败不会批准请求。另一端处理后会撤回表单。不支持表单时请在同一会话的官方终端处理。

登录使用系统浏览器，只打开 HTTPS 地址，设置 `NO_BROWSER` 后不打开。等待期限为 5 分钟。ACP v2 在回合中手动登录时，仍会继续显示回复。此时取消会停止等待登录，保留正在运行的回合。登录不会启用或批准未受信任的 MCP 服务。

不支持 `/goal`、`/review` 系列和 `/logout`。这些命令会明确报错。

## 开发验证

在仓库根目录运行 `pnpm test:cursor`，覆盖模拟 Connect 服务和独立安装。在已登录的本机运行 `node --test scripts/cursor-smoke.cjs`，会建立两个测试会话并归档，检查共享 PID、会话恢复和耗时，不发送模型提示词。若服务原先未运行，测试包含冷启动，结束后保留共享服务。
