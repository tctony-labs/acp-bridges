import { randomUUID } from 'node:crypto'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import { Push } from '@tctony/acp-core/push'
import type { Rpc, Wire } from './connect'
import type { Host } from './host'
import { replay, textUpdate } from './history'
import { Interactions, toolUpdate } from './interactions'
import type { ModelConfig } from './models'

type Prompt = {
  turnId?: string
  finish: (result: Response) => void
  events: Wire[]
  cancel?: boolean
}

export class Session {
  private lifetime = new AbortController()
  private push: Push
  private interactions: Interactions
  private prompt?: Prompt
  private current?: string
  private cancelling?: string
  private steers = new Map<string, (delivered: boolean) => void>()
  private ownMessages = new Set<string>()

  constructor(
    private id: string,
    private client: Connection,
    private rpc: Rpc,
    private host: Host,
    forms: boolean,
    readonly config: ModelConfig
  ) {
    this.push = new Push(client, id)
    this.interactions = new Interactions(client, rpc, id, forms)
  }

  get busy() {
    return !!this.prompt || !!this.current
  }

  get closed() {
    return this.lifetime.signal.aborted
  }

  update(update: Wire) {
    void this.client.notify('session/update', { sessionId: this.id, update })
  }

  async open(history: boolean) {
    const sessionId = this.id
    const signal = this.lifetime.signal
    const attach = this.rpc.stream('AttachSession', {
      sessionId, clientInstanceId: this.host.clientInstanceId
    }, signal)
    const timer = setTimeout(() => this.close(), 15000)
    try {
      const first = await attach.next()
      if (first.done) throw new Error('Cursor closed the session')
      if (history && first.value.conversationState) {
        clearTimeout(timer)
        await replay(this.rpc, sessionId, first.value.conversationState, u => this.update(u))
      } else {
        this.event(first.value)
      }
    } finally {
      clearTimeout(timer)
    }
    const monitor = async () => {
      const feed = this.rpc.stream('WatchSessionInteractions', { sessionId }, signal)
      for await (const event of feed) {
        this.interactions.sync((event.snapshot ?? event.state)?.interactions ?? [])
      }
    }
    const read = async () => {
      for await (const event of attach) {
        // A local turn can start (even finish) before SendMessage returns its id.
        if (this.prompt && !this.prompt.turnId) this.prompt.events.push(event)
        else this.event(event)
      }
    }
    const disconnected = () => {
      if (this.closed) return
      console.error('cursor-acp: session stream closed, reload the session')
      this.close()
    }
    void read().then(disconnected, disconnected)
    void monitor().then(disconnected, disconnected)
  }

  private event(event: Wire) {
    if (event.turnStarted) this.current = event.turnStarted.turnId
    const local = this.prompt?.turnId && this.prompt.turnId === this.current
    const delta = event.interactionUpdate
    if (delta) {
      const receipt = delta.contextInjectionState
      if (receipt?.state && !receipt.state.queued) {
        this.steers.get(receipt.injectionId)?.(!!receipt.state.delivered)
      }
      const user = delta.userMessageAppended?.userMessage
      let update
      const own = user?.messageId ? this.ownMessages.has(user.messageId) : local
      if (user?.text && !own) {
        update = textUpdate('user', user.text)
      }
      if (delta.textDelta?.text) update = textUpdate('agent', delta.textDelta.text)
      if (delta.thinkingDelta?.text) update = textUpdate('thought', delta.thinkingDelta.text)
      if (delta.toolCallStarted) update = toolUpdate(delta.toolCallStarted, false)
      if (delta.toolCallCompleted) update = toolUpdate(delta.toolCallCompleted, true)
      if (update) {
        if (local) this.update(update)
        else this.push.append([update], true)
      }
    }
    const settled = event.turnSettled
    if (!settled) return
    if (settled.turnId === this.current) {
      this.current = undefined
      this.finishTurn()
    }
    if (settled.turnId === this.cancelling) this.cancelling = undefined
    if (this.prompt && settled.turnId === this.prompt.turnId) {
      const { finish } = this.prompt
      this.prompt = undefined
      if (settled.outcome === 'AGENT_HOST_TURN_OUTCOME_FAILED') {
        const error = settled.error
        if (error?.connectCode === 16 || error?.connectCode === 'Unauthenticated' ||
            (error?.kind === 'ActionRequiredError' && error.action === 'login')) {
          // This turn was already accepted and may have run tools.
          this.host.requestRefresh()
          finish(failure(-32000, 'Cursor login expired. Check the turn and retry after sign-in.'))
        } else {
          finish(failure(-32000, error?.title || 'Cursor turn failed'))
        }
      } else {
        const cancelled = settled.outcome === 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED'
        finish({ result: { stopReason: cancelled ? 'cancelled' : 'end_turn' } })
      }
    } else {
      this.push.append([], false)
    }
  }

