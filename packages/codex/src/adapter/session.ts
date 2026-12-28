import { createHash, randomUUID } from 'node:crypto'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import { localImageLink } from '@tctony/acp-core/local-image'
import { BackgroundTasks, type BackgroundTask } from '@tctony/acp-core/background'
import { Push } from '@tctony/acp-core/push'
import { toolFrames } from '@tctony/acp-core/tools'
import type { AppServer, Wire } from '../app-server/client'
import { Commands, parseCommand } from './commands'
import { input, loadImages, savedImage, userContent } from './content'
import { Interactions, replies } from './interactions'
import { Options } from './options'
import type { AutoTitle } from './title'
import { toolProgress, toolUpdates } from './tools'
import { promptUsage } from './usage'

type Prompt = {
  finish: (response: Response) => void
  cancelled: boolean
}

const promptRequired = { result: { outcome: 'promptRequired', reason: 'noRunningTurn' } }

export class Session {
  private imageQueue?: Wire[]
  readonly background: BackgroundTasks
  private push: Push
  private deferring = false
  private forms: Interactions
  private own = new Set<string>()
  private keyed = new Map<string, Promise<Response>>()
  private insertions = new Map<string, Prompt['finish']>()
  private seen = new Set<string>()
  private toolTurns = new Map<string, string>()
  private text = new Map<string, string>()
  private turn?: string
  private usageBaseline?: Wire
  private turnUsage?: Wire
  private local?: Prompt
  private cancelling = false
  private pendingSteer?: Prompt['finish']
  private restoring = false
  private closed = false
  private terminalTimer?: NodeJS.Timeout
  private terminalRevision = 0

  constructor(
    readonly id: string,
    readonly options: Options,
    private client: Connection,
    private server: AppServer,
    private version: number,
    private pushEnabled: boolean,
    forms: boolean,
    private roots: string[],
    private commands: Commands,
    readonly resumeParams: Wire,
    readonly autoTitle?: AutoTitle
  ) {
    this.push = new Push(client, id)
    this.background = new BackgroundTasks(client, id, async task => {
      const result = await server.call('thread/backgroundTerminals/terminate', {
        threadId: id, processId: task.id
      })
      void this.refreshTerminals()
      return result.terminated === true
    })
    this.forms = new Interactions(id, client, server, forms, text => {
      void this.prompt([{ type: 'text', text }], true).then(response => {
        if ('error' in response) console.error('codex-acp: question answer not delivered')
      })
    })
  }

  update(update: Wire) {
    void this.client.notify('session/update', { sessionId: this.id, update })
  }

  private clearTerminals() {
    clearTimeout(this.terminalTimer)
    this.terminalRevision++
    this.background.replace([])
  }

  // The app-server list includes foreground exec calls. Only admit new entries
  // between turns. While the next turn runs, keep checking older tasks for exit.
  async refreshTerminals() {
    if (this.closed) return
    clearTimeout(this.terminalTimer)
    const revision = ++this.terminalRevision
    const tasks: BackgroundTask[] = []
    try {
      let cursor: string | undefined
      do {
        const page = await this.server.call('thread/backgroundTerminals/list', {
          threadId: this.id, cursor
        })
        if (revision !== this.terminalRevision) return
        for (const item of page.data) {
          if (!item.processId) continue
          if (this.turn && !this.background.current.some(task =>
            task.id === item.processId && task.toolCallId === item.itemId)) continue
          const name = item.command?.trim().split(/\s+/, 1)[0].split('/').pop()
          const title = name && /^[\w.+-]+$/.test(name) ? name : 'Shell'
          tasks.push({ id: item.processId, title, toolCallId: item.itemId, canStop: true })
        }
        cursor = page.nextCursor
      } while (cursor)
      this.background.replace(tasks)
    } catch {
      if (revision !== this.terminalRevision) return
      this.background.replace([])
      console.error('codex-acp: background terminal list unavailable')
    }
    if (this.background.current.length) {
      this.terminalTimer = setTimeout(() => void this.refreshTerminals(), 2000)
    }
  }

  async refreshCommands() {
    const availableCommands = await this.commands.available()
    if (!this.closed) this.update({ sessionUpdate: 'available_commands_update', availableCommands })
  }

  private append(updates: Wire[], running: boolean) {
    if (!this.deferring) return this.push.append(updates, running)
    setImmediate(() => {
      if (!this.closed) this.push.append(updates, running)
    })
  }

