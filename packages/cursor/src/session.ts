import { createHash, randomUUID } from 'node:crypto'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import { backgroundCommandTitle, BackgroundTasks } from '@tctony/acp-core/background'
import { Push } from '@tctony/acp-core/push'
import { toolFrames } from '@tctony/acp-core/tools'
import { Account, configurePermissions } from './account'
import { Commands } from './commands'
import { chunk, input, tool, userUpdates } from './content'
import { historyTurns } from './history'
import { errorText, Host, HostError, type Wire } from './host'
import { Interactions } from './interactions'
import { login } from './mcp'
import { Models } from './models'

type Pending = { turnId?: string; finish: (response: Response) => void }
type Steer = { turnId: string; finish: (response: Response) => void; nextTurn?: boolean }
const required = { result: { outcome: 'promptRequired' } }
const missed = { result: { outcome: 'failed' } }

function turnError(end: Wire) {
  const title = errorText(end.error?.title)
  const detail = errorText(end.error?.detail)
  if (title && detail && title !== detail) return title + '\n' + detail
  return title || detail || errorText(end.error?.message) || errorText(end.detail) ||
    'agent-host turn failed: unknown error'
}

function usage(value?: Wire) {
  if (value?.inputTokens == null || value.outputTokens == null) return {}
  const inputTokens = Number(value.inputTokens ?? 0)
  const outputTokens = Number(value.outputTokens ?? 0)
  const cachedReadTokens = Number(value.cacheReadTokens ?? 0)
  const cachedWriteTokens = Number(value.cacheWriteTokens ?? 0)
  const totalTokens = inputTokens + outputTokens + cachedReadTokens + cachedWriteTokens
  return { usage: { totalTokens, inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens,
    thoughtTokens: value.reasoningTokens == null ? undefined : Number(value.reasoningTokens) } }
}

function backgroundTitle(item: Wire) {
  if (item.kind === 'AGENT_HOST_BACKGROUND_WORK_KIND_SUBAGENT') return 'Subagent'
  if (item.kind !== 'AGENT_HOST_BACKGROUND_WORK_KIND_SHELL') return 'Shell'
  // The host stores either a description or the full command in metadata.title.
  // A single word could be private prose, so require a recognizable recipe.
  const title = backgroundCommandTitle(item.metadata?.title)
  return title?.startsWith('just ') ? title : 'Shell'
}

export class Session {
  readonly background: BackgroundTasks
  private push: Push
  private interactions: Interactions
  private stream = new AbortController()
  private running?: string
  private own = new Set<string>()
  private keyed = new Map<string, Promise<Response>>()
  private local?: Pending
  private sending?: Promise<void>
  private login?: AbortController
  private cancelling?: string
  private steers = new Map<string, Steer>()
  private followUp?: (response: Response) => void
  private context?: Wire
  private turnUsage?: Wire
  private plan = false
  private title?: string
  private lastEvent?: { turn: string; id: number }
  private seen = new Set<string>()
  private compactionId?: string
  private textId?: string
  private thoughtId = randomUUID()
  readonly commands: Commands

  constructor(readonly id: string, private cwd: string, private extra: string[],
    private client: Connection,
    readonly host: Host, readonly account: Account, private models: Models, private v2: boolean,
    forms: boolean, private pushEnabled: boolean,
    private systemPrompt: string | undefined, ruleRoots: string[], private lost: () => void) {
    this.push = new Push(client, id)
    this.background = new BackgroundTasks(client, id, async task => {
      const result = await host.call('AbortBackgroundWork', { sessionId: id, workId: task.id })
      return result.aborted === true
    })
    this.interactions = new Interactions(client, host, id, forms, cwd, ruleRoots, v2,
      () => {
        if (this.v2 && this.running && !this.stream.signal.aborted) this.state()
      },
      message => this.update(chunk('agent_message_chunk', message, randomUUID())))
    this.commands = new Commands(host, id, cwd, v2, extra)
  }

  get setup() {
    const configOptions = this.configOptions
    if (this.v2) return { configOptions, availableCommands: this.commands.available }
    const availableModels = configOptions[0].options.map((o: Wire) => ({
      name: o.name, modelId: o.value
    }))
    return { configOptions, models: { currentModelId: configOptions[0].currentValue,
      availableModels } }
  }