  private finishTurn() {
    for (const finish of this.steers.values()) finish(false)
    this.steers.clear()
    this.ownMessages.clear()
  }

  private async steer(text: string): Promise<Response> {
    const turnId = this.current
    const idle = { result: { outcome: 'promptRequired' } }
    if (!turnId || this.cancelling) return idle

    const injectionId = randomUUID()
    const request = {
      sessionId: this.id,
      action: { injectContextAction: {
        injectionId, expectedRunId: turnId,
        userContext: { userMessage: { text, messageId: injectionId } }
      } }
    }
    // Delivery can arrive on AttachSession before SendAction returns.
    const delivered = new Promise<boolean>(resolve => this.steers.set(injectionId, resolve))
    this.ownMessages.add(injectionId)
    try {
      const reply = await this.host.withLogin(async () => {
        if (this.closed || this.current !== turnId || this.cancelling) return
        return this.rpc.call('SendAction', request)
      })
      if (!reply) return idle
      // Cursor can turn an injection into a new queued prompt. It already owns
      // that message, so the client must not send it again or interrupt this turn.
      if (reply.deliveredAs === 'AGENT_HOST_SEND_DELIVERY_QUEUE' &&
          reply.turnId && reply.turnId !== turnId) {
        console.error('cursor-acp: Cursor queued the follow-up as a separate turn')
        return { result: { outcome: 'startedNewTurn' } }
      }
      if (reply.turnId === turnId &&
          reply.deliveredAs === 'AGENT_HOST_SEND_DELIVERY_STEERED' && await delivered) {
        return { result: { outcome: 'injected' } }
      }
      console.error('cursor-acp: Cursor did not confirm delivery to the running turn')
      return { result: { outcome: 'failed' } }
    } finally {
      this.steers.delete(injectionId)
    }
  }

  async send(blocks: Wire[], steer = false): Promise<Response> {
    if (!steer && this.busy) return failure(-32000, 'Session busy')
    if (!Array.isArray(blocks) || blocks.some(b =>
      b?.type !== 'text' || typeof b.text !== 'string'
    )) return failure(-32602, 'Expected text content')
    const text = blocks.map(b => b.text).join('\n')
    if (!text.trim()) return failure(-32602, 'Empty prompt')
    if (steer) return this.steer(text)
    return new Promise(resolve => {
      const pending: Prompt = { finish: resolve, events: [] }
      this.prompt = pending
      const send = async () => {
        const requestedModel = this.config.requested
        const message = {
          sessionId: this.id, messageId: randomUUID(), text,
          modelId: requestedModel?.modelId, requestedModel
        }
        const reply = await this.host.withLogin(async () => {
          if (this.closed || pending.cancel) return
          return this.rpc.call('SendMessage', message)
        })
        if (!reply) {
          this.prompt = undefined
          for (const event of pending.events) this.event(event)
          resolve({ result: { stopReason: 'cancelled' } })
          return
        }
        if (!reply.turnId) throw new Error('Cursor returned no turn id')
        if (this.closed) return
        pending.turnId = reply.turnId
        this.ownMessages.add(message.messageId)
        for (const event of pending.events.splice(0)) this.event(event)
        if (pending.cancel && this.prompt === pending) await this.cancel()
      }
      void send().catch(error => {
        this.prompt = undefined
        for (const event of pending.events) this.event(event)
        resolve(failure(-32000, error.message))
      })
    })
  }

  async cancel() {
    if (this.prompt && !this.prompt.turnId) {
      this.prompt.cancel = true
      return
    }
    const turnId = this.prompt?.turnId ?? this.current
    if (!turnId || this.cancelling === turnId) return
    this.cancelling = turnId
    try {
      await this.rpc.call('InterruptTurn', { sessionId: this.id, turnId })
    } catch (error) {
      this.cancelling = undefined
      throw error
    }
  }

  close() {
    this.lifetime.abort()
    this.finishTurn()
    this.interactions.sync([])
    this.push.close()
    this.prompt?.finish(failure(-32000, 'Cursor session disconnected'))
    this.prompt = undefined
  }
}
