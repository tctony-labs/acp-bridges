const fs = require('node:fs')
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { setTimeout: delay } = require('node:timers/promises')
const { fixture } = require('./harness/cursor.cjs')

const start = { turnStarted: { turnId: 'turn' } }
const end = { turnSettled: { turnId: 'turn', outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' } }
const user = { interactionUpdate: { userMessageAppended: { userMessage: { text: 'Hi' } } } }
const text = { interactionUpdate: { textDelta: { text: 'Hello' } } }
const prompt = { prompt: [{ type: 'text', text: 'Hi' }] }
const updates = f => f.frames.filter(m => m.method === 'session/update').map(m => m.params.update)

const expired = { code: 'failed_precondition', message: 'the access token was rejected: detail' }
const authCalls = f => f.calls.filter(c => c.method === 'UpdateDaemonAuth')

test('cold start launches the shared daemon and uses only the CLI access token', async t => {
  const f = await fixture(t, { offline: true })
  const models = f.results.ListModels
  f.results.ListModels = body => body.refresh ? models : {
    code: 'failed_precondition', message: 'listing models needs an access token'
  }
  const ready = f.request('initialize')
  const args = await f.wait(() => f.launches().find(line => line.includes('--socket')))
  assert.match(args, /--detached --local-loop/)
  assert.ok(args.includes(f.home + '/.grok/agent-host-daemon/daemon.sock'))
  await f.listen()
  assert.ok((await ready).result, f.stderr())
  const [call] = authCalls(f)
  assert.equal(call.body.accessToken, 'initial')
  assert.equal(call.body.clientInstanceId,
    f.calls.find(c => c.method === 'OpenAgentHostSurfaceChannel').body.clientInstanceId)
  assert.ok(!JSON.stringify(f.calls).includes('private-refresh'))
  assert.equal(f.launches().at(-1), 'file models')
})

function needsLogin(f) {
  const models = f.results.ListModels
  f.results.ListModels = () =>
    authCalls(f).at(-1)?.body.accessToken === 'fresh-login' ? models : expired
}

function safeOutput(f) {
  assert.doesNotMatch(f.stderr() + JSON.stringify(f.frames),
    /loginDeepControl|private-detail|private-refresh|fresh-login/)
}

test('first launch waits for browser login before responding to initialize', async t => {
  const f = await fixture(t, { offline: true })
  fs.unlinkSync(f.auth)
  needsLogin(f)
  f.loginMode('wait')
  const ready = f.request('initialize')
  await f.wait(() => f.launches().some(line => line.includes('--socket')))
  await f.listen()
  await f.wait(() => fs.existsSync(f.home + '/login-pid'))
  assert.equal(f.frames.length, 0)
  assert.equal(authCalls(f).length, 0)
  fs.writeFileSync(f.home + '/approved', '')
  assert.ok((await ready).result, f.stderr())
  assert.deepEqual(f.launches().slice(1), ['file login'])
  assert.equal(authCalls(f)[0].body.accessToken, 'fresh-login')
  safeOutput(f)
})

test('invalid file and expired credentials delegate browser sign-in to the CLI', async t => {
  for (const input of ['private-detail', '{}', '{"accessToken":42}', '{"accessToken":"old"}']) {
    const f = await fixture(t)
    f.loginMode('expired')
    fs.writeFileSync(f.auth, input)
    needsLogin(f)
    await f.initialize()
    assert.deepEqual(f.launches().filter(entry => entry !== 'file models'), ['file login'])
    assert.equal(authCalls(f).length, 1)
    safeOutput(f)
  }
})

test('a stale token rejected by Agent Host triggers one sign-in, never a loop', async t => {
  const f = await fixture(t)
  f.results.ListModels = expired
  const reply = await f.request('initialize')
  assert.match(reply.error.message, /rejected/i)
  assert.deepEqual(f.launches(), ['file models', 'file login'])
  assert.equal(authCalls(f).length, 2)
  safeOutput(f)
})

test('a network failure during the CLI check does not open a browser', async t => {
  const f = await fixture(t)
  f.loginMode('offline')
  f.results.ListModels = expired
  assert.match((await f.request('initialize')).error.message, /list models/)
  assert.deepEqual(f.launches(), ['file models'])
  safeOutput(f)
})

test('cancelled or incomplete CLI login fails cleanly and allows retry', async t => {
  const f = await fixture(t)
  fs.unlinkSync(f.auth)
  needsLogin(f)
  for (const mode of ['cancel', 'no-token']) {
    f.loginMode(mode)
    const reply = await f.request('initialize')
    assert.match(reply.error.message, mode === 'cancel' ? /cancelled/ : /without saving/)
    assert.equal(authCalls(f).length, 0)
    safeOutput(f)
  }
  f.loginMode('ok')
  await f.initialize()
})

test('login timeout and client disconnect terminate the waiting CLI', async t => {
  for (const timeout of [true, false]) {
    const f = await fixture(t, { loginTimeout: timeout })
    fs.unlinkSync(f.auth)
    f.loginMode('hang')
    needsLogin(f)
    f.send({ id: 1, method: 'initialize', params: {} })
    await f.wait(() => fs.existsSync(f.home + '/login-pid'))
    const pid = Number(fs.readFileSync(f.home + '/login-pid', 'utf8'))
    if (timeout) {
      const reply = await f.wait(() => f.frames.find(m => m.id === 1))
      assert.match(reply.error.message, /timed out/i)
    }
    f.child.stdin.end()
    assert.equal((await f.done)[0], 0, f.stderr())
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    safeOutput(f)
  }
})

test('prompt after expiry continues only after a single browser login', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.loginMode('wait')
  needsLogin(f)
  const refresh = { authRefresh: { reason: 'inference_unauthorized' } }
  f.emit('OpenAgentHostSurfaceChannel', refresh, refresh)
  await f.wait(() => fs.existsSync(f.home + '/login-pid'))
  f.results.SendMessage = () => {
    f.emit('AttachSession', start, text, end)
    return { turnId: 'turn' }
  }
  const reply = f.request('session/prompt', { ...id, ...prompt })
  await delay(50)
  assert.ok(!f.calls.some(c => c.method === 'SendMessage'))
  fs.writeFileSync(f.home + '/approved', '')
  assert.equal((await reply).result.stopReason, 'end_turn')
  assert.equal(f.calls.filter(c => c.method === 'SendMessage').length, 1)
  assert.deepEqual(f.launches(), ['file models', 'file login'])
  safeOutput(f)
})

test('concurrent refresh events share one CLI check and reload the file', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.results.SendMessage = () => {
    f.emit('AttachSession', start, text, end)
    return { turnId: 'turn' }
  }
  const send = () => f.request('session/prompt', { ...id, ...prompt })
  assert.equal((await send()).result.stopReason, 'end_turn')
  assert.deepEqual(f.launches(), [])
  f.login('renewed')
  const models = f.results.ListModels
  let release
  f.results.ListModels = () => new Promise(resolve => { release = resolve })
  const refresh = { authRefresh: { reason: 'inference_unauthorized' } }
  f.emit('OpenAgentHostSurfaceChannel', refresh, refresh)
  await f.wait(() => release)
  const next = send()
  await delay(50)
  assert.equal(f.calls.filter(c => c.method === 'SendMessage').length, 1)
  release(models)
  assert.equal((await next).result.stopReason, 'end_turn')
  assert.deepEqual(f.launches(), ['file models'])
  assert.equal(authCalls(f)[0].body.accessToken, 'renewed')
  assert.doesNotMatch(f.stderr(), /renewed|private-refresh/)
})