  get configOptions(): Wire[] {
    return this.models.configOptions(this.v2, this.plan)
  }

  async select(id: string, value: string) {
    if (id === 'mode') {
      if (!['agent', 'plan'].includes(value)) throw new HostError('Invalid mode', -32602)
      this.plan = value === 'plan'
    } else {
      const next = this.models.select(id, value)
      await this.host.call('SetSessionModel', {
        sessionId: this.id, requestedModel: next.requested
      })
      this.models = next
    }
    const configOptions = this.configOptions
    this.update({ sessionUpdate: 'config_option_update', configOptions })
    return { result: { configOptions } }
  }

  update(update: Wire) {
    void this.client.notify('session/update', { sessionId: this.id, update })
  }

  private emit(update: Wire) {
    if (this.v2 || !this.pushEnabled || this.local?.turnId === this.running) this.update(update)
    else if (this.running) this.push.append([update], true)
    else this.update(update)
  }

  async open(meta: Wire, clientId: string, mode: 'load' | 'resume' | 'new' | 'recover') {
    const controller = this.stream = new AbortController()
    const { signal } = controller
    const timeout = setTimeout(() => controller.abort(), 15000)
    try {
      const feed = this.host.watch('AttachSession', { sessionId: this.id }, signal)
      const first = (await feed.next()).value
      if (!first?.conversationState) throw new HostError('Missing agent-host checkpoint')
      this.running = meta.runningTurnId
      const sameTurn = this.running && this.running === this.lastEvent?.turn
      const through = mode === 'resume' ? Number(meta.lastEventId)
        : mode === 'recover' && sameTurn ? this.lastEvent?.id : undefined
      if (!sameTurn) this.turnUsage = undefined
      if (mode === 'load' || mode === 'recover') {
        const skip = mode === 'recover' ? this.seen : undefined
        for (const turn of await historyTurns(this.host, this.id, this.v2, skip)) {
          if (turn.id) this.seen.add(turn.id)
          for (const record of turn.updates) {
            if (record.sessionUpdate === 'user_message_chunk') this.remember(record.messageId)
          }
          const updates = turn.updates.flatMap(record => toolFrames(record, true))
          if (mode === 'recover' && !this.v2 && this.pushEnabled) {
            this.push.append(updates, false)
          } else {
            for (const record of updates) this.update(record)
          }
        }
        if (this.v2 && mode === 'load') this.update({ sessionUpdate: 'replay_complete' })
      }
      this.contextUpdate(first.conversationState)
      this.metadata(meta)
      void this.watchBackground(signal).catch(() => {
        if (signal.aborted) return
        this.background.replace([])
        console.error('cursor-acp: background work stream unavailable')
      })
      void this.watchMetadata(signal).catch(() => {
        if (!signal.aborted) console.error('cursor-acp: live session metadata unavailable')
      })
      await this.commands.refresh(clientId).catch(() => {
        console.error('cursor-acp: skill catalog unavailable')
      })
      const watch = this.host.watch('WatchSessionInteractions', { sessionId: this.id }, signal)
      const pending = (await watch.next()).value
      this.interactions.sync(pending.snapshot?.interactions ?? [])
      const consume = async () => {
        for await (const event of feed) {
          if (signal.aborted) return
          if (through && Number(event.eventId) <= through) continue
          await this.sending?.catch(() => {})
          if (signal.aborted) return
          await this.event(event)
          if (this.running && event.eventId) {
            this.lastEvent = { turn: this.running, id: Number(event.eventId) }
          }
        }
      }
      const questions = async () => {
        for await (const event of watch) {
          if (signal.aborted) return
          await this.sending?.catch(() => {})
          if (signal.aborted) return
          this.interactions.sync(event.state?.interactions ?? [])
        }
      }
      void Promise.all([consume(), questions()]).catch(() => {
        if (!signal.aborted) this.lost()
      })
      if (this.v2) this.state()
    } finally {
      clearTimeout(timeout)
    }
  }

