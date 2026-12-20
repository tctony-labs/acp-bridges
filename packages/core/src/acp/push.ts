import { Connection } from './connection'

// A successful push is acknowledged only after session_push_end. Keep each turn
// until its reply so a Busy response can replay it without merging adjacent turns.
type Turn = { updates: object[]; sent: number; ended: boolean; id?: number; endSent?: boolean }

export class Push {
  private queue: Turn[] = []
  private retry?: NodeJS.Timeout
  private attempts = 0
  private disabled = false

  constructor(
    private client: Connection,
    private sessionId: string
  ) {}

  append(updates: object[], running: boolean) {
    if (this.disabled) return
    let turn = this.queue.at(-1)
    if (!turn || turn.ended) {
      if (!running && !updates.length) return
      turn = { updates: [], sent: 0, ended: false }
      this.queue.push(turn)
    }
    turn.updates.push(...updates)
    turn.ended = !running
    this.flush()
  }

  private flush() {
    const turn = this.queue[0]
    if (!turn || this.retry) return
    const sessionId = this.sessionId
    if (!turn.id) {
      turn.id = this.client.request('session/push', { sessionId }, (response) => {
        if ('error' in response) {
          if (response.error?.message !== 'Busy' || ++this.attempts > 10) {
            console.error('ACP push unavailable. Reload the session to recover its history.')
            this.disabled = true
            this.queue = []
            return
          }
          turn.id = undefined
          turn.sent = 0
          turn.endSent = false
          this.retry = setTimeout(
            () => {
              this.retry = undefined
              this.flush()
            },
            Math.min(150 * 2 ** (this.attempts - 1), 2000)
          )
          return
        }
        this.queue.shift()
        this.attempts = 0
        this.flush()
      })
    }
    while (turn.sent < turn.updates.length) {
      const update = turn.updates[turn.sent++]
      void this.client.notify('session/update', { sessionId, update })
    }
    if (turn.ended && !turn.endSent) {
      turn.endSent = true
      void this.client.notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'session_push_end' }
      })
    }
  }

  close() {
    clearTimeout(this.retry)
    const id = this.queue[0]?.id
    if (id) this.client.withdraw(id)
    this.queue = []
  }
}