test('retry a rejected request once with the same message id', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.results.SendMessage = { code: 'unauthenticated' }
  const reply = await f.request('session/prompt', { ...id, ...prompt })
  assert.match(reply.error.message, /unauthenticated/)
  const attempts = f.calls.filter(c => c.method === 'SendMessage')
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[0].body, attempts[1].body)
  assert.deepEqual(f.launches(), ['file models'])
})

test('an accepted turn that fails authentication triggers refresh without replay', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.results.SendMessage = { turnId: 'turn' }
  const pending = f.request('session/prompt', { ...id, ...prompt })
  await f.wait(() => f.calls.some(c => c.method === 'SendMessage'))
  f.emit('AttachSession', start, {
    turnSettled: {
      turnId: 'turn', outcome: 'AGENT_HOST_TURN_OUTCOME_FAILED', error: { connectCode: 16 }
    }
  })
  assert.match((await pending).error.message, /retry/i)
  await f.wait(() => f.calls.some(c => c.method === 'ListModels' && c.body.refresh))
  assert.equal(f.calls.filter(c => c.method === 'SendMessage').length, 1)
  assert.deepEqual(f.launches(), ['file models'])
})

test('EOF stops waiting for login', async t => {
  const f = await fixture(t)
  await f.initialize()
  f.results.ListModels = () => new Promise(() => {})
  f.emit('OpenAgentHostSurfaceChannel', { authRefresh: {} })
  await f.wait(() => f.calls.some(c => c.method === 'ListModels' && c.body.refresh))
  f.child.stdin.end()
  assert.equal((await f.done)[0], 0, f.stderr())
})