  private async watchBackground(signal: AbortSignal) {
    const feed = this.host.watch('WatchSessionBackgroundWork', { sessionId: this.id }, signal)
    for await (const event of feed) {
      if (signal.aborted) return
      const work: Wire[] = (event.snapshot ?? event.state)?.work ?? []
      this.background.replace(work
        .filter(item => item.id && item.state === 'AGENT_HOST_BACKGROUND_WORK_STATE_RUNNING')
        .map(item => ({
          id: item.id, canStop: item.hasAbort === true,
          title: backgroundTitle(item)
        })))
    }
  }

  private async watchMetadata(signal: AbortSignal) {
    const params = { local: {}, workspacePathsFilter: [this.cwd], matchAnyWorkspaceRoot: true }
    for await (const event of this.host.watch('WatchSessions', params, signal)) {
      if (signal.aborted) return
      const meta = event.updated?.session ?? event.added?.session
      if (meta?.sessionId === this.id) this.metadata(meta)
    }
  }

  private metadata(meta: Wire) {
    if (meta.title && this.title !== meta.title) {
      this.title = meta.title
      this.update({ sessionUpdate: 'session_info_update', title: this.title })
    }
    if (!meta.requestedModel) return
    const next = this.models.restore(meta.requestedModel)
    if (JSON.stringify(next.requested) === JSON.stringify(this.models.requested)) return
    this.models = next
    this.update({ sessionUpdate: 'config_option_update', configOptions: this.configOptions })
  }

  private state(result?: Wire) {
    const state = !this.running ? 'idle' : this.interactions.pending ? 'requires_action' : 'running'
    this.update({ sessionUpdate: 'state_update', state,
      background: [], ...result })
  }

  private remember(messageId?: string) {
    if (this.v2 && messageId?.startsWith('acp-prompt-v1:') && !this.keyed.has(messageId)) {
      this.keyed.set(messageId, Promise.resolve({ result: { messageId } }))
    }
  }

  private contextUpdate(state: Wire) {
    for (const id of state.recentUserMessageIds ?? []) this.remember(id)
    for (const id of state.turns ?? []) this.seen.add(id)
    const { usedTokens: used, maxTokens: size } = state.tokenDetails ?? {}
    if (used == null || !size) return
    if (this.context?.used === used && this.context?.size === size) return
    this.context = { used, size }
    this.update({ sessionUpdate: 'usage_update', used, size })
  }

  private async event(event: Wire) {
    if (event.conversationState) this.contextUpdate(event.conversationState)
    if (event.turnStarted) {
      this.running = event.turnStarted.turnId
      this.turnUsage = undefined
      if (this.v2) this.state()
      else if (this.pushEnabled && this.local?.turnId !== this.running) this.push.append([], true)
    }
    const delta = event.interactionUpdate
    if (delta?.turnEnded && this.running) this.turnUsage = delta.turnEnded
    if (delta) await this.delta(delta)
    const end = event.turnSettled
    if (!end || (end.turnId !== this.running && end.turnId !== this.local?.turnId)) return
    const cancelled = end.outcome?.endsWith('_INTERRUPTED')
    const error = end.outcome?.endsWith('_FAILED') ? this.account.redact(turnError(end)) : undefined
    if (this.compactionId) this.compaction(cancelled ? 'interrupted' : 'failed')

    const result = { stopReason: cancelled ? 'cancelled' : 'end_turn',
      ...usage(end.usage ?? this.turnUsage) }
    if (error) {
      console.error('cursor-acp: agent-host turn failed')
      // Only a local v1 prompt still has a pending response for this error.
      if (this.local?.turnId !== end.turnId) {
        this.emit(chunk('agent_message_chunk', error, randomUUID()))
      }
    }
    if (end.turnId === this.running) this.running = undefined
    this.interactions.finish(end.turnId)
    if (this.v2) {
      this.state(result)
    } else if (this.local?.turnId === end.turnId) {
      this.local?.finish(error ? failure(-32000, error) : { result })
      this.local = undefined
    } else {
      this.push.append([], false)
    }
    for (const [id, steer] of this.steers) {
      if (steer.turnId !== end.turnId) continue
      this.steers.delete(id)
      this.own.delete(id)
      if (steer.nextTurn && !this.cancelling && end.outcome?.endsWith('_COMPLETED')) {
        // Agent Shell can submit this as a normal prompt only after it becomes idle.
        console.error('cursor-acp: late steer, requesting a follow-up prompt')
        setImmediate(() => steer.finish(required))
      } else {
        console.error('cursor-acp: turn ended without confirmed steering delivery')
        steer.finish(missed)
      }
    }
    this.cancelling = undefined
    const followUp = this.followUp
    this.followUp = undefined
    if (followUp) setImmediate(() => followUp(required))
    this.textId = undefined
    this.thoughtId = randomUUID()
  }

