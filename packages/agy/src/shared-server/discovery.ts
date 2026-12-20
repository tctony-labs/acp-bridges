import { execFile } from 'node:child_process'
import { mkdirSync, readFileSync, readlinkSync, symlinkSync, unlinkSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'
import { type Endpoint, RpcError, stream, unary } from './connect'

const home = join(homedir(), '.gemini', 'antigravity-cli')
const timeout = Number(process.env.AGY_BRIDGE_START_TIMEOUT_MS) || 15000

function json(file: string) {
  try {
    return JSON.parse(readFileSync(join(home, file), 'utf8'))
  } catch {
    return {}
  }
}

function alive(pid: number) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

async function discover(signal: AbortSignal): Promise<Endpoint | undefined> {
  const candidate = json('daemon/cli-server.json')
  const port = Number(candidate?.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return
  if (typeof candidate.csrfToken !== 'string' || !candidate.csrfToken) return
  if (candidate.pid && (!Number.isInteger(candidate.pid) || !alive(candidate.pid))) return
  try {
    const probe = AbortSignal.any([signal, AbortSignal.timeout(2000)])
    await unary(candidate, 'GetServerConfiguration', {}, probe)
  } catch (error) {
    if (!(error instanceof RpcError && error.code === 'unimplemented')) return
  }
  return candidate
}

async function start(signal: AbortSignal) {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^CMUXD?_/.test(key)) env[key] = value
  }
  env.INSIDE_EMACS = 'agent-shell'
  env.CMUX_ANTIGRAVITY_HOOKS_DISABLED = '1'
  try {
    await promisify(execFile)('agy', ['remote-control', 'start'], { env, timeout, signal })
  } catch (error) {
    const timedOut = (error as { killed?: boolean }).killed
    throw new Error(
      timedOut ? 'Timed out running agy remote-control start' : 'agy remote-control start failed'
    )
  }
}

// A short-lived symlink publishes the startup owner's PID atomically across clients.
async function connect(signal: AbortSignal, quiet: boolean) {
  const existing = await discover(signal)
  if (existing) return existing
  const mode = json('settings.json')?.sharedServer
  if (mode === 'off' || mode === 'attach') {
    throw new Error('agy sharedServer is set to "' + mode + '" and no server is available')
  }

  mkdirSync(home, { recursive: true, mode: 0o700 })
  const lock = join(home, '.agy-acp-start')
  const deadline = Date.now() + timeout
  let owner = false
  try {
    while (Date.now() < deadline) {
      signal.throwIfAborted()
      if (!owner) {
        try {
          symlinkSync(String(process.pid), lock)
          owner = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
          try {
            const pid = Number(readlinkSync(lock))
            if (pid > 0 && !alive(pid)) unlinkSync(lock)
          } catch {
            // The other adapter may already have released the lock.
          }
        }
        if (owner) {
          const ready = await discover(signal)
          if (ready) return ready
          if (!quiet) console.error('agy-acp: starting official shared server')
          await start(signal)
        }
      }
      const found = await discover(signal)
      if (found) return found
      await delay(100, undefined, { signal })
    }
    throw new Error('Timed out waiting for agy shared server')
  } finally {
    if (owner) unlinkSync(lock)
  }
}

export class SharedServer {
  private endpoint?: Promise<Endpoint>
  private lifetime = new AbortController()
  readonly settings = json('settings.json')

  constructor(private options: { quiet?: boolean } = {}) {}

  ready() {
    return (this.endpoint ??= connect(this.lifetime.signal, !!this.options.quiet)
      .then((endpoint) => {
        if (!this.options.quiet) console.error('agy-acp: connected to official shared server')
        return endpoint
      })
      .catch((error) => {
        this.endpoint = undefined
        throw error
      }))
  }

  async call(method: string, body: object = {}, timeoutMs = 5000) {
    const current = this.ready()
    const endpoint = await current
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(timeoutMs)])
    try {
      return await unary(endpoint, method, body, signal)
    } catch (error) {
      if (!(error instanceof RpcError) || error.code === 'unauthenticated') {
        if (current === this.endpoint) this.endpoint = undefined
      }
      // A lost response does not tell us whether a write was committed.
      throw error
    }
  }

  async *subscribe(method: string, params: object, signal: AbortSignal) {
    const current = this.ready()
    const endpoint = await current
    try {
      yield* stream(endpoint, method, params, AbortSignal.any([signal, this.lifetime.signal]))
      throw new Error('Shared server stream closed')
    } finally {
      if (!signal.aborted && this.endpoint === current) this.endpoint = undefined
    }
  }

  close() {
    this.lifetime.abort()
  }
}