test('a prompt cancelled during login is never submitted', async t => {
  const f = await fixture(t)
  const id = await f.open()
  const models = f.results.ListModels
  let release
  f.results.ListModels = () => new Promise(resolve => { release = resolve })
  f.emit('OpenAgentHostSurfaceChannel', { authRefresh: {} })
  await f.wait(() => f.calls.some(c => c.method === 'ListModels' && c.body.refresh))
  const pending = f.request('session/prompt', { ...id, ...prompt })
  await f.request('session/cancel', id)
  release(models)
  assert.equal((await pending).result.stopReason, 'cancelled')
  assert.ok(!f.calls.some(c => c.method === 'SendMessage'))
})

test('login failure leaves the channel available for the next attempt', async t => {
  const f = await fixture(t)
  const id = await f.open()
  const models = f.results.ListModels
  f.results.ListModels = { code: 'permission_denied' }
  let attempts = 0
  f.results.SendMessage = () => {
    if (++attempts <= 2) return { code: 'unauthenticated' }
    f.emit('AttachSession', start, text, end)
    return { turnId: 'turn' }
  }
  const send = () => f.request('session/prompt', { ...id, ...prompt })
  assert.match((await send()).error.message, /permission_denied/)
  f.results.ListModels = models
  assert.equal((await send()).result.stopReason, 'end_turn')
  assert.equal(attempts, 3)
  assert.deepEqual(f.launches(), ['file models', 'file models'])
})

test('reject invalid workspace, overrides, unknown models and non-text prompts', async t => {
  const f = await fixture(t)
  const id = await f.open()
  for (const [method, params] of [
    ['session/list', { cwd: '.' }],
    ['session/new', { cwd: f.home, mcpServers: [{}] }],
    ['session/set_model', { ...id, modelId: 'other' }],
    ['session/prompt', { ...id, prompt: [] }],
    ['session/prompt', { ...id, prompt: [{ type: 'image' }] }]
  ]) {
    assert.equal((await f.request(method, params)).error.code, -32602)
  }
  assert.ok(!f.calls.some(c => c.method === 'SendMessage' || c.method === 'UpdateDaemonAuth'))
})