  private compaction(status: 'in_progress' | 'completed' | 'failed' | 'interrupted') {
    const toolCallId = this.compactionId ?? randomUUID()
    const sessionUpdate = this.compactionId || this.v2 ? 'tool_call_update' : 'tool_call'
    const title = status === 'in_progress' ? 'Compacting context'
      : status === 'completed' ? 'Context compacted' : 'Context compaction ' + status
    this.emit({ sessionUpdate, toolCallId, kind: 'other', title,
      status: status === 'interrupted' ? 'failed' : status })
    this.compactionId = status === 'in_progress' ? toolCallId : undefined
    this.textId = undefined
  }

  private async delta(delta: Wire) {
    if (delta.summaryStarted && !this.compactionId) this.compaction('in_progress')
    if (delta.summaryCompleted) {
      this.compaction(delta.summaryCompleted.failed ? 'failed' : 'completed')
    }
    const receipt = delta.contextInjectionState
    if (receipt?.state) {
      const { injectionId, state } = receipt
      const steer = this.steers.get(injectionId)
      if (steer && state.queuedForNextTurn) {
        // Unlike a QUEUE reply to SendAction, this leaves resubmission to the client.
        steer.nextTurn = true
      } else if (steer && !state.queued) {
        this.steers.delete(injectionId)
        if (!state.delivered) this.own.delete(injectionId)
        steer.finish(state.delivered ? { result: { outcome: 'injected' } } : missed)
      }
    }
    const user = delta.userMessageAppended?.userMessage
    if (user) {
      this.remember(user.messageId)
      const own = this.own.delete(user.messageId)
      if (!own || this.v2) {
        for (const update of await userUpdates(this.host, this.id, user)) this.emit(update)
      }
    }
    if (delta.textDelta?.text) {
      this.textId ??= randomUUID()
      this.emit(chunk('agent_message_chunk', delta.textDelta.text, this.textId))
    }
    if (delta.thinkingDelta?.text) {
      this.emit(chunk('agent_thought_chunk', delta.thinkingDelta.text, this.thoughtId))
    }
    if (delta.thinkingCompleted) this.thoughtId = randomUUID()
    // The host can omit stepCompleted. Reusing the ID would append later replies
    // to the earlier block above the intervening activity in Agent Shell.
    if (delta.stepCompleted || user || delta.thinkingDelta?.text ||
        delta.toolCallStarted || delta.toolCallCompleted) {
      this.textId = undefined
    }
    if (delta.toolCallStarted) this.emit(tool(delta.toolCallStarted, false, this.v2))
    const done = delta.toolCallCompleted
    if (done) {
      this.emit(tool(done, true, this.v2))
      const mode = done.toolCall?.switchModeToolCall?.result?.success?.toModeId
      if (mode === 'plan' || mode === 'agent') await this.select('mode', mode)
      const todos = done.toolCall?.updateTodosToolCall?.args?.todos
      if (todos) this.emit({ sessionUpdate: 'plan', entries: todos.map((todo: Wire) => ({
        content: todo.content, priority: 'medium',
        status: /completed/i.test(todo.status) ? 'completed'
          : /progress/i.test(todo.status) ? 'in_progress' : 'pending'
      })) })
    }
    const progress = delta.toolCallDelta
    const shell = progress?.toolCallDelta?.shellToolCallDelta
    const text = shell?.stdout?.content || shell?.stderr?.content
    if (text) this.emit({ sessionUpdate: 'tool_call_update', toolCallId: progress.callId,
      content: [{ type: 'content', content: { type: 'text', text } }] })
  }

