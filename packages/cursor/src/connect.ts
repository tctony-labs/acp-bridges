import { connect, type ClientHttp2Session } from 'node:http2'
import { connect as socket } from 'node:net'
import { once } from 'node:events'

// Connect JSON represents AgentHost protobuf oneofs by the selected field name.
export type Wire = Record<string, any>

export class RpcError extends Error {
  readonly needsLogin: boolean

  constructor(method: string, readonly code: string, message?: string) {
    super(`Cursor ${method} failed (${code})`)
    // The host also maps login failures to failed_precondition. Don't retain RPC details.
    this.needsLogin = code === 'unauthenticated' || code === '401' ||
      (code === 'failed_precondition' && (
        message === 'listing models needs an access token' ||
        /^the access token was rejected(:|$)/.test(message ?? '')
      ))
  }
}

export async function connectHost(path: string) {
  const session = connect('http://localhost', { createConnection: () => socket(path) })
  session.on('error', () => session.destroy())
  try {
    await once(session, 'connect', { signal: AbortSignal.timeout(3000) })
    return new Rpc(session)
  } catch (error) {
    session.destroy()
    throw error
  }
}

export class Rpc {
  constructor(readonly session: ClientHttp2Session) {}

  private async send(method: string, body: Wire, stream: boolean, signal: AbortSignal) {
    const req = this.session.request({
      ':method': 'POST',
      ':path': '/agent.v1.AgentHostService/' + method,
      'content-type': stream ? 'application/connect+json' : 'application/json',
      'connect-protocol-version': '1'
    }, { signal })
    // once() and the async reader propagate errors while reading. Aborting after
    // the last data frame can still emit AbortError before HTTP/2 closes the stream.
    req.on('error', () => {})
    const response = once(req, 'response')
    const data = Buffer.from(JSON.stringify(body))
    if (stream) {
      const header = Buffer.alloc(5)
      header.writeUInt32BE(data.length, 1)
      req.write(header)
    }
    req.end(data)
    const [headers] = await response
    if (headers[':status'] !== 200) {
      const error = await readJson(req).catch(() => ({} as Wire))
      throw new RpcError(method, error.code || String(headers[':status']), error.message)
    }
    return req
  }

  async call(method: string, body: Wire = {}) {
    const req = await this.send(method, body, false, AbortSignal.timeout(15000))
    return readJson(req)
  }

  async *stream(method: string, body: Wire, signal: AbortSignal): AsyncGenerator<Wire> {
    const req = await this.send(method, body, true, signal)
    let buffer = Buffer.alloc(0)
    for await (const part of req) {
      buffer = Buffer.concat([buffer, part])
      while (buffer.length >= 5) {
        const end = buffer.readUInt32BE(1) + 5
        if (buffer.length < end) break
        const flags = buffer[0]
        const value = JSON.parse(buffer.toString('utf8', 5, end))
        buffer = buffer.subarray(end)
        if (flags & 2) {
          if (value.error) throw new RpcError(method, value.error.code)
          return
        }
        yield value
      }
    }
    if (buffer.length) throw new Error('Truncated Cursor event')
  }
}

async function readJson(stream: AsyncIterable<Buffer>): Promise<Wire> {
  const parts = []
  for await (const part of stream) parts.push(part)
  return JSON.parse(Buffer.concat(parts).toString())
}