  private emit(update: Wire) {
    if (this.restoring || !this.pushEnabled) return this.update(update)
    // Tools can finish after an interrupted turn. Update the tool without
    // opening a push that has no remaining turn/completed to close it.
    if (!this.local && !this.turn) return this.update(update)
    // Agent Shell ignores user chunks while session/prompt is pending. End its
    // local response before opening the push, even when several events coalesce.
    if (this.local && update.sessionUpdate === 'user_message_chunk') {
      this.local.finish({ result: { stopReason: 'end_turn' } })
      this.local = undefined
      this.deferring = true
      setImmediate(() => { this.deferring = false })
    }
    if (this.local) this.update(update)
    else this.append([update], true)
  }

  private message(item: Wire, done: boolean, replay: boolean, turnId?: string) {
    const key = item.type + ':' + item.id
    if (this.seen.has(key)) return
    if (item.type === 'userMessage') {
      if (!item.content?.length) return
      this.seen.add(key)
      const values = replies(item)
      if (values) this.forms.accept(values)
      const own = this.own.has(item.clientId)
      // A submitting client already shows its own form. V2 still needs an
      // insertion acknowledgement even if we suppress the answer echo.
      const inserted = this.insertions.get(item.clientId)
      if (inserted) {
        this.insertions.delete(item.clientId)
        inserted({ result: { messageId: item.clientId } })
      }
      if (own && (this.version === 1 || values)) return
      const messageId = item.clientId || item.id
      if (values) {
        const text = values.map(v => '> ' + v.question + '\n\n' + v.answer).join('\n\n')
        this.chunk('user_message_chunk', messageId, text)
        return
      }
      for (const part of item.content) {
        const content = userContent(part)
        if (content) this.emit({ sessionUpdate: 'user_message_chunk', messageId, content })
      }
    } else if (item.type === 'agentMessage' || item.type === 'plan') {
      if (!done && !replay) return
      const prefix = this.text.get(item.id) || ''
      const text = item.text || ''
      if (text.length > prefix.length && text.startsWith(prefix)) {
        this.chunk('agent_message_chunk', item.id, text.slice(prefix.length))
        if (!done) this.text.set(item.id, text)
      }
      if (!done) return
      this.seen.add(key)
      this.text.delete(item.id)
      if (!replay && item.type === 'agentMessage') this.forms.ask(item)
    } else if (done && (item.type === 'exitedReviewMode' ||
        (item.type === 'contextCompaction' && !this.toolTurns.has(key)))) {
      // History and completion-only notifications have no active tool to update.
      this.seen.add(key)
      const text = item.type === 'exitedReviewMode' ? item.review : 'Context compacted.'
      this.chunk('agent_message_chunk', item.id, text)
    } else {
      this.tool(item, done, turnId)
    }
  }

  private tool(item: Wire, done: boolean, turnId = this.turn, late = false) {
    const key = item.type + ':' + item.id
    const owner = this.toolTurns.get(key)
    if (this.seen.has(key) || (owner && (!done || owner !== turnId))) return
    const first = !owner
    if (late && first) return
    const updates = toolUpdates(item, first, done, this.version)
    if (!updates.length) return
    if (done || item.type === 'imageView') {
      this.toolTurns.delete(key)
      this.seen.add(key)
    } else if (turnId) {
      this.toolTurns.set(key, turnId)
    }
    for (const update of updates.flatMap(record => toolFrames(record, this.restoring))) {
      if (late) this.update(update)
      else this.emit(update)
    }
  }

  private chunk(sessionUpdate: string, messageId: string, text: string) {
    if (text) this.emit({ sessionUpdate, messageId, content: { type: 'text', text } })
  }

  private restoreItems(turn: Wire, replay: boolean) {
    for (const item of turn.items ?? []) {
      if (item.type === 'userMessage' && item.clientId?.startsWith('acp-prompt-v1:')) {
        this.keyed.set(item.clientId, Promise.resolve({ result: { messageId: item.clientId } }))
      }
      if (replay) {
        const running = turn.status === 'inProgress' && item.status === 'inProgress'
        this.message(item, !running, true, turn.id)
      } else {
        const values = replies(item)
        if (values) this.forms.accept(values)
        this.seen.add(item.type + ':' + item.id)
      }
    }
  }

  restore(turns: Wire[], replay: boolean) {
    this.restoring = true
    // Resolve historical answers before opening any remaining forms.
    for (const turn of turns) {
      if (turn.status !== 'inProgress') this.seen.add('turn:' + turn.id)
      this.restoreItems(turn, replay)
    }
    const active = turns.findLast(turn => turn.status === 'inProgress')
    this.turn = active?.id
    this.restoring = false
    if (!active) return
    setImmediate(() => {
      if (this.closed || this.turn !== active.id) return
      this.restoreQuestions(active)
    })
  }