  prompt(params: Wire, steer: boolean) {
    const key = params.idempotencyKey
    if (!this.v2 || key == null) return this.submit(params.prompt, steer)
    if (typeof key !== 'string') return Promise.resolve(failure(-32602, 'Invalid idempotency key'))
    const digest = createHash('sha256').update(JSON.stringify([this.id, key])).digest('hex')
    const messageId = (steer ? 'acp-steer-v1:' : 'acp-prompt-v1:') + digest
    const prior = this.keyed.get(messageId)
    if (prior) return prior
    const result = this.submit(params.prompt, steer, messageId)
    this.keyed.set(messageId, result)
    void result.then(response => {
      if ('error' in response) this.keyed.delete(messageId)
    }, () => this.keyed.delete(messageId))
    return result
  }

  private async submit(blocks: Wire[], steer: boolean, id?: string): Promise<Response> {
    const message = input(blocks, this.plan ? 3 : 1, id)
    if (this.login || this.sending || (!steer && !this.v2 && (this.local || this.running))) {
      return failure(-32000, 'Session busy')
    }
    if (steer && this.cancelling) {
      if (this.followUp) return failure(-32000, 'Busy')
      return new Promise(resolve => { this.followUp = resolve })
    }
    if (steer && !this.running) return required
    if (steer && this.interactions.pending) {
      if (this.interactions.unsupported) return failure(-32000, 'Waiting for user input')
      if (this.followUp) return failure(-32000, 'Busy')
      const followUp = new Promise<Response>(resolve => { this.followUp = resolve })
      try {
        await this.cancel()
      } catch {
        if (!this.followUp) return followUp
        this.followUp = undefined
        return failure(-32000, 'Cancel failed')
      }
      if (this.cancelling) this.interactions.finish(this.cancelling)
      if (this.cancelling || this.running) return followUp
      if (this.followUp) {
        this.followUp = undefined
        return required
      }
      return followUp
    }
    if (this.interactions.pending) return failure(-32000, 'Waiting for user input')
    if (this.cancelling) return failure(-32000, 'Cancelling')
    const inject = steer || !!this.running
    const command = !steer && blocks.every(b => b.type === 'text') ? message.text.trim() : ''
    const { messageId } = message
    const sessionId = this.id
    let response: Response | Promise<Response> = { result: { messageId } }
    const showCommand = (output: string) => {
      if (this.v2) this.update(chunk('user_message_chunk', message.text, messageId))
      this.update(chunk('agent_message_chunk', output, randomUUID()))
      if (!this.v2) response = { result: { stopReason: 'end_turn' } }
    }

    // A browser round trip must not block the event reader behind this.sending.
    const server = /^\/mcp\s+login\s+(\S+)$/.exec(command)?.[1]
    if (server) {
      this.login = new AbortController()
      try {
        await this.account.authenticate()
        await login(this.host, sessionId, this.cwd, server, this.login.signal)
        showCommand('Signed in to ' + server)
        return response
      } finally {
        this.login = undefined
      }
    }

    const send = async () => {
      const clientInstanceId = await this.account.authenticate()
      if (command.startsWith('/') && command !== '/compact') {
        const output = await this.command(command, clientInstanceId)
        if (output !== undefined) return showCommand(output)
      }
      if (command === '/compact' && inject) throw new HostError('Session busy')
      this.commands.expand(message)
      const userContext = { userMessage: message }
      const action = inject ? { injectContextAction: {
        expectedRunId: this.running, injectionId: messageId, userContext
      } } : command === '/compact' ? { summarizeAction: {} } : { userMessageAction: userContext }
      const policy = inject ? undefined :
        await configurePermissions(this.host, sessionId, clientInstanceId, this.extra)
      if (command !== '/compact') this.own.add(messageId)
      const sent = await this.host.call('SendAction', {
        sessionId, clientInstanceId, action, requestedModel: this.models.requested,
        turnOptions: { clientSupportsInlineImages: true,
          systemPromptSpec: this.systemPrompt ? { append: this.systemPrompt } : undefined }
      })
      if (this.stream.signal.aborted) throw new HostError('Session disconnected')
      if (!sent.turnId) throw new HostError('Message not accepted')
      if (!inject) {
        this.interactions.policy = policy
      } else if (sent.deliveredAs?.endsWith('_QUEUE')) {
        try {
          const queued = await configurePermissions(this.host, sessionId, clientInstanceId,
            this.extra)
          if (!this.stream.signal.aborted) this.interactions.policy = queued
        } catch {
          this.interactions.policy = undefined
          console.error('cursor-acp: failed to configure permissions for queued turn')
        }
      }
      if (steer) {
        const delivery = sent.deliveredAs
        if (delivery?.endsWith('_STEERED') && sent.turnId === this.running) {
          // The event reader waits for sending. Register here, then let it read the receipt.
          response = new Promise(finish => {
            this.steers.set(messageId, { turnId: sent.turnId, finish })
          })
        } else if (delivery?.endsWith('_QUEUE')) {
          response = { result: { outcome: 'startedNewTurn' } }
        } else throw new HostError('Unexpected steering delivery')
      } else if (!this.v2) {
        response = new Promise(finish => { this.local = { turnId: sent.turnId, finish } })
      }
    }
    try {
      this.sending = send()
      await this.sending
    } catch (error) {
      this.own.delete(messageId)
      throw error
    } finally {
      this.sending = undefined
    }
    return response
  }

