import { randomUUID } from 'node:crypto'
import { isAbsolute, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import { version } from '../package.json'
import { Account } from './account'
import { history, preview } from './history'
import { Host, HostError, type Wire } from './host'
import { Models } from './models'
import { autoRemote } from './remote'
import { Session } from './session'

const info = { name: '@tctony/cursor-acp', title: 'Cursor', version }

function invalid() {
  return failure(-32602, 'Invalid params')
}

async function metadata(host: Host, sessionId: string) {
  const result = await host.call('ListSessions', {
    local: {}, allWorkspaces: true, sessionId, includeArchived: true
  })
  return result.sessions?.find((s: Wire) => s.sessionId === sessionId)
}

export class Adapter {
  private initialized = false
  private v2 = false
  private forms = false
  private push = false
  private host = new Host(() => {
    this.account.clear()
    for (const session of this.sessions.values()) void this.recover(session)
  }, () => { void autoRemote() })
  private account = new Account(this.host)
  private sessions = new Map<string, Session>()
  private loading = new Set<string>()
  private recovering = new Set<Session>()
  private lifetime = new AbortController()

  constructor(private client: Connection) {}

  private initialize(params: Wire) {
    this.v2 = params.protocolVersion === 2
    const caps = this.v2 ? params.capabilities : params.clientCapabilities
    this.forms = !!caps?.elicitation?.form
    this.push = !this.v2 && (params.clientInfo?.name === 'agent-shell' || !!caps?.session?.push)
    this.initialized = true
    const session = {
      delete: {}, additionalDirectories: {}, fork: {}, options: {}, title: {}, systemPrompt: {}
    }
    const auth = { name: 'Use existing Cursor login' }
    const common = { _meta: {
      steering: { supported: true }, sessionRead: { supported: true },
      backgroundTasks: { supported: true }
    } }
    return { result: this.v2 ? {
      ...common, protocolVersion: 2, info,
      authMethods: [{ ...auth, type: 'agent', methodId: 'cursor_login' }],
      capabilities: { auth: { status: {} },
        session: { ...session, prompt: { embeddedContext: {}, image: {} } } }
    } : {
      ...common, protocolVersion: 1, agentInfo: info,
      authMethods: [{ ...auth, id: 'cursor_login' }],
      agentCapabilities: {
        auth: { status: {} }, loadSession: true,
        promptCapabilities: { embeddedContext: true, image: true },
        sessionCapabilities: { ...session, list: {}, close: {}, resume: {} }
      }
    } }
  }

  private async list(params: Wire) {
    const cwd = params.cwd
    if (cwd != null && (typeof cwd !== 'string' || !isAbsolute(cwd))) return invalid()
    const { host } = this
    await host.ready()
    const cursor = params.cursor?.match?.(/^(\d+):(.+)$/)
    if (params.cursor != null && !cursor) return invalid()
    const { sessions = [] } = await host.call('ListSessions', {
      local: {}, limit: 100, allWorkspaces: !cwd, workspacePathsFilter: cwd ? [resolve(cwd)] : [],
      updatedBeforeMs: cursor?.[1], updatedBeforeSessionId: cursor?.[2]
    })
    const last = sessions.at(-1)
    const nextCursor = sessions.length === 100 && last.updatedAt
      ? Date.parse(last.updatedAt) + ':' + last.sessionId : undefined
    const rows = sessions.filter((s: Wire) => !cwd ||
      s.workspace?.workspacePaths?.some((path: string) => resolve(path) === resolve(cwd)))
    const fallbackCwd = cwd ? resolve(cwd) : ''
    const entries: Wire[] = []
    for (let i = 0; i < rows.length; i += 8) {
      entries.push(...await Promise.all(rows.slice(i, i + 8).map(async (s: Wire) => ({
        sessionId: s.sessionId, cwd: s.workspace?.workspacePaths?.[0] ?? fallbackCwd,
        title: s.title || await preview(host, s.sessionId).catch(() => undefined),
        updatedAt: s.updatedAt
      }))))
    }
    return { result: { nextCursor, sessions: entries } }
  }

  private async setup(method: string, params: Wire) {
    const create = method === 'session/new'
    const fork = method === 'session/fork'
    const preview = method === 'session/options'
    const { cwd: rawCwd, additionalDirectories: rawExtra = [], systemPrompt,
      sessionId: source } = params
    if (typeof rawCwd !== 'string' || !isAbsolute(rawCwd) || !Array.isArray(rawExtra) ||
        rawExtra.some(d => typeof d !== 'string' || !isAbsolute(d)) ||
        params.replayFrom && params.replayFrom.type !== 'start') return invalid()
    const cwd = resolve(rawCwd)
    const additionalDirectories = rawExtra.map(d => resolve(d))
    if (params.mcpServers != null && !Array.isArray(params.mcpServers)) return invalid()
    if (params.mcpServers?.length) return failure(-32602, 'MCP overrides unsupported')
    if (systemPrompt != null && (systemPrompt.mode !== 'append' ||
        !Array.isArray(systemPrompt.content) ||
        !systemPrompt.content.length || systemPrompt.content.some((b: Wire) =>
          b?.type !== 'text' || typeof b.text !== 'string'))) return invalid()
    const append = systemPrompt?.content.map((b: Wire) => b.text).join('\n\n')
    if (append != null && !append.trim()) return invalid()
    const id = create || fork || preview ? randomUUID() : source
    if (this.loading.has(id)) return failure(-32000, 'Session busy')
    this.loading.add(id)
    try {
      const { host, account } = this
      const clientId = await account.authenticate()
      const catalog = await host.call('ListModels', {})
      if (preview) {
        const configOptions = new Models(catalog).configOptions(this.v2)
        return { result: { configOptions } }
      }
      const workspacePaths = [cwd, ...additionalDirectories]
      if (create) {
        // agent-host matches .cursor/rules to reload instructions, including AGENTS.md.
        const paths = workspacePaths.map(root => join(root, '.cursor', 'rules'))
        try {
          await host.call('NotifyAgentHostSkillsChanged', { clientInstanceId: clientId, paths })
        } catch {
          console.error('cursor-acp: rule refresh failed, workspace rules may be stale')
        }
        await host.call('CreateSession', { sessionId: id, clientInstanceId: clientId,
          local: {}, sessionOptions: { workspacePaths } })
      } else if (fork) {
        await host.call('ForkSession', { sessionId: source, forkSessionId: id,
          workspace: { workspacePaths } })
      }
      const meta = create ? {} : await metadata(host, id)
      if (!meta) return failure(-32000, 'Session not found')
      const models = new Models(catalog, meta.requestedModel ?? meta)
      const saved = (meta.workspace?.workspacePaths ?? []).map((d: string) => resolve(d))
      const extra = create || fork ? [] : additionalDirectories.filter(d => !saved.includes(d))
      const session = new Session(id, saved[0] ?? cwd, extra,
        this.client, host, account, models, this.v2, this.forms, this.push, append,
        saved.length ? [...saved.slice(1), ...extra] : additionalDirectories,
        () => { void this.recover(session) })
      const replay = method === 'session/load' || params.replayFrom?.type === 'start'
      try {
        await session.open(meta, clientId, replay ? 'load' : create ? 'new' : 'resume')
      } catch (error) {
        session.close()
        throw error
      }
      this.sessions.get(id)?.close()
      this.sessions.set(id, session)
      if (!this.v2) setImmediate(() => {
        if (this.sessions.get(id) === session) session.publishCommands()
      })
      return { result: { ...session.setup, ...(create || fork ? { sessionId: id } : {}) } }
    } finally {
      this.loading.delete(id)
    }
  }

  private async recover(session: Session) {
    const id = session.id
    if (this.recovering.has(session) || this.sessions.get(id) !== session) return
    this.recovering.add(session)
    session.close()
    console.error('cursor-acp: disconnected, restoring session')
    const signal = this.lifetime.signal
    let backoff = 200
    while (this.sessions.get(id) === session) {
      await delay(backoff, undefined, { signal }).catch(() => {})
      if (this.sessions.get(id) !== session) break
      try {
        await session.host.ready(false)
        const clientId = await session.account.authenticate()
        const meta = await metadata(session.host, id)
        if (!meta) {
          this.sessions.delete(id)
          console.error('cursor-acp: no saved session. Open a new session.')
          break
        }
        if (this.sessions.get(id) !== session) break
        await session.open(meta, clientId, 'recover')
        console.error('cursor-acp: session restored')
        break
      } catch {
        backoff = Math.min(backoff * 2, 5000)
        session.close()
      }
    }
    this.recovering.delete(session)
  }

  async call(method: string, params: Wire): Promise<Response> {
    try {
      if (method === 'initialize') return this.initialize(params)
      if (!this.initialized) return failure(-32000, 'Initialize first')
      if (this.v2 && ['authenticate', 'authentication/status', 'session/load', 'session/set_model',
        'session/set_mode'].includes(method)) return failure(-32601, 'Method not found')
      if (!this.v2 && method === 'auth/login') return failure(-32601, 'Method not found')
      if (method === 'auth/status' || method === 'authentication/status') {
        const result = this.account.status()
        if (method === 'auth/status') return { result }
        return { result: { type: result.state === 'authenticated' ? 'cursor' : result.state } }
      }
      if (method === 'auth/login' || method === 'authenticate') {
        if (params.methodId !== 'cursor_login') return invalid()
        await this.account.authenticate()
        return { result: {} }
      }
      if (method === 'session/list') return await this.list(params)
      const sessionId = params.sessionId
      if (['session/new', 'session/options'].includes(method)) {
        return await this.setup(method, params)
      }
      if (!sessionId || typeof sessionId !== 'string') return invalid()
      if (this.loading.has(sessionId)) return failure(-32000, 'Session busy')
      const session = this.sessions.get(sessionId)
      if (method === 'session/close') {
        this.sessions.delete(sessionId)
        session?.close()
        return { result: {} }
      }
      if (session && this.recovering.has(session)) return failure(-32000, 'Reconnecting')
      if (['session/load', 'session/resume', 'session/fork'].includes(method)) {
        return await this.setup(method, params)
      }
      if (['session/set_title', '_session/rename', 'session/delete', '_session/archive',
        '_session/unarchive', '_session/read'].includes(method)) {
        const { host } = this
        await host.ready()
        if (method === '_session/read') {
          return { result: { sessionId, updates: await history(host, sessionId, this.v2) } }
        }
        if (method === 'session/set_title' || method === '_session/rename') {
          const title = params.title ?? params.name
          if (typeof title !== 'string' || !title.trim()) return invalid()
          await host.call('SetSessionTitle', { sessionId, title })
        } else {
          const archived = method !== '_session/unarchive'
          await host.call('SetSessionArchived', { sessionId, archived })
        }
        return { result: {} }
      }
      if (!session) return failure(-32000, 'Session not open')
      switch (method) {
        case 'session/cancel':
          await session.cancel()
          return { result: {} }
        case '_session/background/stop': return await session.background.stop(params.taskId)
        case '_session/steering':
        case 'session/prompt': return await session.prompt(params, method === '_session/steering')
        case 'session/set_config_option': return await session.select(params.configId, params.value)
        case 'session/set_mode': return await session.select('mode', params.modeId)
        case 'session/set_model': return await session.select('model', params.modelId)
        default: return failure(-32601, 'Method not found')
      }
    } catch (error) {
      if (error instanceof HostError) {
        return failure(error.code, this.account.redact(error.upstreamMessage || error.message))
      }
      return failure(-32000, 'agent-host request failed')
    }
  }

  close() {
    this.lifetime.abort()
    for (const session of this.sessions.values()) session.close()
    this.sessions.clear()
    this.host.close()
  }
}
