export type Id = number | string
export type Params = Record<string, unknown>
export type Response = { result: unknown } | { error: { code: number; message: string } }
export type Send = (frame: object) => Promise<void>
export type Call = (method: string, params: Params) => Promise<Response>

export function failure(code: number, message: string) {
  return { error: { code, message } }
}

export class Connection {
  private next = 0
  private pending = new Map<Id, (response: Response) => void>()

  constructor(private send: Send) {}

  notify(method: string, params: object) {
    return this.send({ method, params })
  }

  request(method: string, params: object, reply: (response: Response) => void) {
    const id = ++this.next
    this.pending.set(id, reply)
    void this.send({ id, method, params })
    return id
  }

  withdraw(id: Id) {
    if (this.pending.delete(id)) void this.notify('$/cancel_request', { requestId: id })
  }

  async receive(line: string, call: Call) {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      return this.send({ id: null, ...failure(-32700, 'Parse error') })
    }

    if (!frame || typeof frame !== 'object' || Array.isArray(frame)) {
      return this.send({ id: null, ...failure(-32600, 'Invalid request') })
    }
    const { id, method, params = {} } = frame
    if (method === undefined && ('result' in frame || 'error' in frame)) {
      const reply = this.pending.get(id)
      this.pending.delete(id)
      reply?.(frame)
      return
    }
    if (
      typeof method !== 'string' ||
      frame.jsonrpc !== '2.0' ||
      (id !== undefined && typeof id !== 'number' && typeof id !== 'string')
    ) {
      return this.send({ id: null, ...failure(-32600, 'Invalid request') })
    }
    if (id === undefined && method !== 'session/cancel') return
    const response =
      !params || typeof params !== 'object' || Array.isArray(params)
        ? failure(-32602, 'Invalid request')
        : await call(method, params)
    if (id !== undefined) await this.send({ id, ...response })
  }
}
