import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import { stdio } from '@tctony/acp-core/stdio'
import { version } from '../package.json'
import { RpcError, type Rpc, type Wire } from './connect'
import { Host } from './host'
import { ModelConfig, validInitialOptions } from './models'
import { Session } from './session'

if (process.argv.length > 2) {
  if (process.argv.length === 3 && process.argv[2] === '--version') {
    console.log(version)
    process.exit(0)
  }
  console.error('Usage: cursor-acp [--version]')
  process.exit(1)
}

const { input, send } = stdio()
const client = new Connection(send)
const sessions = new Map<string, Session>()
const loading = new Set<string>()
let rpc: Rpc | undefined
let forms = false
let models: Wire = {}

function disconnect() {
  for (const session of sessions.values()) session.close()
  sessions.clear()
  rpc = undefined
}

let host: Host | undefined

async function call(method: string, p: Wire): Promise<Response> {
  if (method === 'initialize') {
    if (host) return failure(-32600, 'Already initialized')
    forms = !!p.clientCapabilities?.elicitation?.form
    host = new Host(disconnect)
    try {
      const connection = await host.start()
      models = connection.models
      rpc = connection.rpc
    } catch (error) {
      host.close()
      host = undefined
      throw error
    }
    return { result: {
      protocolVersion: 1,
      _meta: { steering: { supported: true } },
      agentInfo: { name: '@tctony/cursor-acp', title: 'Cursor', version },
      agentCapabilities: {
        loadSession: true, sessionCapabilities: { list: {}, resume: {}, title: {}, options: {} }
      },
      authMethods: []
    } }
  }
  if (!rpc || !host) return failure(-32000, 'Initialize first')
  if (p.cwd !== undefined && (typeof p.cwd !== 'string' || !isAbsolute(p.cwd))) {
    return failure(-32602, 'Expected an absolute working directory')
  }
  if (p.mcpServers?.length) return failure(-32602, 'Unsupported shared server MCP overrides')
  if (method === 'session/list') {
    const filter = p.cwd ? { workspacePathsFilter: [p.cwd] } : { allWorkspaces: true }
    const reply = await rpc.call('ListSessions', { local: {}, ...filter })
    const items = (reply.sessions ?? []).map((s: Wire) => ({
      sessionId: s.sessionId, title: s.title, updatedAt: s.updatedAt,
      cwd: s.workspace?.workspacePaths?.[0] || p.cwd || ''
    }))
    return { result: { sessions: items } }
  }
  if (method === 'session/options') {
    const { sessionId } = p
    if (!p.cwd || (sessionId !== undefined && (!sessionId || typeof sessionId !== 'string'))) {
      return failure(-32602, 'Invalid session options')
    }
    const config = new ModelConfig(rpc, models)
    const found = await config.setup(sessionId, [], sessions.get(sessionId)?.config)
    if (!found) return failure(-32002, 'Session not found')
    return { result: { configOptions: config.configOptions } }
  }
  const create = method === 'session/new'
  if (create && p.sessionId !== undefined) return failure(-32602, 'Unexpected sessionId')
  const sessionId = create ? randomUUID() : p.sessionId
  if (!sessionId || typeof sessionId !== 'string') return failure(-32602, 'Missing sessionId')
  const session = sessions.get(sessionId)
  if (loading.has(sessionId)) return failure(-32000, 'Session busy')
  if (create || method === 'session/load' || method === 'session/resume') {
    if (!p.cwd) return failure(-32602, 'Missing working directory')
    if (p.configOptions !== undefined && !validInitialOptions(p.configOptions)) {
      return failure(-32602, 'Invalid initial config options')
    }
    if (session?.busy) return failure(-32000, 'Session busy')
    loading.add(sessionId)
    const connection = rpc
    const config = new ModelConfig(connection, models)
    const next = new Session(sessionId, client, connection, host, forms, config)
    try {
      await config.setup(create ? undefined : sessionId, p.configOptions, session?.config)
      if (create) {
        // A workspace session uses the daemon's active account.
        // clientInstanceId identifies our callbacks, not a separate login.
        await host.withLogin(() => connection.call('CreateSession', {
          sessionId, local: {}, sessionOptions: { workspacePaths: [p.cwd] }
        }))
      }
      await next.open(method === 'session/load')
      session?.close()
      sessions.set(sessionId, next)
      return { result: { ...(create && { sessionId }), configOptions: config.configOptions } }
    } catch (error) {
      next.close()
      throw error
    } finally {
      loading.delete(sessionId)
    }
  }
  if (!session || session.closed) return failure(-32002, 'Session unavailable')
  switch (method) {
    case 'session/prompt':
    case '_session/steering':
      return session.send(p.prompt, method === '_session/steering')
    case 'session/cancel':
      await session.cancel()
      break
    case 'session/close':
      session.close()
      sessions.delete(sessionId)
      break
    case 'session/set_title': {
      const title = typeof p.title === 'string' && p.title.trim()
      if (!title) return failure(-32602, 'Missing title')
      await rpc.call('SetSessionTitle', { sessionId, title })
      session.update({ sessionUpdate: 'session_info_update', title })
      return { result: { title } }
    }
    case 'session/set_model':
    case 'session/set_config_option': {
      const legacy = method === 'session/set_model'
      const id = legacy ? 'model' : p.configId
      const value = legacy ? p.modelId : p.value
      if ((p.type !== undefined && p.type !== 'select') ||
          !await session.config.change(id, value)) {
        return failure(-32602, 'Invalid Cursor model or reasoning effort')
      }
      const configOptions = session.config.configOptions
      session.update({ sessionUpdate: 'config_option_update', configOptions })
      return { result: legacy ? {} : { configOptions } }
    }
    default:
      return failure(-32601, 'Unsupported method')
  }
  return { result: {} }
}

for await (const line of input) {
  void client.receive(line, async (method, params) => {
    try {
      return await call(method, params)
    } catch (error) {
      if (error instanceof RpcError && error.code === 'not_found') {
        return failure(-32002, 'Session not found')
      }
      const message = error instanceof Error && !(error instanceof SyntaxError)
        ? error.message : 'Invalid Cursor response'
      console.error('cursor-acp:', message)
      return failure(-32000, message)
    }
  })
}
disconnect()
host?.close()