test('shared login, per-client surface, workspace list, live turn before SendMessage returns',
  async t => {
    const f = await fixture(t)
    const id = await f.open()
    const surface = f.calls.find(c => c.method === 'OpenAgentHostSurfaceChannel').body
    assert.ok(surface.clientInstanceId)
    assert.equal(f.calls.find(c => c.method === 'CreateSession').body.clientInstanceId, undefined)
    f.emit('OpenAgentHostSurfaceChannel', {
      invocation: { callbackId: 'cb1', permissionsPull: {} }
    })
    const cb = await f.wait(() => f.calls.find(c => c.method === 'RespondAgentHostSurfaceCallback'))
    assert.equal(cb.body.permissions.permissions.approvalMode,
      'AGENT_EXEC_APPROVAL_MODE_ASK_EVERY_TIME')
    f.results.ListSessions = body => {
      assert.deepEqual(body, { local: {}, workspacePathsFilter: [f.home] })
      return { sessions: [{ ...id, workspace: { workspacePaths: [f.home] }, title: 'Test' }] }
    }
    const list = await f.request('session/list', { cwd: f.home })
    assert.deepEqual(list.result.sessions, [{ ...id, cwd: f.home, title: 'Test' }])
    f.results.SendMessage = async body => {
      assert.equal(body.clientInstanceId, undefined)
      assert.equal(body.modelId, 'test')
      assert.equal(body.text, 'Hi')
      const tool = { callId: 't1', toolCall: { readToolCall: { args: { path: 'a' } } } }
      f.emit('AttachSession', start, user, { interactionUpdate: { toolCallStarted: tool } },
        { interactionUpdate: { toolCallCompleted: tool } }, text, end)
      await delay(40)
      return { turnId: 'turn' }
    }
    await f.request('session/set_config_option', { ...id, configId: 'model', value: 'test' })
    const result = await f.request('session/prompt', { ...id, ...prompt })
    assert.equal(result.result.stopReason, 'end_turn')
    assert.deepEqual(updates(f).map(u => u.sessionUpdate),
      ['config_option_update', 'tool_call', 'tool_call_update', 'agent_message_chunk'])
    assert.equal(updates(f).at(-1).content.text, 'Hello')
    assert.ok(!f.frames.some(m => m.method === 'session/push'))
  })

test('other client prompts push once and pending approvals withdraw independently', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.emit('AttachSession', start, user, text)
  const push = await f.wait(() => f.frames.find(m => m.method === 'session/push'))
  const approval = { interactionId: 'one', execApproval: {
    toolCallId: 'shell', operation: { shell: { command: 'pwd' } }
  } }
  const ask = { interactionId: 'two', interactionQuery: {
    id: 3, askQuestionInteractionQuery: { args: { questions: [{ id: 'q', prompt: 'Text' }] } }
  } }
  f.emit('WatchSessionInteractions', { state: { interactions: [approval, ask] } })
  const permission = await f.wait(() =>
    f.frames.find(m => m.method === 'session/request_permission'))
  const form = await f.wait(() => f.frames.find(m => m.method === 'elicitation/create'))
  f.emit('WatchSessionInteractions', { state: { interactions: [ask] } })
  await f.wait(() => f.frames.find(m => m.method === '$/cancel_request' &&
    m.params.requestId === permission.id))
  f.send({ id: form.id, result: { action: 'accept', content: { q: 'Answer' } } })
  const reply = await f.wait(() => f.calls.find(c => c.method === 'RespondToInteraction'))
  assert.equal(reply.body.interactionId, 'two')
  const response = reply.body.interactionResponse.askQuestionInteractionResponse
  assert.equal(response.result.success.answers[0].freeformText, 'Answer')
  f.emit('AttachSession', end)
  await f.wait(() => updates(f).some(u => u.sessionUpdate === 'session_push_end'))
  f.send({ id: push.id, result: {} })
  assert.equal(f.frames.filter(m => m.method === 'session/push').length, 1)
  assert.deepEqual(updates(f).map(u => u.sessionUpdate),
    ['user_message_chunk', 'agent_message_chunk', 'session_push_end'])
  await f.request('session/close', id)
  assert.ok(!f.calls.some(c => ['DeleteSession', 'InterruptTurn'].includes(c.method)))
})