  private async command(text: string, clientId: string) {
    const name = text.split(/\s+/, 1)[0]
    const arg = text.slice(name.length).trim()
    switch (name) {
      case '/usage':
      case '/status': {
        const lines = [this.models.current.modelId, this.cwd, this.plan ? 'Plan' : 'Agent']
        if (this.context) lines.push('Context: ' + this.context.used + ' / ' + this.context.size)
        lines.push(await this.account.usage().catch(() => 'Account usage unavailable'))
        return lines.join('\n')
      }
      case '/skills': {
        const output = await this.commands.refresh(clientId, true)
        this.publishCommands()
        return output || 'No skills'
      }
      case '/plan':
        await this.select('mode', this.plan ? 'agent' : 'plan')
        return this.plan ? 'Plan mode' : 'Agent mode'
      case '/rename':
        if (!arg) throw new HostError('Expected /rename <title>', -32602)
        await this.host.call('SetSessionTitle', { sessionId: this.id, title: arg })
        return arg
      case '/mcp': return this.commands.mcp(arg)
      case '/compact': throw new HostError('Expected /compact', -32602)
      case '/goal':
      case '/logout':
      case '/review':
      case '/review-branch':
      case '/review-commit': throw new HostError('Unsupported command: ' + name, -32602)
    }
  }

  publishCommands() {
    this.update({ sessionUpdate: 'available_commands_update',
      availableCommands: this.commands.available })
  }

  async cancel() {
    if (this.login) return this.login.abort()
    await this.sending?.catch(() => {})
    const turnId = this.running ?? this.local?.turnId
    if (!turnId || this.cancelling) return
    this.cancelling = turnId
    try {
      const result = await this.host.call('InterruptTurn', {
        sessionId: this.id, turnId, initiatedBy: 1
      })
      if (!result.interrupted && this.cancelling === turnId) {
        throw new HostError('Turn was not interrupted')
      }
    } catch (error) {
      this.cancelling = undefined
      this.followUp?.(failure(-32000, 'Cancel failed'))
      this.followUp = undefined
      throw error
    }
  }

  close() {
    this.login?.abort()
    if (this.compactionId) this.compaction('interrupted')
    this.stream.abort()
    this.background.replace([])
    this.interactions.policy = undefined
    this.interactions.sync([])
    this.push.close()
    this.running = undefined
    this.own.clear()
    for (const steer of this.steers.values()) steer.finish(failure(-32000, 'Session disconnected'))
    this.steers.clear()
    this.cancelling = undefined
    this.local?.finish(failure(-32000, 'Session disconnected'))
    this.local = undefined
    this.followUp?.(failure(-32000, 'Session disconnected'))
    this.followUp = undefined
  }
}
