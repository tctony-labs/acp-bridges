const fs = require('node:fs')
const { createServer } = require('node:http2')
const { once } = require('node:events')
const { join } = require('node:path')
const { client } = require('./cursor-client.cjs')

function envelope(value, flags = 0) {
  const data = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(data.length, 1)
  return Buffer.concat([header, data])
}

const catalog = {
  defaultModelId: 'neon',
  models: [
    { modelId: 'neon', parameters: [
      { id: 'context', options: [{ value: '300k' }, { value: '1m' }] },
      { id: 'reasoning_effort', options: [{ value: 'low' }, { value: 'high' }] }
    ] },
    { modelId: 'flash', parameters: [
      { id: 'reasoning_effort', options: [{ value: 'medium' }, { value: 'high' }] }
    ] },
    { modelId: 'auto' }
  ]
}
const prompt = (sessionId, text) => ({ sessionId, prompt: [{ type: 'text', text }] })

async function fixture(t) {
  const home = fs.mkdtempSync('/tmp/cursor-test-')
  const path = join(home, 'agent-host')
  fs.mkdirSync(path, { mode: 0o700 })
  const socket = join(path, 'cursor-acp.sock.daemon')
  const env = { HOME: home, GROK_HOME: home, PATH: process.env.PATH }
  const auth = join(home, 'auth.json')
  const login = (expires = 60000) => fs.writeFileSync(auth, JSON.stringify({
    'cursor:test': { user_id: 'test', key: 'fake-secret', selected_cursor_team_id: 12,
      create_time: new Date(), expires_at: new Date(Date.now() + expires) }
  }))
  login()
  const config = join(home, 'config.toml')
  fs.writeFileSync(config, '[ui]\npermission_mode = "always-approve"')
  const calls = []
  const streams = new Set()
  const sockets = new Set()
  const sessions = new Map()
  const handlers = {
    GetDaemonInfo: () => ({ processPid: process.pid, apiSchemaRevision: '1' }),
    InterruptTurn: () => ({ interrupted: true }),
    UpdateDaemonAuth: () => ({ accepted: true }),
    PushAgentHostSessionPermissions: () => ({ accepted: true }),
    ListModels: () => catalog,
    GetAccountUsage: () => ({ summary: {
      included: { period: 'PERIOD_MONTHLY', usedPercent: 25, resetsAtMs: '1770000000000' }
    } }),
    ListSkills: () => ({ skills: [{ name: 'fix', skill: { description: 'Fix' } }] }),
    CreateSession({ sessionId, sessionOptions }) {
      sessions.set(sessionId, { sessionId, workspace: sessionOptions, lastEventId: '1',
        updatedAt: new Date().toISOString() })
      return {}
    },
    ListSessions: () => ({ sessions: [...sessions.values()] }),
    SetSessionModel({ sessionId, requestedModel }) {
      sessions.get(sessionId).requestedModel = requestedModel
      return {}
    },
    SetSessionTitle({ sessionId, title }) {
      sessions.get(sessionId).title = title
      return {}
    },
    ListSessionTurns: () => ({ page: {} }),
    SendAction({ action, sessionId }) {
      const inject = action.injectContextAction
      const turnId = inject?.expectedRunId ?? 'turn'
      if (!inject) {
        sessions.get(sessionId).runningTurnId = turnId
        event({ turnStarted: { turnId } }, sessionId)
      } else {
        const { injectionId } = inject
        delta({ contextInjectionState: { injectionId, state: { delivered: {} } } }, sessionId)
      }
      const userMessage = (inject?.userContext ?? action.userMessageAction)?.userMessage
      if (userMessage) delta({ userMessageAppended: { userMessage } }, sessionId)
      return { turnId, deliveredAs: 'AGENT_HOST_SEND_DELIVERY_' + (inject ? 'STEERED' : 'QUEUE') }
    }
  }
  const server = createServer()
  server.on('session', session => {
    sockets.add(session)
    session.on('close', () => sockets.delete(session))
    session.on('error', () => {})
  })
  server.on('stream', async (stream, headers) => {
    stream.on('error', () => {})
    const url = headers[':path']
    const method = url.split('/').pop()
    const streaming = headers['content-type'] === 'application/connect+json'
    const chunks = []
    for await (const chunk of stream) chunks.push(chunk)
    const params = JSON.parse(Buffer.concat(chunks).subarray(streaming ? 5 : 0))
    calls.push({ method, params, url })
    if (streaming) {
      stream.respond({ ':status': 200, 'content-type': 'application/connect+json' })
      const entry = { stream, method, id: params.sessionId }
      streams.add(entry)
      stream.on('close', () => streams.delete(entry))
      const first = handlers[method]?.(params) ?? (method === 'AttachSession'
        ? { eventId: '1', conversationState: {} } : { snapshot: {} })
      const data = envelope(first)
      stream.write(data.subarray(0, 3))
      setImmediate(() => { if (!stream.destroyed) stream.write(data.subarray(3)) })
      return
    }
    const data = await handlers[method]?.(params) ?? {}
    if (stream.destroyed) return
    stream.respond({ ':status': data.code ? 400 : 200, 'content-type': 'application/json' })
    stream.end(typeof data === 'string' ? data : JSON.stringify(data))
  })
  server.listen(socket)
  await once(server, 'listening')
  t.after(() => {
    for (const s of sockets) s.destroy()
    server.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  function event(frame, id, kind = 'AttachSession') {
    for (const item of streams) {
      if (!item.stream.destroyed && item.method === kind && (!id || item.id === id)) {
        item.stream.write(envelope(frame))
      }
    }
  }
  function delta(interactionUpdate, id) {
    event({ interactionUpdate }, id)
  }
  function settle(turnId = 'turn', data = {}) {
    event({ turnSettled: { turnId, outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED', ...data } })
  }
  const open = async (version = 1, bin) => {
    const a = client(t, env, bin)
    const init = await a.init(version)
    const created = await a.call('session/new', { cwd: home })
    return { ...a, init, ...created.result }
  }
  return { home, env, config, auth, login, handlers, calls, sessions, open, event, delta, settle,
    client: () => client(t, env), requests: name => calls.filter(c => c.method === name),
    interactions: interactions => event({ state: { interactions } }, null,
      'WatchSessionInteractions'),
    disconnect: () => { for (const s of sockets) s.destroy() } }
}
module.exports = { fixture, prompt }