  private restoreQuestions(turn: Wire) {
    for (const item of turn.items ?? []) {
      if (item.type === 'agentMessage') this.forms.ask(item)
    }
  }

  suspend() {
    this.clearTerminals()
    this.commands.cancelLogin()
    this.forms.close()
    this.imageQueue = undefined
    this.failInsertions()
    this.finishCancellation('Session disconnected')
    if (this.local && !this.turn) {
      this.local.finish(failure(-32000, 'Session disconnected'))
      this.local = undefined
    }
    if (this.local) this.local.cancelled = false
  }

  async catchUp(turns: Wire[], queue: Wire[], signal: AbortSignal) {
    const missed = turns.filter(turn => !this.seen.has('turn:' + turn.id))
    const unseen = missed.map(turn => ({
      ...turn, items: (turn.items ?? []).filter((item: Wire) =>
        !this.seen.has(item.type + ':' + item.id))
    }))
    await loadImages(this.server, this.id, unseen)
    if (signal.aborted) return

    if (this.turn && !missed.some(turn => turn.id === this.turn)) {
      this.handleEvent({ method: 'turn/completed', params: { turn: {
        id: this.turn, status: 'failed', error: { message: 'Codex lost the active turn' }
      } } })
    }
    for (const turn of missed) {
      const active = turn.status === 'inProgress'
      if (this.turn !== turn.id) {
        this.handleEvent({ method: 'turn/started', params: { turn } })
      }
      this.restoreItems(turn, true)
      if (!active) this.handleEvent({ method: 'turn/completed', params: { turn } })
    }
    // Notifications can arrive before thread/resume returns the same turn.
    for (const frame of queue) {
      if (frame.method === 'turn/started' || frame.method === 'turn/completed') {
        const id = frame.params.turn.id
        if (this.seen.has('turn:' + id) || (frame.method === 'turn/started' && id === this.turn)) {
          continue
        }
      }
      this.event(frame)
    }
    const active = missed.find(turn => turn.id === this.turn)
    if (active) this.restoreQuestions(active)
    void this.refreshTerminals()
  }

  event(frame: Wire) {
    // Preserve event order while fetching a saved image.
    if (this.imageQueue) {
      this.imageQueue.push(frame)
      return
    }
    const { item, turnId } = frame.params ?? {}
    if (turnId && item?.type === 'userMessage' && !this.seen.has('userMessage:' + item.id) &&
        item.content?.some(savedImage)) {
      const queue: Wire[] = []
      this.imageQueue = queue
      void loadImages(this.server, this.id, [{ id: turnId, items: [item] }]).then(() => {
        if (this.closed || this.imageQueue !== queue) return
        this.imageQueue = undefined
        this.handleEvent(frame)
        for (const next of queue) this.event(next)
      })
      return
    }
    this.handleEvent(frame)
  }

