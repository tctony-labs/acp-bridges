import { hash, randomUUID } from 'node:crypto'
import { setImmediate as yieldToClient, setTimeout as delay } from 'node:timers/promises'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import {
  backgroundCommandTitle, BackgroundTasks, type BackgroundTask
} from '@tctony/acp-core/background'
import { Push } from '@tctony/acp-core/push'
import { toolFrames } from '@tctony/acp-core/tools'
import type { Wire } from '../shared-server/connect'
import type { SharedServer } from '../shared-server/discovery'
import { Commands, mcpLogin, mcpStatus } from './commands'
import { buildModelCatalog } from './config'
import { createStepTracker } from './steps'
import { buildInteractionReply, buildInteractionRequest } from './interactions'
import { promptBlocksToMessage } from './turns'
import { uriToPath } from './tools'
import { readQuota, TurnUsage } from './usage'

type Interaction = { index: number; step: Wire; key: string; kind: string }
type Prompt = {
  finish: (result: Response) => void
  compact?: { from: number; status: 'pending' | 'done' | 'failed' }
  usage: TurnUsage
  started: boolean
  cancelled: boolean
}
type Cancellation = { confirmed?: boolean; followUp?: Prompt['finish'] }

function backgroundTitle(step: Wire) {
  const value = step.taskDetails.title
  const title = typeof value === 'string' ? value.trim() : ''
  const command = step.runCommand?.commandLine || step.runCommand?.proposedCommandLine
  const generic = /^(?:set|run command|command|shell|task|background task)$/i.test(title)
  const safe = title.length <= 100 && !/[\p{Cc}\p{Cf}=`$|;<>]|&&|(?:^|\s)--/u.test(title)
  const label = title.replace(/^Run\s+/i, '')
  const repeatsCommand = typeof command === 'string' && command.split('\n')
    .some(line => line.trim() === title || line.trim() === label)
  if (title && safe && !generic && !repeatsCommand) return title
  if (step.invokeSubagent || step.type === 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT') return 'Subagent'
  return backgroundCommandTitle(command) ?? 'Task'
}

export async function rename(
  server: SharedServer, cascadeId: string, value: unknown, session?: Session
) {
  const title = typeof value === 'string' && value.trim()
  if (!title) return failure(-32602, 'Missing title')
  await server.call('UpdateConversationAnnotations', {
    cascadeId, annotations: { title }, mergeAnnotations: true
  })
  session?.update({ sessionUpdate: 'session_info_update', title })
  return { result: { title } }
}

export class Session {
  private lifetime = new AbortController()
  readonly background: BackgroundTasks
  private push: Push
  private pending = new Map<string, number>()
  private detached = new Map<number, BackgroundTask>()
  private tracker
  private keyed = new Map<string, Promise<Response>>()
  private insertions = new Map<string, Prompt['finish']>()
  private foreground?: TurnUsage
  private state = 'idle'
  private onIdle?: () => void
  private turnFailed = false
  private v2Compact?: Prompt['compact']
  private trajectory = ''
  private length = 0
  private running = false
  private cancellation?: Cancellation
  private local?: Prompt
  private own = new Set<string>()
  private usage?: { used: number; size: number }
  private selection
  private commands = new Commands()
  private login?: AbortController

  constructor(
    readonly id: string,
    private client: Connection,
    private server: SharedServer,
    private catalog: ReturnType<typeof buildModelCatalog>,
    mode: string,
    private forms: boolean,
    private workspaceUris: string[],
    private v2: boolean
  ) {
    this.tracker = createStepTracker(v2, this.workspaceDir)
    this.push = new Push(client, id)
    this.background = new BackgroundTasks(client, id, async task => {
      // The cancel API takes a step index. Recheck it against the live server
      // list, which covers all conversations and can change on rewind.
      const { tasks = [] } = await server.call('ListBackgroundTasks')
      const entry = tasks.find((row: Wire) =>
        row.conversationId === id && row.task?.taskId === task.id)
      if (!entry || this.lifetime.signal.aborted) return false
      const index = entry.task.stepIndex ?? 0
      if (this.detached.get(index)?.id !== task.id) return false
      await server.call('CancelCascadeSteps', { cascadeId: id, stepIndices: [index] })
      return true
    })
    this.selection = { ...catalog.resolveInitialSelection(), mode }
  }

  private get workspaceDir() {
    return uriToPath(this.workspaceUris[0] || '') || undefined
  }

  get options() {
    return this.catalog.buildConfigOptions(this.selection, this.v2)
  }

  get busy() {
    return !!this.login || !!this.local || this.insertions.size > 0
  }

  update(update: object) {
    void this.client.notify('session/update', { sessionId: this.id, update })
  }

  configure(method: string, params: Wire) {
    const option =
      method === 'session/set_mode'
        ? 'mode'
        : method === 'session/set_model'
          ? 'model'
          : params.configId
    const value =
      method === 'session/set_mode'
        ? params.modeId
        : method === 'session/set_model'
          ? params.modelId
          : params.value
    const current = this.selection
    if (typeof value !== 'string') return failure(-32602, 'Expected a string value')
    if (option === 'model') {
      const resolved = this.catalog.resolveVariant(value, current.thoughtLevel)
      if (!resolved) return failure(-32602, 'Unknown model ID: ' + value)
      current.model = resolved.model
      current.thoughtLevel = resolved.thoughtLevel
    } else if (option === 'thought_level') {
      const levels = this.catalog.grouped[current.model]?.supportedThinkingLevels
      if (!levels?.some((level) => level.thinkingSuffix === value)) {
        return failure(-32602, 'Invalid thought_level: ' + value)
      }
      current.thoughtLevel = value
    } else if (option === 'mode') {
      if (!['auto', 'accept-edits', 'plan'].includes(value)) {
        return failure(-32602, 'Unknown mode: ' + value)
      }
      current.mode = value
    } else {
      return failure(-32602, 'Unknown config option: ' + option)
    }
    const configOptions = this.options
    this.update({ sessionUpdate: 'config_option_update', configOptions })
    return { result: { configOptions } }
  }

  private subscribe(fresh = false) {
    return this.server.subscribe(
      'StreamAgentStateUpdates',
      {
        conversationId: this.id,
        subscriberId: 'acp-bridge-' + randomUUID(),
        disableRehydration: fresh
      },
      this.lifetime.signal
    )
  }

  private plannerConfig() {
    const { model, thoughtLevel, mode } = this.selection
    const variant = this.catalog.resolveVariant(model, thoughtLevel)
    const plannerConfig: Wire = {}
    if (variant?.protoModel) plannerConfig.requestedModel = { model: variant.protoModel }
    if (mode === 'plan') plannerConfig.planExecuteConfig = {}
    return plannerConfig
  }

  private async refreshCommands() {
    try {
      const result = await this.server.call('GetSlashCommands', {
        workspaceUris: this.workspaceUris,
        cascadeConfig: { plannerConfig: this.plannerConfig() }
      }, 3000)
      this.commands.replace(result.commands ?? [])
      return true
    } catch {
      console.error('agy-acp: command discovery failed')
      return false
    }
  }

  get availableCommands() {
    return this.v2 ? this.commands.v2Commands : this.commands.available
  }

  private publishCommands() {
    this.update({
      sessionUpdate: 'available_commands_update',
      availableCommands: this.availableCommands
    })
  }

  async open(mode: 'new' | 'load' | 'resume') {
    const stream = this.subscribe(mode === 'new')
    const timer = setTimeout(() => this.lifetime.abort(), 5000)
    try {
      const { value } = await stream.next()
      if (!value?.update) throw new Error('Missing conversation snapshot')
      const snapshot = await this.apply(value.update, true, mode !== 'load')
      const { interactions, updates, entries } = snapshot
      if (mode !== 'new') {
        // Restore once on open. Reconnects must keep any unsent model change.
        for (let i = entries.length - 1; i >= 0; i--) {
          const { step } = entries[i]
          const config = step.userInput?.userConfig?.plannerConfig
          const model = config?.requestedModel?.model || config?.planModel
          if (!model) continue
          Object.assign(this.selection, this.catalog.resolveInitialSelection(model))
          break
        }
      }
      clearTimeout(timer)
      await this.refreshCommands()
      for (const update of updates) this.update(update)
      if (this.v2 && mode === 'load') this.update({ sessionUpdate: 'replay_complete' })
      if (snapshot.usage) this.update(snapshot.usage)
      if (this.v2 && mode !== 'new') this.reportState(interactions.length > 0, true)
      // History precedes the setup reply. Live requests only follow the reply.
      setImmediate(() => {
        if (this.lifetime.signal.aborted) return
        if (!this.v2) this.publishCommands()
        for (const interaction of interactions) this.ask(interaction)
        if (!this.v2 && this.running) this.push.append([], true)
        void this.watch(stream)
      })
    } finally {
      clearTimeout(timer)
    }
  }

  // v2 separates insertion from foreground completion, including work from other clients.
  private reportState(blocked: boolean, force = false) {
    const state = this.running ? blocked ? 'requires_action' : 'running' : 'idle'
    if (!force && state === this.state) return
    this.state = state
    const update: Wire = { sessionUpdate: 'state_update', state, background: [] }
    if (!this.running && this.foreground) {
      update.stopReason = this.cancellation?.confirmed ? 'cancelled' : 'end_turn'
      if (!this.cancellation?.confirmed) {
        if (this.turnFailed || this.v2Compact?.status === 'failed') {
          update.stopReason = 'error'
          const message = this.v2Compact ? 'Compaction failed' : 'Shared server turn failed'
          update.error = { code: -32603, message }
        } else if (this.v2Compact) {
          const text = this.v2Compact.status === 'done'
            ? 'Context compacted.'
            : 'No compaction confirmed.'
          this.update({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(),
            content: { type: 'text', text } })
        }
      }
      this.v2Compact = undefined
      update.usage = this.foreground.result()
      this.foreground = undefined
      this.turnFailed = false
    }
    this.update(update)
    if (!this.running) {
      if (this.cancellation?.confirmed) this.dropInsertions()
      this.finishCancellation()
      this.onIdle?.()
    }
  }

  private async watch(stream: AsyncGenerator<Wire>) {
    const { signal } = this.lifetime
    let backoff = 200
    let snapshot = false
    while (!signal.aborted) {
      try {
        for await (const message of stream) {
          if (!message.update) continue
          const wasRunning = this.running
          const { updates, interactions, usage } = await this.apply(message.update, snapshot, false)
          if (usage) updates.push(usage)
          if (signal.aborted) return
          snapshot = false
          backoff = 200
          if (this.v2) {
            const blocked = !!(interactions.length || this.pending.size)
            if (this.running) this.reportState(blocked)
            for (const update of updates) this.update(update)
            for (const interaction of interactions) this.ask(interaction)
            if (!this.running) this.reportState(false)
            continue
          }
          // Agent Shell suppresses user chunks during session/prompt. Remote Control
          // can insert a new user step before the server goes idle. Our own input
          // was already filtered by clientMessageId in apply().
          if (this.local) {
            const split = updates.findIndex(u => u.sessionUpdate === 'user_message_chunk')
            if (split >= 0) {
              for (const update of updates.splice(0, split)) this.update(update)
              this.finishPrompt(this.local)
              // Let the prompt reply enter the ordered stdio queue before session/push.
              await yieldToClient()
              if (signal.aborted) return
            }
          }
          // Tool results and usage can arrive after cancellation. The transition
          // to idle still belongs to the active push and must close it.
          const idleUpdates = !wasRunning && !this.running && updates.every(
            u => u.sessionUpdate === 'tool_call_update' || u.sessionUpdate === 'usage_update'
          )
          if (this.local || idleUpdates) {
            for (const update of updates) this.update(update)
          } else {
            this.push.append(updates, this.running)
          }
          for (const interaction of interactions) this.ask(interaction)
          if (this.local?.started && !this.running) {
            this.finishPrompt(this.local)
          }
          if (!this.local && !this.running) this.finishCancellation()
        }
      } catch {
        if (signal.aborted) return
        this.detached.clear()
        this.background.replace([])
        if (this.v2 && this.state !== 'unknown') {
          this.state = 'unknown'
          this.update({ sessionUpdate: 'state_update', state: 'unknown', background: [] })
        }
        console.error('agy-acp: subscription lost, reconnecting in %d ms', backoff)
        await delay(backoff, undefined, { signal }).catch(() => {})
        backoff = Math.min(backoff * 2, 3000)
        stream = this.subscribe()
        snapshot = true
      }
    }
  }

  private finishPrompt(prompt: Prompt) {
    const stopReason = prompt.cancelled ? 'cancelled' : 'end_turn'
    this.local = undefined
    if (!prompt.cancelled && prompt.compact) {
      if (prompt.compact.status === 'failed') {
        return prompt.finish(failure(-32000, 'Compaction failed'))
      }
      const text = prompt.compact.status === 'done'
        ? 'Context compacted.'
        : 'No compaction confirmed.'
      this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
    }
    prompt.finish({ result: { stopReason, usage: prompt.usage.result() } })
  }

  private async apply(update: Wire, snapshot: boolean, seedOnly: boolean) {
    const trajectory = update.trajectoryId
    if (trajectory && this.trajectory && this.trajectory !== trajectory) {
      this.withdrawAll()
      this.tracker = createStepTracker(this.v2, this.workspaceDir)
      this.detached.clear()
      this.length = 0
    }
    if (trajectory) this.trajectory = trajectory
    if (update.status) {
      this.running = update.status !== 'CASCADE_RUN_STATUS_IDLE'
      if (update.status === 'CASCADE_RUN_STATUS_CANCELING') {
        this.cancellation ??= {}
        this.cancellation.confirmed = true
        if (this.local) this.local.cancelled = true
      }
      if (this.running && this.local) this.local.started = true
    }

    const batch = update.mainTrajectoryUpdate?.stepsUpdate
    const steps: Wire[] = batch?.steps ?? []
    let entries = steps.map((step, i) => ({ step, index: Number(batch.indices?.[i] ?? i) }))
    entries.sort((a, b) => a.index - b.index)
    const total = batch?.totalLength ?? (entries.at(-1)?.index ?? -1) + 1
    // A delta can update an old step and skip a new user step before the reply.
    // Check the entire new range. Reconnect snapshots must cover the full history.
    const offset = snapshot ? 0 : this.length
    let next = offset
    for (const { index } of entries) {
      if (index === next) next++
    }
    if (next < total) {
      const full = await this.server.call('GetCascadeTrajectorySteps', {
        cascadeId: this.id,
        stepOffset: offset,
        disableRehydration: false
      })
      if (!Array.isArray(full.steps) || offset + full.steps.length < total) {
        throw new Error('Incomplete conversation history')
      }
      entries = entries.filter(entry => entry.index < offset)
      full.steps.forEach((step: Wire, i: number) => entries.push({ step, index: offset + i }))
    }

    if (this.v2 && this.running && !this.foreground) {
      // Joining a running session brings older turns in the same snapshot.
      const from = snapshot ? entries.findLast(entry => entry.step.userInput)?.index : this.length
      this.foreground = new TurnUsage(from ?? total)
    }
    const updates: Wire[] = []
    const interactions: Interaction[] = []
    if (snapshot) this.detached.clear()
    const waiting = new Set<string>()
    for (const { step, index } of entries) {
      const task = step.taskDetails
      const detached = this.detached.has(index) || !!task?.movedToBackgroundAt
      if (task?.id && task.movedToBackgroundAt && step.status === 'CORTEX_STEP_STATUS_RUNNING') {
        this.detached.set(index, {
          id: task.id, title: backgroundTitle(step),
          toolCallId: step.metadata?.toolCall?.id || 'step-' + index, canStop: true
        })
      } else {
        this.detached.delete(index)
      }
      this.local?.usage.record(index, step.metadata?.modelUsage)
      const messageId = step.userInput?.clientMessageId
      const own = this.own.has(messageId)
      if (this.v2) {
        this.foreground?.record(index, step.metadata?.modelUsage)
        if (this.foreground && !snapshot && step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') {
          this.turnFailed = true
        }
        // Recover deterministic client IDs from retained history, even without replay.
        if (messageId && !this.keyed.has(messageId)) {
          this.keyed.set(messageId, Promise.resolve({ result: { messageId } }))
        }
        const finish = this.insertions.get(messageId)
        if (finish) {
          this.insertions.delete(messageId)
          finish({ result: { messageId } })
        }
      }
      const compact = this.local?.compact ?? this.v2Compact
      if (compact && index >= compact.from) {
        if (step.type === 'CORTEX_STEP_TYPE_CHECKPOINT') {
          if (step.status === 'CORTEX_STEP_STATUS_DONE') compact.status = 'done'
          if (step.status === 'CORTEX_STEP_STATUS_ERROR') compact.status = 'failed'
        }
        if (step.type === 'CORTEX_STEP_TYPE_ERROR_MESSAGE') compact.status = 'failed'
      }
      if (!detached && this.local && (own || index >= (compact?.from ?? this.length))) {
        this.local.started = true
        if (
          ['CORTEX_STEP_STATUS_CANCELED', 'CORTEX_STEP_STATUS_INTERRUPTED'].includes(step.status)
        ) {
          this.local.cancelled = true
        }
      }
      const diff = this.tracker.diffStep(index, step, own, seedOnly)
      for (const record of diff.updates) updates.push(...toolFrames(record, snapshot))
      if (diff.interactionResolved) this.withdraw(diff.interactionResolved.key)
      if (diff.interactionNeeded) interactions.push(diff.interactionNeeded)
      if (step.status === 'CORTEX_STEP_STATUS_WAITING') waiting.add(String(index))
    }
    this.background.replace([...this.detached.values()])
    if (!this.running) updates.push(...this.tracker.interruptCheckpoints())
    if (snapshot && batch && total === entries.length) {
      for (const key of this.pending.keys()) {
        if (!waiting.has(key.split(':')[0])) this.withdraw(key)
      }
    }
    this.length = Math.max(this.length, total)
    const usage = this.tracker.diffUsage(update.contextWindowUsage)
    if (usage) this.usage = usage
    return { updates, interactions, entries, usage }
  }

  private ask({ key, step, index, kind }: Interaction) {
    const request = buildInteractionRequest(this.id, step, index, this.v2, this.workspaceDir)
    const label = /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(kind) ? kind : 'requestedInteraction'
    if (!request || (request.method === 'elicitation/create' && !this.forms)) {
      console.error('agy-acp: unsupported interaction (%s) at step %d', label, index)
      return
    }
    const id = this.client.request(request.method, request.params, async response => {
      if ('error' in response) {
        this.pending.delete(key)
        console.error('agy-acp: client could not handle interaction (%s)', label)
        return
      }
      const result = response.result as Wire
      let interaction
      if (request.answerUrl) {
        const action = await request.answerUrl(result ?? {})
        if (this.pending.get(key) !== id) return
        if (action) {
          interaction = { trajectoryId: this.trajectory, stepIndex: index, elicitation: { action } }
        }
      } else {
        interaction = buildInteractionReply(step, index, this.trajectory, result,
          request.params.options)
      }
      this.pending.delete(key)
      if (!interaction) {
        console.error('agy-acp: invalid interaction reply ignored (%s)', label)
        return
      }
      const tracker = this.tracker
      void this.server
        .call('HandleCascadeUserInteraction', {
          cascadeId: this.id,
          interaction
        })
        .catch(() => {
          if (this.lifetime.signal.aborted || tracker !== this.tracker) return
          if (request.method === 'elicitation/create') tracker.retryQuestion(index, key)
          console.error('agy-acp: interaction rejected or resolved (%s)', label)
        })
    })
    this.pending.set(key, id)
  }

  private withdraw(key: string) {
    const id = this.pending.get(key)
    if (id === undefined) return
    this.pending.delete(key)
    this.client.withdraw(id)
  }

  private withdrawAll() {
    for (const key of this.pending.keys()) this.withdraw(key)
  }

  private async status() {
    const { model, thoughtLevel, mode } = this.selection
    const details = [
      'Model: ' + (model || 'unavailable') + (thoughtLevel ? ' (' + thoughtLevel + ')' : ''),
      'Mode: ' + mode,
      ...this.workspaceUris.map(uri => 'Directory: ' + uriToPath(uri)),
      'Session: ' + this.id
    ]
    return details.join('  \n') + '\n\n' + await readQuota(this.server, this.usage)
  }

  async prompt(blocks: Wire[], steer: boolean, key?: unknown): Promise<Response> {
    if (!this.v2 || key == null) return this.submit(blocks, steer, randomUUID())
    if (typeof key !== 'string' || !key || [...key].length > 255) {
      return failure(-32602, 'Invalid idempotencyKey')
    }

    // Keep the UUID shape used by Shared Server clients and never send the raw key.
    const digest = hash('sha256', JSON.stringify([this.id, key]))
    const id = [digest.slice(0, 8), digest.slice(8, 12), '8' + digest.slice(13, 16),
      'a' + digest.slice(17, 20), digest.slice(20, 32)].join('-')
    const existing = this.keyed.get(id)
    if (existing) return existing
    const pending = this.submit(blocks, steer, id)
    this.keyed.set(id, pending)
    try {
      const response = await pending
      if ('error' in response) this.keyed.delete(id)
      return response
    } catch (error) {
      this.keyed.delete(id)
      throw error
    }
  }

  private async submit(blocks: Wire[], steer: boolean, clientMessageId: string): Promise<Response> {
    if (this.login || (!steer && !this.v2 && (this.local || this.running))) {
      return failure(-32000, 'Session busy')
    }
    if (!Array.isArray(blocks)) return failure(-32602, 'Empty prompt')
    if (this.v2 && blocks.some(b => !['text', 'image', 'resource', 'resource_link']
      .includes(b?.type))) return failure(-32602, 'Unsupported prompt content')
    const message = promptBlocksToMessage(blocks)
    if (message.error !== undefined) return failure(-32602, message.error)
    const { items, media, plainText } = message
    if (!items.length && !media.length) return failure(-32602, 'Empty prompt')
    if (steer && this.cancellation) {
      const cancellation = this.cancellation
      if (cancellation.followUp) return failure(-32000, 'Busy')
      return new Promise(resolve => { cancellation.followUp = resolve })
    }
    if (steer && !this.running) {
      return { result: { outcome: 'promptRequired' } }
    }
    const command = !steer && blocks.every(b => b?.type === 'text') && plainText.trim()
    const match = command && /^\/(usage|status|skills|rename|mcp)(?:\s+([\s\S]+))?$/.exec(command)
    if (match) {
      const [, name, arg] = match
      let text: string
      if (name === 'rename') {
        const reply = await rename(this.server, this.id, arg, this)
        if ('error' in reply) return reply
        text = 'Session renamed to ' + reply.result.title
      } else if (name === 'mcp') {
        const serverName = arg && /^login\s+(\S+)$/.exec(arg)?.[1]
        if (serverName) {
          if (this.running || this.busy) return failure(-32000, 'Session busy')
          this.login = new AbortController()
          try {
            text = await mcpLogin(this.server, serverName, this.login.signal)
          } finally {
            this.login = undefined
          }
        } else {
          if (arg && arg !== 'reconnect') {
            return failure(-32602, 'Usage: /mcp [login <name> | reconnect]')
          }
          text = await mcpStatus(this.server, arg === 'reconnect')
        }
      } else if (arg) {
        return failure(-32602, 'This command takes no arguments')
      } else if (name === 'skills') {
        if (!(await this.refreshCommands())) return failure(-32000, 'Could not refresh skills')
        this.publishCommands()
        text = this.commands.listSkills()
      } else {
        text = await this.status()
      }
      if (this.v2) {
        this.update({ sessionUpdate: 'user_message_chunk', messageId: clientMessageId,
          content: { type: 'text', text: plainText } })
        this.update({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(),
          content: { type: 'text', text } })
        return { result: { messageId: clientMessageId } }
      }
      this.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
      return { result: { stopReason: 'end_turn' } }
    }

    const prepared = this.commands.prepare(items, blocks[0])
    if (prepared.error) return failure(-32000, prepared.error)
    if (prepared.compact && (steer || media.length || this.running || this.busy)) {
      return failure(-32602, 'Send /compact as a separate text prompt')
    }
    const plannerConfig = this.plannerConfig()
    if (!this.v2) this.own.add(clientMessageId)
    const body: Wire = { cascadeId: this.id, items: prepared.items, clientMessageId }
    if (media.length) body.media = media
    if (Object.keys(plannerConfig).length) body.cascadeConfig = { plannerConfig }
    if (steer || this.running || this.insertions.size) {
      body.deliveryStrategy = 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION'
    }
    const sent = this.server.call('SendUserCascadeMessage', body, 30000)
    if (steer) {
      // Acknowledge delivery separately. The original prompt still owns the turn.
      await sent
      return { result: { outcome: 'injected' } }
    }
    if (this.v2) {
      // A successful send may mean queued. Only a user step proves insertion.
      return new Promise<Response>((finish, reject) => {
        if (prepared.compact) this.v2Compact = { from: this.length, status: 'pending' }
        this.insertions.set(clientMessageId, finish)
        void sent.catch(error => {
          if (!this.insertions.delete(clientMessageId)) return
          if (prepared.compact) this.v2Compact = undefined
          reject(error)
        })
      })
    }
    return new Promise<Response>((finish, reject) => {
      const prompt: Prompt = {
        finish, started: false, cancelled: false, usage: new TurnUsage(this.length)
      }
      if (prepared.compact) prompt.compact = { from: this.length, status: 'pending' }
      this.local = prompt
      void sent.catch((error) => {
        if (this.local === prompt) {
          this.local = undefined
          this.finishCancellation('Could not start turn. Follow-up not sent.')
        }
        reject(error)
      })
    })
  }

  private finishCancellation(error?: string) {
    const finish = this.cancellation?.followUp
    this.cancellation = undefined
    if (!finish) return
    if (error) return finish(failure(-32000, error))
    // Agent Shell can resubmit only after it receives the original prompt's reply.
    setImmediate(() => finish({ result: { outcome: 'promptRequired' } }))
  }

  private dropInsertions() {
    for (const finish of this.insertions.values()) finish(failure(-32800, 'Request cancelled'))
    this.insertions.clear()
    this.v2Compact = undefined
  }

  async cancel() {
    if (this.login) return this.login.abort()
    if (this.cancellation || (!this.busy && !this.running)) return
    const cancellation: Cancellation = {}
    this.cancellation = cancellation
    try {
      await this.server.call('CancelCascadeInvocation', { cascadeId: this.id })
      if (this.cancellation === cancellation) {
        cancellation.confirmed = true
        if (this.local) this.local.cancelled = true
        this.dropInsertions()
        if (!this.running && !this.local) this.finishCancellation()
      }
    } catch {
      if (this.cancellation !== cancellation || cancellation.confirmed) return
      this.finishCancellation('Could not cancel turn. Follow-up not sent.')
      console.error('agy-acp: cancellation failed')
      if (this.v2) throw new Error('Cancellation failed')
    }
  }

  // Only explicit v2 close stops foreground work. Disconnect just detaches the client.
  async stopForeground() {
    await this.cancel()
    if (!this.running) return
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Still waiting for idle')), 5000)
      this.onIdle = () => {
        clearTimeout(timer)
        resolve()
      }
    }).finally(() => { this.onIdle = undefined })
  }

  close() {
    this.login?.abort()
    this.lifetime.abort()
    this.dropInsertions()
    this.finishCancellation('Session closed. Follow-up not sent.')
    this.withdrawAll()
    this.push.close()
    this.local?.finish({ result: { stopReason: 'cancelled' } })
    this.local = undefined
  }
}
