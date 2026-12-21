import { version } from '../../package.json'
import { isAbsolute } from 'node:path'
import { Connection, failure, type Id, type Response } from '@tctony/acp-core/acp'
import { AppServer, type Wire } from '../app-server/client'
import { Auth, authMethods } from './auth'
import { builtinCommands, Commands } from './commands'
import { loadImages } from './content'
import { warnUnsupported } from './interactions'
import { Options } from './options'
import { Session } from './session'
import { AutoTitle } from './title'

const info = { name: '@tctony/codex-acp', title: 'Codex', version }

function unknown(method: string) {
  return { error: { code: -32601, message: '"Method not found": ' + method, data: { method } } }
}

function sessionTitle(thread: Wire): string | null {
  return thread.name?.trim() || thread.preview?.trim().split(/[\r\n]/, 1)[0].trimEnd() || null
}

function sessionInfo(thread: Wire) {
  return {
    sessionId: thread.id, cwd: thread.cwd, title: sessionTitle(thread),
    updatedAt: new Date(thread.updatedAt * 1000).toISOString()
  }
}

export class Adapter {
  private sessions = new Map<string, Session>()
  private titles = new Map<string, AutoTitle>()
  private loading = new Map<string, Wire[]>()
  private unrouted = new Set<Id>()
  private server = new AppServer(frame => this.receive(frame), () => this.lost())
  private version = 0
  private capabilities: Wire = {}
  private clientInfo: Wire = {}
  private auth: Auth
  private ready?: Promise<void>
  private closed = false

  constructor(private client: Connection, private config: Wire, private defaultAuth?: Wire) {
    this.auth = new Auth(client, this.server)
  }

  private receive(frame: Wire) {
    if (frame.method === 'skills/changed') {
      for (const session of this.sessions.values()) void session.refreshCommands()
      return
    }
    const id = frame.params?.threadId ?? frame.params?.thread?.id
    if (frame.method === 'account/login/completed') this.auth.completed(frame.params)
    if (frame.method === 'account/updated') {
      void this.auth.status(true).catch(() => console.error('codex-acp: account refresh failed'))
    }
    if (frame.method === 'serverRequest/resolved') this.unrouted.delete(frame.params?.requestId)
    const requestId = frame.id
    if ((typeof requestId === 'string' || typeof requestId === 'number') &&
        !this.loading.has(id) && !this.sessions.has(id)) {
      if (!this.unrouted.has(requestId)) warnUnsupported(frame.method)
      this.unrouted.add(requestId)
      return
    }
    if (!id) return
    const title = this.titles.get(id)
    if (title) return title.event(frame)
    const queue = this.loading.get(id)
    if (queue) queue.push(frame)
    else this.sessions.get(id)?.event(frame)
  }

  private lost() {
    this.unrouted.clear()
    this.ready = undefined
    this.auth.close()
    for (const session of this.sessions.values()) session.close()
    this.sessions.clear()
    if (!this.closed) console.error('codex-acp: app-server disconnected, resume the session')
  }

  private async initialize(p: Wire) {
    this.version = p.protocolVersion === 2 ? 2 : 1
    const v2 = this.version === 2
    this.capabilities = (v2 ? p.capabilities : p.clientCapabilities) ?? {}
    this.clientInfo = (v2 ? p.info : p.clientInfo) ?? {}
    await this.connect()
    const session = {
      delete: {}, additionalDirectories: {}, fork: {}, options: {}, title: {}, systemPrompt: {}
    }
    const common = {
      protocolVersion: this.version, authMethods: authMethods(this.version, this.capabilities),
      _meta: { steering: { supported: true }, sessionRead: { supported: true } }
    }
    setImmediate(() => {
      if (!this.closed) void this.auth.status(true).catch(() => {
        console.error('codex-acp: initial account status unavailable')
      })
    })
    return { result: v2 ? {
      ...common, info, capabilities: {
        auth: { status: {}, _meta: { authStatus: {} } },
        session: { ...session, prompt: { embeddedContext: {}, image: {} } }
      }
    } : {
      ...common, agentInfo: info, agentCapabilities: {
        auth: { logout: {}, status: {} }, loadSession: true,
        promptCapabilities: { embeddedContext: true, image: true },
        sessionCapabilities: { ...session, resume: {}, list: {}, close: {} },
        _meta: { authStatus: {} }
      }
    } }
  }

