import { isAbsolute, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import { RpcError, type Wire } from '../shared-server/connect'
import { SharedServer } from '../shared-server/discovery'
import { buildModelCatalog, presetToMode } from './config'
import { Commands } from './commands'
import { createStepTracker } from './steps'
import { Session, rename } from './sessions'
import { uriToPath } from './tools'

export class Adapter {
  private server = new SharedServer()
  private sessions = new Map<string, Session>()
  private loading = new Set<string>()
  private summaries?: Promise<Map<string, Wire>>
  private v2 = false
  private forms = false
  private catalog = buildModelCatalog({}, {})
  private mode = 'accept-edits'
  private initialized = false
  private lifetime = new AbortController()

  constructor(private client: Connection) {}

  private async initialize(params: Wire) {
    const endpoint = await this.server.ready()
    await this.server.call('GetUserStatus')
    const optional = (method: string) =>
      this.server.call(method).catch((): Wire => {
        console.error('agy-acp: optional metadata unavailable for %s', method)
        return {}
      })
    const [models, permissions] = await Promise.all([
      optional('GetAvailableModels'),
      optional('GetPermissionSettings')
    ])
    this.catalog = buildModelCatalog(models, this.server.settings)
    this.mode = presetToMode(permissions.globalPreset)
    this.v2 = params.protocolVersion === 2
    const capabilities = this.v2 ? params.capabilities : params.clientCapabilities
    this.forms = Boolean(capabilities?.elicitation?.form)
    this.initialized = true
    const info = { name: 'agy-shared-server', version: endpoint.version || '1.6.1' }
    const _meta = {
      steering: { supported: true }, sessionRead: { supported: true },
      backgroundTasks: { supported: true }
    }
    const session = { fork: {}, title: {}, options: {} }
    return { result: this.v2 ? {
      protocolVersion: 2, info, _meta,
      capabilities: { session: { ...session, prompt: { image: {}, embeddedContext: {} } } }
    } : {
      protocolVersion: 1, agentInfo: info, _meta,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: true, embeddedContext: true },
        sessionCapabilities: { ...session, list: {}, resume: {}, close: {} }
      },
      authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }]
    } }
  }

  private subscribeSummaries() {
    const summaries = new Map<string, Wire>()
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal])
    return new Promise<Map<string, Wire>>((ready, reject) => {
      let quiet: NodeJS.Timeout
      let initial = true
      const deadline = setTimeout(() => controller.abort(), 5000)
      const read = async () => {
        const feed = this.server.subscribe('JetboxSubscribeToSummaries', {}, signal)
        for await (const message of feed) {
          if (message.listingPermissionDenied) throw new Error('Conversation listing denied')
          for (const id of Object.keys(message.updates ?? {})) {
            const entry = message.updates[id]
            if (entry?.stepCount > 0 && !entry.trajectoryMetadata?.parentConversationId) {
              summaries.set(id, entry)
            } else {
              summaries.delete(id)
            }
          }
          for (const id of message.deletes ?? []) summaries.delete(id)
          if (!initial) continue
          // The initial snapshot can span several batches with no explicit end marker.
          clearTimeout(quiet)
          quiet = setTimeout(() => {
            initial = false
            clearTimeout(deadline)
            ready(summaries)
          }, 150)
        }
      }
      void read().catch((error) => {
        clearTimeout(deadline)
        clearTimeout(quiet)
        this.summaries = undefined
        reject(error)
      })
    })
  }

  private async list(cwd: unknown) {
    if (cwd !== undefined && (typeof cwd !== 'string' || !isAbsolute(cwd))) {
      return failure(-32602, 'Invalid cwd parameter')
    }
    const summaries = await (this.summaries ??= this.subscribeSummaries())
    const sessions = []
    for (const [sessionId, entry] of summaries) {
      const workspaces = entry.workspaces || entry.trajectoryMetadata?.workspaces || []
      const paths = workspaces
        .map((workspace: Wire) => uriToPath(workspace.workspaceFolderAbsoluteUri))
        .filter(Boolean)
        .map((dir: string) => resolve(dir))
      if (cwd && !paths.includes(resolve(cwd))) continue
      sessions.push({
        sessionId,
        cwd: paths[0] || '',
        title: entry.annotations?.title || entry.summary || undefined,
        updatedAt: entry.lastModifiedTime || entry.createdTime || undefined
      })
    }
    sessions.sort((a, b) => String(b.updatedAt ?? '').localeCompare(a.updatedAt ?? ''))
    return { result: { sessions } }
  }

  private async setup(method: string, params: Wire) {
    if (this.v2 && params.replayFrom != null &&
        (method !== 'session/resume' || params.replayFrom.type !== 'start')) {
      return failure(-32602, 'Unsupported replay cursor')
    }
    let id = params.sessionId
    const create = method === 'session/new'
    const fork = method === 'session/fork'
    let uris: string[]
    if (create) {
      uris = [pathToFileURL(resolve(params.cwd || process.cwd())).href]
      const started = await this.server.call(
        'StartCascade',
        {
          workspaceUris: uris,
          source: 'CORTEX_TRAJECTORY_SOURCE_CLI'
        },
        10000
      )
      id = started.cascadeId
      if (!id) return failure(-32000, 'StartCascade did not return cascadeId')
    } else {
      const meta = await this.server.call('GetConversationMetadata', { conversationId: id })
      const workspaces: Wire[] = meta.metadata?.workspaces || []
      uris = workspaces.map((w) => w.workspaceFolderAbsoluteUri).filter(Boolean)
      if (!uris.length && params.cwd) uris.push(pathToFileURL(resolve(params.cwd)).href)
      if (fork) {
        const result = await this.server.call(
          'ForkConversation',
          {
            sourceCascadeId: id,
            forkAtStepIndex: Math.max(0, Number(meta.numSteps || 0) - 1),
            ...(uris.length && { sourceWorkspaceUris: uris })
          },
          10000
        )
        id = result.newCascadeId
        if (!id) return failure(-32000, 'ForkConversation did not return newCascadeId')
      }
    }
    const session = new Session(
      id,
      this.client,
      this.server,
      this.catalog,
      this.mode,
      this.forms,
      uris,
      this.v2
    )
    try {
      const replay = method === 'session/load' || (this.v2 && params.replayFrom != null)
      await session.open(create ? 'new' : replay ? 'load' : 'resume')
    } catch (error) {
      session.close()
      throw error
    }
    this.sessions.get(id)?.close()
    this.sessions.set(id, session)
    return { result: {
      ...(create || fork ? { sessionId: id } : {}),
      configOptions: session.options,
      ...(this.v2 && { availableCommands: session.availableCommands })
    } }
  }

  async call(method: string, params: Wire): Promise<Response> {
    try {
      if (method === 'initialize') return await this.initialize(params)
      if (!this.initialized) return failure(-32000, 'Initialize first')
      if (this.v2 && ['authenticate', 'session/load', 'session/set_mode', 'session/set_model']
        .includes(method)) return failure(-32601, 'Unsupported method: ' + method)
      if (method === 'authenticate') {
        return params.methodId === 'oauth-personal'
          ? { result: {} }
          : failure(-32602, 'Unsupported authentication method')
      }

      const id = params.sessionId
      if (method === 'session/options') {
        if (id !== undefined || (params.cwd != null &&
            (typeof params.cwd !== 'string' || !isAbsolute(params.cwd)))) {
          return failure(-32602, 'Invalid request')
        }
        const selection = { ...this.catalog.resolveInitialSelection(), mode: this.mode }
        return { result: {
          configOptions: this.catalog.buildConfigOptions(selection, this.v2),
          ...(this.v2 && { availableCommands: new Commands().v2Commands })
        } }
      }
      if (method === 'session/list' || method === 'session/new') {
        if (id !== undefined) return failure(-32602, 'Invalid request')
        if (method === 'session/list') return await this.list(params.cwd)
        return await this.setup(method, params)
      }
      if (typeof id !== 'string' || !id) return failure(-32602, 'Missing sessionId')
      if (method === 'session/fork') return await this.setup(method, params)
      const session = this.sessions.get(id)
      if (this.loading.has(id)) return failure(-32000, 'Session busy')
      if (method === 'session/load' || method === 'session/resume') {
        if (session?.busy) return failure(-32000, 'Session busy')
        this.loading.add(id)
        try {
          return await this.setup(method, params)
        } finally {
          this.loading.delete(id)
        }
      }
      if (method === 'session/set_title') {
        return await rename(this.server, id, params.title, session)
      }
      if (method === '_session/read') {
        const { steps = [] } = await this.server.call('GetCascadeTrajectorySteps', {
          cascadeId: id, stepOffset: 0, disableRehydration: false
        })
        const tracker = createStepTracker(this.v2)
        const updates = steps.flatMap((step: Wire, index: number) =>
          tracker.diffStep(index, step, false, false).updates)
        return { result: { sessionId: id, updates } }
      }
      if (!session) {
        if (this.v2 && ['session/close', 'session/cancel'].includes(method)) return { result: {} }
        return failure(this.v2 ? -32002 : -32000, 'Session unavailable')
      }
      switch (method) {
        case '_session/background/stop': return await session.background.stop(params.taskId)
        case 'session/prompt':
          return await session.prompt(params.prompt, false, params.idempotencyKey)
        case '_session/steering':
          return await session.prompt(params.prompt, true)
        case 'session/cancel':
          await session.cancel()
          return { result: {} }
        case 'session/close':
          if (this.v2) await session.stopForeground()
          session.close()
          this.sessions.delete(id)
          return { result: {} }
        case 'session/set_config_option':
        case 'session/set_mode':
        case 'session/set_model':
          return session.configure(method, params)
        default:
          return failure(-32601, 'Unsupported method: ' + method)
      }
    } catch (error) {
      if (error instanceof RpcError && error.code === 'not_found') {
        return failure(-32002, 'Session not found')
      }
      console.error('agy-acp: request failed (%s)', error instanceof RpcError ? 'RPC' : 'local')
      if (error instanceof SyntaxError) return failure(-32000, 'Invalid server response')
      return failure(-32000, error instanceof Error ? error.message : 'Shared server error')
    }
  }

  close() {
    this.lifetime.abort()
    for (const session of this.sessions.values()) session.close()
    this.server.close()
  }
}