test('cancel targets the current turn and transport failure settles a pending prompt', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.results.SendMessage = { turnId: 'turn' }
  const first = f.request('session/prompt', { ...id, ...prompt })
  await f.wait(() => f.calls.some(c => c.method === 'SendMessage'))
  f.emit('AttachSession', start)
  f.send({ method: 'session/cancel', params: id })
  f.send({ method: 'session/cancel', params: id })
  const cancel = await f.wait(() => f.calls.find(c => c.method === 'InterruptTurn'))
  assert.deepEqual(cancel.body, { ...id, turnId: 'turn' })
  f.emit('AttachSession', {
    turnSettled: { turnId: 'turn', outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' }
  })
  assert.equal((await first).result.stopReason, 'cancelled')
  assert.equal(f.calls.filter(c => c.method === 'InterruptTurn').length, 1)
  const second = f.request('session/prompt', { ...id, ...prompt })
  await f.wait(() => f.calls.filter(c => c.method === 'SendMessage').length === 2)
  f.streams.get('AttachSession').end()
  assert.match((await second).error.message, /disconnect/)
})

test('load resolves protobuf blob references and close during stream startup exits cleanly',
  async t => {
    const f = await fixture(t)
    await f.initialize()
    const b64 = s => Buffer.from(s).toString('base64')
    const data = new Map([
      ['T', '\x0a\x06\x0a\x01U\x12\x01A'],
      ['U', '\x0a\x02Hi'], ['A', '\x0a\x07\x0a\x05Hello']
    ].map(([id, value]) => [b64(id), b64(value)]))
    f.results.AttachSession = { conversationState: { turns: [b64('T')] } }
    f.results.GetSessionBlobs = ({ blobIds }) => ({
      blobs: blobIds.map(blobId => ({ blobId, data: data.get(blobId) }))
    })
    f.results.WatchSessionInteractions = async () => {
      await delay(100)
      return { snapshot: {} }
    }
    const result = await f.request('session/load', { sessionId: 'id', cwd: f.home })
    assert.ok(result.result)
    assert.deepEqual(updates(f).map(u => u.content.text), ['Hi', 'Hello'])
    f.child.stdin.end()
    assert.equal((await f.done)[0], 0, f.stderr())
  })

test('permission grants apply once and failed turns return an error', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.results.SendMessage = { turnId: 'turn' }
  const result = f.request('session/prompt', { ...id, ...prompt })
  await f.wait(() => f.calls.some(c => c.method === 'SendMessage'))
  f.emit('AttachSession', start)
  const execApproval = { toolCallId: 'tool', operation: { write: { path: 'test.txt' } } }
  const interactions = [{ interactionId: 'write', execApproval }]
  f.emit('WatchSessionInteractions', { state: { interactions } })
  const req = await f.wait(() => f.frames.find(m => m.method === 'session/request_permission'))
  const outcome = { outcome: 'selected', optionId: 'allow_once' }
  f.send({ id: req.id, result: { outcome } })
  const response = await f.wait(() => f.calls.find(c => c.method === 'RespondToInteraction'))
  assert.deepEqual(response.body, {
    ...id, interactionId: 'write', execApproval: { approved: true }
  })
  f.emit('WatchSessionInteractions', { state: {} })
  f.emit('AttachSession', {
    turnSettled: {
      turnId: 'turn', outcome: 'AGENT_HOST_TURN_OUTCOME_FAILED',
      error: { title: 'Sign in required' }
    }
  })
  assert.equal((await result).error.message, 'Sign in required')
})