  private connect() {
    return this.ready ??= this.server.open(this.clientInfo).catch(error => {
      this.ready = undefined
      throw error
    })
  }

  private async options(setup: Wire) {
    const models: Wire[] = []
    let cursor = null
    do {
      const page = await this.server.call('model/list', { cursor })
      models.push(...page.data.filter((m: Wire) => !m.hidden))
      cursor = page.nextCursor
    } while (cursor)
    return new Options(models, this.version, !!this.capabilities.session?.configOptions?.boolean,
      setup)
  }

  private async setup(method: string, p: Wire, chatGPT: boolean): Promise<Response> {
    const fresh = method === 'session/new'
    const fork = method === 'session/fork'
    if (!isAbsolute(p.cwd ?? '') || (!fresh && !p.sessionId)) {
      return failure(-32602, 'Invalid params')
    }
    if (p.mcpServers?.length) return failure(-32602, 'Unsupported shared server MCP overrides')
    if (p.replayFrom && p.replayFrom.type !== 'start') return failure(-32602, 'Invalid params')
    const restore = !fresh && !fork
    if (restore && this.loading.has(p.sessionId)) return failure(-32000, 'Busy')
    const queue: Wire[] = []
    if (restore) this.loading.set(p.sessionId, queue)
    try {
      let developerInstructions: string | undefined
      if (p.systemPrompt != null) {
        const { mode, content } = p.systemPrompt
        if (mode !== 'append' || !Array.isArray(content) || !content.length ||
            !content.every(block => block?.type === 'text' && typeof block.text === 'string')) {
          return failure(-32602, 'systemPrompt requires append mode and non-empty text blocks')
        }
        const { config } = await this.server.call('config/read', {
          cwd: p.cwd, includeLayers: false
        })
        const baseline = config.developer_instructions ?? ''
        if (typeof baseline !== 'string') {
          return failure(-32602, 'Configured developer instructions must be text')
        }
        const text = content.map(block => block.text).join('\n\n')
        developerInstructions = [baseline, text].filter(Boolean).join('\n\n')
      }
      const setup = await this.server.call(fresh ? 'thread/start'
        : fork ? 'thread/fork' : 'thread/resume', {
        cwd: p.cwd, ...(!fresh && { threadId: p.sessionId }),
        config: this.config, developerInstructions
      })
      const thread = setup.thread
      const id = thread.id
      const roots = p.additionalDirectories ?? []
      const cwds = [setup.cwd ?? p.cwd, ...roots]
      const commands = new Commands(this.server, this.auth, id, cwds, this.version)
      const [options, availableCommands] = await Promise.all([
        this.options(setup), commands.available()
      ])
      const title = fresh && !thread.name
        ? new AutoTitle(this.server, this.titles, id, cwds[0], setup.modelProvider, chatGPT)
        : undefined
      const session = new Session(id, options, this.client, this.server, this.version,
        this.version === 1 && (this.clientInfo.name === 'agent-shell'
          || !!this.capabilities.session?.push),
        !!this.capabilities.elicitation?.form, roots, commands, title)
      this.sessions.get(id)?.close()
      this.sessions.set(id, session)
      const replay = method === 'session/load' || p.replayFrom?.type === 'start'
      if (replay) await loadImages(this.server, id, thread.turns ?? [])
      session.restore(thread.turns ?? [], replay)
      if (restore) {
        const title = sessionTitle(thread)
        if (this.version === 2) {
          if (replay) session.update({ sessionUpdate: 'replay_complete' })
          session.update({ sessionUpdate: 'session_info_update', title, _meta: null })
          session.update({ sessionUpdate: 'session_info_update',
            _meta: { codex: { threadStatus: thread.status } } })
          session.update({ sessionUpdate: 'state_update',
            state: thread.status?.type === 'active' ? 'running' : 'idle', background: [] })
        } else if (title) {
          session.update({ sessionUpdate: 'session_info_update', title })
        }
      }
      setImmediate(() => {
        if (this.sessions.get(id) !== session) return
        if (this.version === 1) {
          session.update({ sessionUpdate: 'available_commands_update', availableCommands })
        }
        for (const frame of queue) session.event(frame)
      })
      return { result: {
        ...(!restore && { sessionId: id }), ...options.setup(),
        ...(this.version === 2 && { availableCommands })
      } }
    } finally {
      if (restore) this.loading.delete(p.sessionId)
    }
  }