  private handleEvent(frame: Wire) {
    const { method, params: p } = frame
    if (frame.id !== undefined) {
      this.forms.request(frame)
      return
    }
    // After interruption a command can finish during the next turn. Only
    // settle a previously announced tool, never restart the completed turn.
    if (p.turnId && this.seen.has('turn:' + p.turnId) && method.startsWith('item/')) {
      if (method === 'item/completed') this.tool(p.item, true, p.turnId, true)
      return
    }
    switch (method) {
      case 'mcpServer/oauthLogin/completed':
        this.commands.loginCompleted(p)
        break
      case 'serverRequest/resolved':
        this.forms.resolve(p.requestId)
        break
      case 'turn/started':
        this.turn = p.turn.id
        this.seen.delete('turn:' + p.turn.id)
        this.usageBaseline = this.commands.usage?.total
        this.turnUsage = undefined
        if (this.version === 2) {
          this.update({ sessionUpdate: 'state_update', state: 'running', background: [] })
        } else if (!this.local && this.pushEnabled) this.append([], true)
        if (this.local?.cancelled) void this.cancel()
        break
      case 'item/started':
      case 'item/completed':
        this.message(p.item, method === 'item/completed', false, p.turnId)
        break
      case 'item/commandExecution/outputDelta':
      case 'item/mcpToolCall/progress': {
        const kind = method === 'item/mcpToolCall/progress' ? 'mcpToolCall' : 'commandExecution'
        if (!this.seen.has(kind + ':' + p.itemId)) {
          this.emit(toolProgress(method, p, this.version))
        }
        break
      }
      case 'item/plan/delta':
      case 'item/agentMessage/delta': {
        const type = method === 'item/plan/delta' ? 'plan' : 'agentMessage'
        if (this.seen.has(type + ':' + p.itemId)) break
        this.text.set(p.itemId, (this.text.get(p.itemId) || '') + p.delta)
        this.chunk('agent_message_chunk', p.itemId, p.delta)
        break
      }
      case 'item/reasoning/textDelta':
      case 'item/reasoning/summaryTextDelta':
        this.chunk('agent_thought_chunk', p.itemId, p.delta)
        break
      case 'turn/plan/updated':
        this.emit({ sessionUpdate: 'plan', entries: p.plan.map((step: Wire) => ({
          content: step.step, priority: 'medium',
          status: step.status === 'inProgress' ? 'in_progress' : step.status
        })) })
        break
      case 'thread/tokenUsage/updated': {
        if (this.turn && p.turnId && p.turnId !== this.turn) break
        this.commands.usage = p.tokenUsage
        this.turnUsage = p.tokenUsage
        const used = p.tokenUsage.last?.totalTokens
        const size = p.tokenUsage.modelContextWindow
        if (used != null && size > 0) this.update({ sessionUpdate: 'usage_update', used, size })
        break
      }
      case 'thread/name/updated':
        this.autoTitle?.cancel()
        this.update({ sessionUpdate: 'session_info_update', title: p.threadName })
        break
      case 'turn/completed': {
        if (this.turn && p.turn.id !== this.turn) break
        // Interrupted or failed compactions may never send item/completed.
        const prefix = 'contextCompaction:'
        for (const [key, owner] of this.toolTurns) {
          if (owner !== p.turn.id || !key.startsWith(prefix)) continue
          this.tool({ type: 'contextCompaction', id: key.slice(prefix.length),
            status: 'failed', interrupted: p.turn.status === 'interrupted' }, true, owner)
        }
        this.seen.add('turn:' + p.turn.id)
        this.forms.withdrawQuestions()
        const stopReason = p.turn.status === 'interrupted' ? 'cancelled' : 'end_turn'
        const result = { stopReason, ...promptUsage(this.turnUsage, this.usageBaseline) }
        if (this.version === 2) {
          this.update({ sessionUpdate: 'state_update', state: 'idle', ...result, background: [] })
        }
        if (!this.local && this.pushEnabled) this.append([], false)
        if (this.version === 2) {
          this.failInsertions()
        } else {
          this.local?.finish(p.turn.error ? failure(-32000, p.turn.error.message) : { result })
        }
        this.local = undefined
        this.turn = undefined
        void this.refreshTerminals()
        this.finishCancellation()
        this.own.clear()
        break
      }
    }
  }

  steer(p: Wire): Promise<Response> {
    if (p._meta?.steering?.idleBehavior === 'promptRequired') {
      if (this.cancelling || this.local?.cancelled) {
        if (this.pendingSteer) return Promise.resolve(failure(-32000, 'Busy'))
        return new Promise(resolve => { this.pendingSteer = resolve })
      }
      if (!this.turn) return Promise.resolve(promptRequired)
    }
    return this.prompt(p.prompt, true, p.idempotencyKey)
  }

  private finishCancellation(error?: string) {
    this.cancelling = false
    const finish = this.pendingSteer
    this.pendingSteer = undefined
    if (!finish) return
    if (error) return finish(failure(-32000, error))
    // Agent Shell can only resubmit once it has received the original turn's end.
    setImmediate(() => finish(promptRequired))
  }

  prompt(blocks: Wire[], steer = false, key?: string): Promise<Response> {
    if (this.version !== 2 || key == null) return this.submit(blocks, steer, randomUUID())
    const digest = createHash('sha256').update(JSON.stringify([this.id, key])).digest('hex')
    const messageId = 'acp-prompt-v1:' + digest
    const existing = this.keyed.get(messageId)
    if (existing) return existing
    const pending = this.submit(blocks, steer, messageId)
    this.keyed.set(messageId, pending)
    void pending.then(result => {
      if ('error' in result) this.keyed.delete(messageId)
    }, () => this.keyed.delete(messageId))
    return pending
  }

  private failInsertions() {
    for (const finish of this.insertions.values()) {
      finish(failure(-32000, 'Message not inserted'))
    }
    this.insertions.clear()
  }

