import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { connectHost, RpcError, type Rpc, type Wire } from './connect'
import { browserLogin, checkLogin } from './login'

const root = join(homedir(), '.grok', 'agent-host-daemon')
const socket = join(root, 'daemon.sock')

function launch() {
  const bundle = 'Applications/Cursor.app/Contents/Resources/app'
  const userInstall = join(homedir(), bundle)
  const app = existsSync(userInstall) ? userInstall : join('/', bundle)
  const daemon = join(app, 'extensions/cursor-agent-host/dist',
    'agent-host-daemon/dist/bin/daemon.cjs')
  if (!existsSync(daemon)) throw new Error('Install Cursor for macOS to provide Agent Host')
  const cwd = join(root, 'daemon-cwd')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const child = spawn(process.execPath, [
    daemon, '--detached', '--local-loop', '--socket', socket,
    '--blobs-dir', root, '--agents-dir', root, '--trusted-workspaces', 'off',
    '--mcp-admin-allowlist', 'on', '--mcp-admin-tool-limits', 'on',
    '--sandbox-helper', join(app, 'resources/helpers/cursorsandbox')
  ], { cwd, detached: true, stdio: 'ignore' })
  child.on('error', () => console.error('cursor-acp: Agent Host launch failed'))
  child.unref()
  console.error('cursor-acp: starting Cursor Agent Host, pid %s', child.pid)
}

async function discover(signal: AbortSignal) {
  const deadline = Date.now() + 10000
  let started = false
  do {
    signal.throwIfAborted()
    try {
      return await connectHost(socket)
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ECONNREFUSED') throw error
    }
    if (!started) {
      launch()
      started = true
    }
    await delay(100, undefined, { signal })
  } while (Date.now() < deadline)
  throw new Error('Timed out starting Cursor Agent Host')
}

const permissions = {
  approvalMode: 'AGENT_EXEC_APPROVAL_MODE_ASK_EVERY_TIME',
  promptWorkspaceWrites: true
}

function callback(invocation: Wire) {
  if (invocation.permissionsPull) return { permissions: { permissions } }
  const store = invocation.agentHostAgentStore
  if (store?.skillRoots) {
    return { agentHostAgentStore: { skillRoots: { userHomeDirectory: homedir() } } }
  }
  if (store?.extraEnv) return { agentHostAgentStore: { extraEnv: {} } }
  if (invocation.agentHostPlugins?.snapshot) return { agentHostPlugins: { snapshot: {} } }
  return { error: { code: 'unimplemented', message: 'Unsupported Cursor client callback' } }
}

export class Host {
  readonly clientInstanceId = randomUUID()
  private lifetime = new AbortController()
  private rpc?: Rpc
  private refreshing?: Promise<Wire>

  constructor(private lost: () => void) {}

  async start() {
    const { signal } = this.lifetime
    const rpc = await discover(signal)
    this.rpc = rpc
    if (signal.aborted) rpc.session.destroy()
    const info = await rpc.call('GetDaemonInfo', {
      expectedApiSchemaRevision: '1', desiredLocalLoopEnabled: true
    })
    const clientInstanceId = this.clientInstanceId
    let ready!: () => void
    let fail!: (error: unknown) => void
    const opened = new Promise<void>((resolve, reject) => {
      ready = resolve
      fail = reject
    })
    const timer = setTimeout(() => fail(new Error('Cursor client channel timed out')), 10000)
    const watch = async () => {
      const feed = rpc.stream('OpenAgentHostSurfaceChannel', { clientInstanceId }, signal)
      for await (const event of feed) {
        ready()
        if (event.authRefresh) this.requestRefresh()
        if (event.invocation) {
          await rpc.call('RespondAgentHostSurfaceCallback', {
            clientInstanceId, callbackId: event.invocation.callbackId, ...callback(event.invocation)
          })
        }
      }
      throw new Error('Cursor client channel closed')
    }
    void watch().catch(error => {
      fail(error)
      if (!signal.aborted) {
        console.error('cursor-acp: disconnected from Cursor Agent Host')
        this.close()
        this.lost()
      }
    })
    await opened.finally(() => clearTimeout(timer))
    console.error('cursor-acp: connected to Cursor Agent Host, pid %s', info.processPid)
    try {
      return { rpc, models: await rpc.call('ListModels') }
    } catch (error) {
      if (!(error instanceof RpcError && error.needsLogin)) throw error
      return { rpc, models: await this.refresh() }
    }
  }

  private async updateLogin() {
    const { signal } = this.lifetime
    const endpoint = statSync(socket)
    if (!endpoint.isSocket() || endpoint.uid !== process.getuid?.()) {
      throw new Error('Expected a Cursor Agent Host socket owned by the current user')
    }
    const cached = await checkLogin(signal)
    if (cached) {
      const models = await this.verifyLogin(cached)
      if (models) return models
    }
    const models = await this.verifyLogin(await browserLogin(signal))
    if (!models) throw new Error('Cursor Agent Host rejected the new login')
    return models
  }

  private async verifyLogin(accessToken: string) {
    this.lifetime.signal.throwIfAborted()
    const rpc = this.rpc!
    try {
      const result = await rpc.call('UpdateDaemonAuth', {
        clientInstanceId: this.clientInstanceId, issuedAtMs: String(Date.now()), accessToken
      })
      if (!result.accepted) return
      const models = await rpc.call('ListModels', { refresh: true })
      console.error('cursor-acp: verified Cursor CLI login with Agent Host')
      return models
    } catch (error) {
      if (!(error instanceof RpcError && error.needsLogin)) throw error
    }
  }

  private refresh() {
    this.refreshing ??= this.updateLogin().finally(() => {
      this.refreshing = undefined
    })
    return this.refreshing
  }

  requestRefresh() {
    if (this.refreshing) return
    // Keep reading the surface channel during the CLI login check.
    void this.refresh().catch(error => {
      if (!this.lifetime.signal.aborted) console.error('cursor-acp: login failed:', error.message)
    })
  }

  async withLogin<T>(submit: () => Promise<T>): Promise<T> {
    if (this.refreshing) await this.refreshing
    try {
      return await submit()
    } catch (error) {
      if (!(error instanceof RpcError && error.needsLogin)) throw error
      await this.refresh()
      return submit()
    }
  }

  close() {
    this.lifetime.abort()
    this.rpc?.session.destroy()
  }
}
