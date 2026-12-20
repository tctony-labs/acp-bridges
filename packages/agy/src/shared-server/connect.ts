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

async function post(
  endpoint: Endpoint,
  method: string,
  body: object,
  stream: boolean,
  signal: AbortSignal
) {
  const url =
    'http://127.0.0.1:' + endpoint.port + '/exa.language_server_pb.LanguageServerService/'
  const json = Buffer.from(JSON.stringify(body))
  const header = Buffer.alloc(5)
  header.writeUInt32BE(json.length, 1)
  const response = await fetch(url + method, {
    method: 'POST',
    redirect: 'error',
    headers: {
      'Content-Type': stream ? 'application/connect+json' : 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': endpoint.csrfToken
    },
    body: stream ? Buffer.concat([header, json]) : json,
    signal
  })
  if (!response.ok) {
    const error: Wire = await response.json().catch(() => ({}))
    const fallback = 'Shared server HTTP ' + response.status
    const message = typeof error?.message === 'string' ? error.message : fallback
    const code = response.status === 404 ? 'not_found' : error?.code || 'unknown'
    throw new RpcError(message.replaceAll(endpoint.csrfToken, '[redacted]'), code)
  }
  return response
}

export async function unary(
  endpoint: Endpoint,
  method: string,
  body: object,
  signal: AbortSignal
) {
  const response = await post(endpoint, method, body, false, signal)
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
  const response = await post(endpoint, method, body, true, signal)
  if (!response.body) throw new Error('Empty stream')
  let buffer = Buffer.alloc(0)
  for await (const chunk of response.body) {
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