  async call(method: string, p: Wire): Promise<Response> {
    try {
      if (method === 'initialize') return await this.initialize(p)
      if (!this.version) return failure(-32000, 'Initialize first')
      await this.connect()
      const threadId = p.sessionId
      const v2 = this.version === 2
      if (v2 && ['session/load', 'session/set_mode', 'session/set_model',
        'authenticate', 'logout', 'authentication/status', 'authentication/logout']
        .includes(method)) return unknown(method)
      if (!v2 && ['auth/login', 'auth/logout'].includes(method)) return unknown(method)
      switch (method) {
        case 'auth/status': return { result: (await this.auth.status()).result }
        case 'authentication/status': return { result: (await this.auth.status()).legacy }
        case 'auth/logout':
        case 'authentication/logout':
        case 'logout':
          await this.auth.logout()
          return { result: {} }
        case 'auth/login':
        case 'authenticate': return await this.auth.login(p, this.capabilities)
        case 'session/list': {
          const page = await this.server.call('thread/list', {
            cursor: p.cursor ?? null, sortKey: 'recency_at', modelProviders: [],
            sourceKinds: ['cli', 'vscode', 'appServer', 'unknown'], useStateDbOnly: true
          })
          const rows = page.data.filter((thread: Wire) => !p.cwd || thread.cwd === p.cwd)
          return { result: { sessions: rows.map(sessionInfo), nextCursor: page.nextCursor } }
        }
        case 'session/options': {
          const { config } = await this.server.call('config/read', { cwd: p.cwd })
          const options = (await this.options(config)).setup(true)
          return { result: { ...options, ...(v2 && { availableCommands: builtinCommands(2) }) } }
        }
        case 'session/new':
        case 'session/load':
        case 'session/resume':
        case 'session/fork': {
          const { result, legacy } = await this.auth.status()
          let chatGPT = legacy.type === 'chat-gpt'
          if (result.state === 'unauthenticated') {
            if (!this.defaultAuth) return failure(-32002, 'Authentication required')
            const login = await this.auth.login(this.defaultAuth, this.capabilities)
            if ('error' in login) return login
            chatGPT = this.defaultAuth.methodId !== 'api-key'
          }
          return await this.setup(method, p, chatGPT)
        }
        case 'session/set_title':
        case '_session/rename':
          this.sessions.get(threadId)?.autoTitle?.cancel()
          await this.server.call('thread/name/set', { threadId, name: p.title ?? p.name })
          return { result: {} }
        case 'session/close':
          this.sessions.get(threadId)?.close()
          this.sessions.delete(threadId)
          await this.server.call('thread/unsubscribe', { threadId })
          return { result: {} }
        case 'session/delete':
        case '_session/archive':
        case '_session/unarchive':
          await this.server.call(method === '_session/unarchive'
            ? 'thread/unarchive' : 'thread/archive', { threadId })
          return { result: {} }
        case '_session/read':
          return { result: await this.server.call('thread/read', { threadId, includeTurns: true }) }
      }
      const session = this.sessions.get(threadId)
      if (!session) return method.startsWith('session/') && threadId
        ? failure(-32000, 'Session not found') : unknown(method)
      switch (method) {
        case 'session/cancel':
          await session.cancel()
          return { result: {} }
        case 'session/prompt': return await session.prompt(p.prompt, false, p.idempotencyKey)
        case '_session/steering': return await session.steer(p)
        case 'session/set_config_option':
        case 'session/set_mode':
        case 'session/set_model': {
          const key = p.configId ?? (p.modeId ? 'mode' : 'model')
          const value = p.value ?? p.modeId ?? p.modelId
          if (!session.options.set(key, value)) return failure(-32602, 'Invalid params')
          const configOptions = session.options.configOptions
          session.update({ sessionUpdate: 'config_option_update', configOptions })
          return { result: method === 'session/set_config_option' ? { configOptions } : {} }
        }
        default: return unknown(method)
      }
    } catch {
      console.error('codex-acp: app-server request failed for', method)
      return failure(-32000, 'Codex app-server request failed')
    }
  }

  close() {
    this.closed = true
    this.lost()
    this.server.close()
  }
}