  private async submit(blocks: Wire[], steer: boolean, messageId: string): Promise<Response> {
    if (!Array.isArray(blocks) || !blocks.length) return failure(-32602, 'Invalid params')
    if (this.commands.loggingIn || this.cancelling || this.local?.cancelled ||
        (this.local && !((steer || this.version === 2) && this.turn))) {
      return failure(-32000, 'Busy')
    }
    const parts: Wire[] = []
    for (const block of blocks) {
      const linked = block?.type === 'resource_link' ? localImageLink(block) : undefined
      if (typeof linked === 'string') return failure(-32602, linked)
      const part = input(linked ?? block)
      if (!part) {
        return failure(-32602, 'Invalid content or unsupported attachment. ' +
          'Images require a PNG, JPEG, WebP or GIF MIME type and Base64 data.')
      }
      parts.push(part)
    }
    const command = steer ? undefined : parseCommand(blocks)
    if (command && this.turn) return failure(-32000, 'Busy')
    if (command && this.version === 2) {
      this.update({ sessionUpdate: 'user_message_chunk', messageId, content: blocks[0] })
    }
    if (command && !command.method) {
      const { name, arg, usage } = command
      try {
        if (name === 'rename' && !usage) this.autoTitle?.cancel()
        const text = usage ?? await this.commands.run(name, arg, this.options)
        if (name === 'plan' && !usage) {
          this.update({ sessionUpdate: 'config_option_update',
            configOptions: this.options.configOptions })
        }
        this.update({ sessionUpdate: 'agent_message_chunk', messageId: randomUUID(),
          content: { type: 'text', text } })
        return { result: this.version === 2 ? { messageId } : { stopReason: 'end_turn' } }
      } catch {
        console.error('codex-acp: command failed', name)
        return failure(-32000, 'Could not run /' + name)
      }
    }
    const skill = this.commands.skill(blocks[0])
    if (skill) parts.push(skill)
    const params = { threadId: this.id, input: parts, clientUserMessageId: messageId }
    let finish!: Prompt['finish']
    const pending = new Promise<Response>(resolve => { finish = resolve })
    if (!command) {
      if (this.version === 2) this.insertions.set(messageId, finish)
      this.own.add(messageId)
    }
    if (this.turn) {
      try {
        await this.server.call('turn/steer', { ...params, expectedTurnId: this.turn })
        if (this.version === 2) return pending
        // Agent Shell interrupts the running turn if steering lacks an outcome.
        if (steer) return { result: { outcome: 'injected' } }
        return { result: { stopReason: 'end_turn' } }
      } catch {
        this.insertions.delete(messageId)
        this.own.delete(messageId)
        return failure(-32000, 'Could not steer turn')
      }
    }
    const prompt: Prompt = { finish, cancelled: false }
    this.local = prompt
    const start = command
      ? this.server.call(command.method, { threadId: this.id, ...command.params })
      : this.server.call('turn/start', { ...params, ...this.options.turn(this.roots) })
    void start.then(({ turn }) => {
      if (!command && turn && !prompt.cancelled) this.autoTitle?.start(blocks, this.options)
      // Compaction only reports its turn ID in turn/started.
      if (this.local === prompt && turn) {
        this.turn = turn.id
        if (prompt.cancelled) void this.cancel()
      }
      if (command && this.version === 2) finish({ result: { messageId } })
    }).catch(() => {
      if (this.local === prompt) {
        this.local = undefined
        this.finishCancellation()
      }
      this.insertions.delete(messageId)
      this.own.delete(messageId)
      if (command) console.error('codex-acp: command failed', command.name)
      finish(failure(-32000, command ? 'Could not run /' + command.name : 'Could not start turn'))
    })
    return pending
  }

  async cancel() {
    if (this.commands.loggingIn) return this.commands.cancelLogin()
    if (this.local) this.local.cancelled = true
    if (!this.turn || this.cancelling) return
    this.cancelling = true
    const turnId = this.turn
    try {
      await this.server.call('turn/interrupt', { threadId: this.id, turnId })
    } catch {
      if (this.turn !== turnId) return
      if (this.local) this.local.cancelled = false
      this.finishCancellation('Could not cancel turn. Follow-up not sent.')
      console.error('codex-acp: interrupt failed')
    }
  }

  close() {
    this.commands.cancelLogin()
    this.closed = true
    this.clearTerminals()
    this.autoTitle?.cancel()
    this.failInsertions()
    this.finishCancellation('Session disconnected')
    this.forms.close()
    this.push.close()
    this.local?.finish(failure(-32000, 'Session disconnected'))
    this.local = undefined
  }
}