test('missing sessions fail without a subscription and can be retried', async t => {
  const f = await fixture(t)
  await f.initialize()
  const args = { sessionId: 'not-found', cwd: f.home }
  f.results.AttachSession = { code: 'not_found' }
  assert.equal((await f.request('session/load', args)).error.code, -32002)
  assert.ok(!f.streams.has('WatchSessionInteractions'))
  f.results.AttachSession = { conversationState: {} }
  assert.ok((await f.request('session/resume', args)).result)
})

test('a live client holds the surface channel across session closes', async t => {
  const f = await fixture(t)
  const id = await f.open()
  await f.request('session/close', id)
  const channel = f.streams.get('OpenAgentHostSurfaceChannel')
  assert.equal(channel.closed, false)
  assert.deepEqual((await f.request('session/list')).result.sessions, [])
  f.child.stdin.end()
  assert.equal((await f.done)[0], 0)
  await f.wait(() => channel.closed)
  const stopped = ['ShutdownDaemon', 'NotifyAgentHostClientQuitting']
  assert.ok(!f.calls.some(c => stopped.includes(c.method)))
})

test('initialization releases a failed connection and permits a retry', async t => {
  const f = await fixture(t)
  f.results.ListModels = { code: 'failed_precondition', message: 'sensitive detail' }
  const result = await f.request('initialize')
  assert.match(result.error.message, /failed_precondition/)
  assert.doesNotMatch(result.error.message + f.stderr(), /sensitive detail/)
  f.results.ListModels = { models: [] }
  await f.initialize()
})

const steerMethod = '_session/steering'
const steerResponse = { turnId: 'turn', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_STEERED' }
const delivery = (injectionId, state) => ({
  interactionUpdate: { contextInjectionState: { injectionId, state } }
})

test('steering is advertised and idle or invalid requests never start a turn', async t => {
  const f = await fixture(t)
  const id = await f.open()
  const init = f.frames.find(m => m.result?.agentInfo)
  assert.equal(init.result._meta.steering.supported, true)
  const reply = await f.request(steerMethod, { ...id, ...prompt })
  assert.equal(reply.result.outcome, 'promptRequired')
  for (const blocks of [[], [{ type: 'text', text: '  ' }], [{ type: 'image' }]]) {
    assert.equal((await f.request(steerMethod, { ...id, prompt: blocks })).error.code, -32602)
  }
  assert.ok(!f.calls.some(c => c.method === 'SendAction' || c.method === 'SendMessage'))
})

test('steer matches delivery receipts and keeps the original prompt open', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.results.SendMessage = { turnId: 'turn' }
  const original = f.request('session/prompt', { ...id, ...prompt })
  await f.wait(() => f.calls.some(c => c.method === 'SendMessage'))
  f.emit('AttachSession', start, text)
  await f.wait(() => updates(f).length)
  f.results.SendAction = steerResponse
  const steer = () => f.request(steerMethod, { ...id, ...prompt })
  const first = steer()
  const second = steer()
  const actions = () => f.calls.filter(c => c.method === 'SendAction')
  await f.wait(() => actions().length === 2)
  const [a, b] = actions().map(c => {
    const injectionId = c.body.action.injectContextAction.injectionId
    assert.ok(injectionId)
    assert.deepEqual(c.body, {
      ...id, action: { injectContextAction: {
        injectionId, expectedRunId: 'turn',
        userContext: { userMessage: { text: 'Hi', messageId: injectionId } }
      } }
    })
    return injectionId
  })
  assert.notEqual(a, b)
  f.emit('AttachSession', delivery(a, { queued: {} }), delivery(b, { delivered: {} }))
  assert.deepEqual((await second).result, { outcome: 'injected' })
  assert.equal(f.frames.filter(m => m.result?.outcome).length, 1)
  assert.equal((await f.request('session/prompt', { ...id, ...prompt })).error.code, -32000)
  f.emit('AttachSession', delivery(a, { delivered: {} }), text, end)
  assert.deepEqual((await first).result, { outcome: 'injected' })
  assert.equal((await original).result.stopReason, 'end_turn')
  assert.equal(updates(f).length, 2)
  assert.ok(!f.calls.some(c => c.method === 'InterruptTurn'))
})

