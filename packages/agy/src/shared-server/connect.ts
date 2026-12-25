import { request, type IncomingMessage } from 'node:http'
import { json } from 'node:stream/consumers'
import { gunzipSync } from 'node:zlib'

// Connect JSON carries heterogeneous protobuf oneofs, including arbitrary tool fields.
export type Wire = Record<string, any>
export type Endpoint = { port: number; csrfToken: string; version?: string; pid?: number }

export class RpcError extends Error {
  constructor(
    message: string,
    readonly code: string
  ) {
    super(message)
  }
}

function rpcRequest(endpoint: Endpoint, method: string, stream: boolean) {
  const url =
    'http://127.0.0.1:' + endpoint.port + '/exa.language_server_pb.LanguageServerService/' + method
  const headers = {
    'Content-Type': stream ? 'application/connect+json' : 'application/json',
    'Connect-Protocol-Version': '1',
    'x-antigravity-csrf-token': endpoint.csrfToken
  }
  return { url, headers }
}

function httpError(endpoint: Endpoint, status: number, error: Wire) {
  const fallback = 'Shared server HTTP ' + status
  const message = typeof error?.message === 'string' ? error.message : fallback
  const code = status === 404 ? 'not_found' : error?.code || 'unknown'
  return new RpcError(message.replaceAll(endpoint.csrfToken, '[redacted]'), code)
}

export async function unary(
  endpoint: Endpoint,
  method: string,
  body: object,
  signal: AbortSignal
) {
  const { url, headers } = rpcRequest(endpoint, method, false)
  const response = await fetch(url, {
    method: 'POST', redirect: 'error', headers, body: JSON.stringify(body), signal
  })
  if (!response.ok) {
    throw httpError(endpoint, response.status, await response.json().catch(() => ({})))
  }
  const text = await response.text()
  const result: Wire = text ? JSON.parse(text) : {}
  if (!result || typeof result !== 'object') throw new Error('Invalid shared server response')
  return result
}

export async function* stream(
  endpoint: Endpoint,
  method: string,
  body: object,
  signal: AbortSignal
): AsyncGenerator<Wire> {
  const { url, headers } = rpcRequest(endpoint, method, true)
  const requestBody = Buffer.from(JSON.stringify(body))
  const header = Buffer.alloc(5)
  header.writeUInt32BE(requestBody.length, 1)

  // A quiet subscription can outlive fetch's five-minute body timeout.
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    const req = request(url, {
      method: 'POST', headers, signal, agent: false, timeout: 0
    }, resolve)
    req.on('error', reject)
    req.end(Buffer.concat([header, requestBody]))
  })
  const status = response.statusCode!
  if (status < 200 || status >= 300) {
    const error = await json(response).catch(() => ({}))
    throw httpError(endpoint, status, error as Wire)
  }

  let buffer = Buffer.alloc(0)
  for await (const chunk of response) {
    buffer = Buffer.concat([buffer, chunk])
    while (buffer.length >= 5) {
      const flags = buffer[0]
      const end = 5 + buffer.readUInt32BE(1)
      if (buffer.length < end) break
      const data = buffer.subarray(5, end)
      buffer = buffer.subarray(end)
      const payload = flags & 1 ? gunzipSync(data) : data
      const value = payload.length ? JSON.parse(payload.toString()) : {}
      if (flags & 2) {
        if (value.error) throw new RpcError('Stream error', value.error.code)
        return
      }
      yield value
    }
  }
  if (buffer.length) throw new Error('Truncated Connect frame')
}
