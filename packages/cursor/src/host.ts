import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { lstatSync, mkdirSync, readFileSync } from 'node:fs'
import { connect, type ClientHttp2Session } from 'node:http2'
import { createConnection } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export type Wire = Record<string, any>
export const home = resolve(process.env.GROK_HOME || join(homedir(), '.grok'))
export const directory = join(home, 'agent-host')
const leader = join(directory, 'cursor-acp.sock')
export const socket = leader + '.daemon'

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

export function leaderPid() {
  const control = lstatSync(leader, { throwIfNoEntry: false })
  if (control && (!control.isSocket() || control.uid !== process.getuid?.())) {
    throw new HostError('Invalid cursor-acp leader socket')
  }
  try {
    const pid = Number(readFileSync(join(directory, 'cursor-acp.lock'), 'utf8'))
    if (Number.isSafeInteger(pid) && pid > 1 && alive(pid)) return pid
  } catch {
    // There is no leader listening.
  }
}

export class HostError extends Error {
  constructor(message: string, readonly code = -32000, readonly upstreamMessage?: string) {
    super(message)
  }
}

export function errorText(value: unknown) {
  return typeof value === 'string' ? value.trim() : ''
}

function rpcError(method: string, error: Wire) {
  const message = errorText(error.message)
  if (error.code === 'unauthenticated' || /access token|signed out/i.test(message)) {
    return new HostError('Sign in with cursor-agent login and retry', -32002)
  }
  if (method === 'ShutdownDaemon' && error.code === 'failed_precondition') {
    return new HostError('agent-host refused shutdown. Check running tasks and pending questions')
  }
  const code = /^[a-z_]{1,30}$/.test(error.code) ? error.code : 'failed'
  // Keep raw authentication errors out of ACP and all upstream text out of CLI logs.
  const sensitive = method === 'UpdateDaemonAuth' || method === 'SignInMcpServer'
  return new HostError('agent-host ' + method + ' ' + code, -32000, sensitive ? undefined : message)
}

async function dial(socket: string) {
  const dir = lstatSync(dirname(socket))
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) {
    throw new HostError('Expected a private agent-host socket directory')
  }
  const file = lstatSync(socket)
  if (!file.isSocket() || file.uid !== process.getuid?.()) {
    throw new HostError('Expected an agent-host socket owned by this user')
  }
  const stream = createConnection(socket)
  await once(stream, 'connect')
  return stream
}

export function grokEnvironment() {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^(?:CMUXD?|GHOSTTY)_/.test(key) && key !== 'INSIDE_EMACS') env[key] = value
  }
  env.GROK_AGENT_HOST_SESSION_TITLER = 'daemon'
  return env
}

async function start(socket: string, signal: AbortSignal) {
  const dir = dirname(socket)
  mkdirSync(dir, { mode: 0o700, recursive: true })
  try {
    return await dial(socket)
  } catch (error) {
    if (!['ENOENT', 'ECONNREFUSED'].includes((error as NodeJS.ErrnoException).code!)) throw error
  }

  leaderPid()
  // Concurrent starters contend on Grok's own leader lock. All wait on the same RPC socket.
  const child = spawn('cursor-agent', [
    'agent', 'leader', '--no-exit-on-disconnect', '--relay-on-demand', '--leader-socket', leader
  ], {
    // Let the host own first-prompt titles and cancel generation on a manual rename.
    env: grokEnvironment(),
    detached: true, stdio: 'ignore', cwd: homedir()
  })
  let failed = false
  child.on('error', () => { failed = true })
  child.unref()
  for (let i = 0; i < 250; i++) {
    if (failed) throw new HostError('Could not start cursor-agent. Check PATH')
    if (child.exitCode != null || child.signalCode != null) {
      const pid = leaderPid()
      if (!pid || pid === child.pid) {
        throw new HostError('Cursor leader exited during startup. Check Grok configuration')
      }
    }
    await delay(80, undefined, { signal })
    try {
      const stream = await dial(socket)
      console.error('cursor-acp: shared agent-host ready')
      return stream
    } catch (error) {
      if (error instanceof HostError) throw error
    }
  }
  throw new HostError('Timed out starting agent-host')
}

export class Host {
  private connection?: ClientHttp2Session
  private opening?: Promise<Wire>
  private lifetime = new AbortController()

  constructor(private disconnected: () => void, private connected?: () => void) {}

  ready(launch = true) {
    return this.opening ??= this.open(launch).catch(error => {
      this.opening = undefined
      this.connection?.destroy()
      this.connection = undefined
      throw error
    })
  }

  private async open(launch: boolean) {
    const stream = await (launch ? start(socket, this.lifetime.signal) : dial(socket))
    if (this.lifetime.signal.aborted) {
      stream.destroy()
      throw new HostError('Closed')
    }
    const connection = connect('http://localhost', { createConnection: () => stream })
    this.connection = connection
    connection.on('error', () => connection.destroy())
    connection.on('close', () => {
      if (this.connection !== connection) return
      this.connection = undefined
      this.opening = undefined
      if (!this.lifetime.signal.aborted) this.disconnected()
    })
    const info = await this.call('GetDaemonInfo', {
      expectedApiSchemaRevision: '1', desiredLocalLoopEnabled: true
    })
    if (launch) this.connected?.()
    return info
  }

  private request(method: string, params: Wire, signal: AbortSignal, streaming: boolean) {
    const service = method === 'SetSessionPermissionMode' || method === 'SignInMcpServer'
      ? 'grok.agenthost.v1.GrokAgentHostService' : 'agent.v1.AgentHostService'
    if (!this.connection || this.connection.closed || this.connection.destroyed) {
      throw new HostError('agent-host disconnected')
    }
    const req = this.connection.request({
      ':path': '/' + service + '/' + method, ':method': 'POST',
      'content-type': streaming ? 'application/connect+json' : 'application/json',
      'connect-protocol-version': '1'
    }, { signal })
    const body = Buffer.from(JSON.stringify(params))
    if (streaming) {
      const header = Buffer.alloc(5)
      header.writeUInt32BE(body.length, 1)
      req.write(header)
    }
    req.end(body)
    return req
  }

  async call(method: string, params: Wire): Promise<Wire> {
    const req = this.request(method, params, AbortSignal.timeout(30000), false)
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    let response: Wire
    try {
      response = JSON.parse(Buffer.concat(chunks).toString())
    } catch {
      throw new HostError('agent-host ' + method + ' failed')
    }
    if (response.code) throw rpcError(method, response)
    return response
  }

  async *watch(method: string, params: Wire, signal: AbortSignal): AsyncGenerator<Wire> {
    const req = this.request(method, params, signal, true)
    let buffer = Buffer.alloc(0)
    for await (const bytes of req) {
      buffer = Buffer.concat([buffer, bytes])
      while (buffer.length >= 5) {
        const end = 5 + buffer.readUInt32BE(1)
        if (buffer.length < end) break
        const event = JSON.parse(buffer.toString('utf8', 5, end))
        if (buffer[0] === 2) throw rpcError(method, event.error ?? {})
        if (buffer[0]) throw new HostError('Invalid Connect envelope')
        buffer = buffer.subarray(end)
        yield event
      }
    }
    throw new HostError('agent-host stream closed')
  }

  close() {
    this.lifetime.abort()
    this.connection?.destroy()
  }
}