test('external turn accepts steering before the RPC reply without echoing it', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.emit('AttachSession', start, user)
  await f.wait(() => updates(f).length)
  f.results.SendAction = async ({ action }) => {
    const { injectionId, userContext } = action.injectContextAction
    f.emit('AttachSession', delivery(injectionId, { delivered: {} }), {
      interactionUpdate: { userMessageAppended: userContext }
    }, text)
    await delay(30)
    return steerResponse
  }
  const reply = await f.request(steerMethod, { ...id, ...prompt })
  assert.deepEqual(reply.result, { outcome: 'injected' })
  assert.deepEqual(updates(f).map(u => u.sessionUpdate),
    ['user_message_chunk', 'agent_message_chunk'])
  assert.ok(!f.calls.some(c => c.method === 'RespondToInteraction'))
})

test('queued follow-up, rejected steering and cancellation never report injection', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.emit('AttachSession', start, user)
  await f.wait(() => updates(f).length)
  const steer = () => f.request(steerMethod, { ...id, ...prompt })
  f.results.SendAction = { turnId: 'next', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' }
  assert.equal((await steer()).result.outcome, 'startedNewTurn')
  f.results.SendAction = { code: 'invalid_argument' }
  assert.match((await steer()).error.message, /SendAction/)
  f.results.SendAction = steerResponse
  const pending = steer()
  await f.wait(() => f.calls.filter(c => c.method === 'SendAction').length === 3)
  await f.request('session/cancel', id)
  assert.equal((await steer()).result.outcome, 'promptRequired')
  f.emit('AttachSession', end)
  assert.equal((await pending).result.outcome, 'failed')
  assert.equal(f.calls.filter(c => c.method === 'SendAction').length, 3)
  assert.equal(f.calls.filter(c => c.method === 'InterruptTurn').length, 1)
  assert.ok(!f.calls.some(c => c.method === 'SendMessage'))
})

test('a local turn shows steering from a peer and suppresses only its own echoes', async t => {
  const f = await fixture(t)
  const id = await f.open()
  const echo = messageId => ({
    interactionUpdate: { userMessageAppended: { userMessage: { messageId, text: 'Hi' } } }
  })
  f.results.SendMessage = ({ messageId }) => {
    f.emit('AttachSession', start, echo(messageId), text)
    return { turnId: 'turn' }
  }
  const original = f.request('session/prompt', { ...id, ...prompt })
  await f.wait(() => updates(f).length)
  f.results.SendAction = ({ action }) => {
    const { injectionId } = action.injectContextAction
    f.emit('AttachSession', echo(injectionId), echo('peer'),
      delivery(injectionId, { delivered: {} }))
    return steerResponse
  }
  await f.request(steerMethod, { ...id, ...prompt })
  f.emit('AttachSession', end)
  await original
  assert.deepEqual(updates(f).map(u => u.sessionUpdate),
    ['agent_message_chunk', 'user_message_chunk'])
})

test('negative receipts and channel close release pending steering', async t => {
  const f = await fixture(t)
  const id = await f.open()
  f.emit('AttachSession', start, user)
  await f.wait(() => updates(f).length)
  f.results.SendAction = steerResponse
  const actions = () => f.calls.filter(c => c.method === 'SendAction')
  const steer = () => f.request(steerMethod, { ...id, ...prompt })
  const first = steer()
  const { body } = await f.wait(() => actions()[0])
  const { injectionId } = body.action.injectContextAction
  f.emit('AttachSession', delivery(injectionId, { rejected: {} }))
  assert.equal((await first).result.outcome, 'failed')
  const pending = steer()
  await f.wait(() => actions()[1])
  f.streams.get('AttachSession').end()
  assert.equal((await pending).result.outcome, 'failed')
})
