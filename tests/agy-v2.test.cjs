const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, promptParams } = require('./harness/client.cjs')

const update = m => m.params?.update
const state = value => m => update(m)?.state === value
const updates = seen => seen.map(update).filter(Boolean)
const response = (a, id) => a.readUntil(m => !m.method && m.id === id)

async function init(a) {
  a.request(10, 'initialize', {
    protocolVersion: 2, info: { name: 'test' }, capabilities: { elicitation: { form: {} } }
  })
  const { result } = (await response(a, 10)).msg
  assert.equal(result.protocolVersion, 2)
  assert.ok(result.info.name)
  assert.deepEqual(result.capabilities.session.prompt.image, {})
  assert.ok(result.capabilities.session.options)
  assert.ok(result.capabilities.session.fork)
  assert.equal(result.agentCapabilities, undefined)
  return a
}

async function open(a, cwd) {
  await init(a)
  a.request(11, 'session/new', { cwd })
  return (await response(a, 11)).msg.result.sessionId
}

test('v2 negotiates config and command shapes, rejects v1 methods', async t => {
  const { home, client } = await fixture(t)
  const a = await init(client())
  for (const method of ['session/options', 'session/new']) {
    a.request(11, method, { cwd: home })
    const { configOptions, availableCommands, sessionId } = (await response(a, 11)).msg.result
    assert.ok(configOptions.every(c => c.configId && !c.id))
    assert.ok(availableCommands.some(c => c.name === 'usage' && c.type === 'command'))
    if (!sessionId) continue
    a.request(12, 'session/set_config_option', { sessionId, configId: 'mode', value: 'plan' })
    const { msg } = await response(a, 12)
    assert.equal(msg.result.configOptions.find(c => c.configId === 'mode').currentValue, 'plan')
    a.request(13, 'session/load', { sessionId })
    assert.equal((await response(a, 13)).msg.error.code, -32601)
    a.request(14, 'session/prompt', promptParams(sessionId, '/status'))
    const { seen, msg: reply } = await response(a, 14)
    const [user, agent] = updates(seen)
    assert.equal(user.messageId, reply.result.messageId)
    assert.ok(agent.messageId)
    assert.match(agent.content.text, /Mode: plan/)
  }
})

test('v2 inserts during a running turn and reports usage at idle without session/push', async t => {
  const { client, home, server } = await fixture(t)
  const a = client()
  const sessionId = await open(a, home)
  const conv = server.conversations.get(sessionId)
  for (const text of ['hold', 'next']) {
    a.request(12, 'session/prompt', promptParams(sessionId, text))
    const { msg, seen } = await response(a, 12)
    assert.ok(msg.result.messageId)
    assert.deepEqual(Object.keys(msg.result), ['messageId'])
    const echo = updates(seen).find(u => u.sessionUpdate === 'user_message_chunk')
    assert.equal(echo.messageId, msg.result.messageId)
    assert.equal(echo.content.text, text)
    if (text === 'hold') assert.ok(seen.some(state('running')))
    assert.ok(!seen.some(m => m.method === 'session/push'))
  }
  const sends = server.calls.filter(c => c.method === 'SendUserCascadeMessage')
  assert.equal(sends[1].body.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION')
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'OK' },
    metadata: { modelUsage: { inputTokens: 4, outputTokens: 2 } }
  })
  server.sendStepsUpdate(conv, [2], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { msg } = await a.readUntil(state('idle'))
  assert.equal(update(msg).stopReason, 'end_turn')
  assert.equal(update(msg).usage.totalTokens, 6)
})

test('v2 replay completes before snapshots, resume without cursor skips history', async t => {
  const { client, home, server } = await fixture(t)
  const a = client()
  const sessionId = await open(a, home)
  a.request(12, 'session/prompt', promptParams(sessionId, 'hello'))
  const { messageId } = (await response(a, 12)).msg.result
  const { seen } = await a.readUntil(state('idle'))
  const chunks = updates(seen).filter(u => u.sessionUpdate.endsWith('_chunk'))
  assert.ok(chunks.length >= 4 && chunks.every(u => u.messageId))
  a.request(13, 'session/close', { sessionId })
  await response(a, 13)
  a.request(14, 'session/resume', { sessionId, replayFrom: { type: 'unknown' } })
  assert.equal((await response(a, 14)).msg.error.code, -32602)
  a.request(15, 'session/resume', { sessionId, replayFrom: { type: 'start' } })
  const replay = updates((await response(a, 15)).seen)
  assert.deepEqual(replay.map(u => u.sessionUpdate), [
    'user_message_chunk', 'agent_thought_chunk', 'agent_message_chunk',
    'replay_complete', 'usage_update', 'state_update'
  ])
  assert.equal(replay[0].messageId, messageId)
  assert.equal(replay.at(-1).state, 'idle')
  const b = await init(client())
  b.request(16, 'session/resume', { sessionId })
  const live = updates((await response(b, 16)).seen)
  assert.deepEqual(live.map(u => u.sessionUpdate), ['usage_update', 'state_update'])
  server.runExternalTurn(sessionId, 'remote')
  const events = (await b.readUntil(state('idle'))).seen
  assert.ok(events.some(m => update(m)?.content?.text === 'remote'))
  assert.ok(!events.some(m => m.method === 'session/push'))
})

test('v2 reports blocked forms, resumes with the answer and cancels on explicit close', async t => {
  const { client, home } = await fixture(t)
  const a = client()
  const sessionId = await open(a, home)
  a.request(12, 'session/prompt', promptParams(sessionId, 'ask?'))
  const { msg, seen } = await a.readUntil(m => m.method === 'elicitation/create')
  assert.ok(seen.some(state('requires_action')))
  assert.ok(updates(seen).some(u => u.sessionUpdate === 'tool_call_update'))
  a.send({ id: msg.id, result: { action: 'accept', content: { question_0: 'r' } } })
  await a.readUntil(state('idle'))
  a.request(13, 'session/prompt', promptParams(sessionId, 'approve?'))
  const req = (await a.readUntil(m => m.method === 'session/request_permission')).msg
  assert.ok(req.params.subject.toolCall.toolCallId)
  a.request(14, 'session/close', { sessionId })
  const closed = await response(a, 14)
  assert.ok(closed.seen.some(m => m.method === '$/cancel_request' && m.params.requestId === req.id))
  assert.equal(updates(closed.seen).at(-1).stopReason, 'cancelled')
  a.request(15, 'session/prompt', promptParams(sessionId, 'closed'))
  assert.equal((await response(a, 15)).msg.error.code, -32002)
})

test('v2 reconnect restores foreground state without counting earlier turns', async t => {
  const { client, server } = await fixture(t, { settings: { sharedServer: 'attach' } })
  const a = await init(client())
  const sessionId = 'active'
  const conv = server.makeConv(sessionId, {
    status: 'CASCADE_RUN_STATUS_RUNNING',
    steps: [
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        metadata: { modelUsage: { inputTokens: 800, outputTokens: 16 } } },
      { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { query: 'current' } },
      { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        metadata: { modelUsage: { inputTokens: 40, outputTokens: 6 } } }
    ]
  })
  a.request(12, 'session/resume', { sessionId })
  assert.ok((await response(a, 12)).seen.some(state('running')))
  await server.stop({ removeFile: false })
  await a.readUntil(state('unknown'))
  await server.start({ writeFile: true })
  await a.readUntil(state('running'))
  server.sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const idle = update((await a.readUntil(state('idle'))).msg)
  assert.equal(idle.usage.totalTokens, 46)
})

test('v2 empty replay, held prompts and disconnect', async t => {
  const { client, server, until } = await fixture(t, { server: { holdInsertion: true } })
  const sessionId = 'empty'
  server.makeConv(sessionId)
  const a = await init(client())
  a.request(11, 'session/resume', { sessionId, replayFrom: { type: 'start' } })
  assert.deepEqual(updates((await response(a, 11)).seen).map(u => u.sessionUpdate),
    ['replay_complete', 'state_update'])
  a.request(12, 'session/prompt', promptParams(sessionId, 'held'))
  await until(() => server.calls.some(c => c.method === 'SendUserCascadeMessage'))
  a.send({ method: 'session/cancel', params: { sessionId } })
  assert.equal((await response(a, 12)).msg.error.code, -32800)
  await a.readUntil(state('idle'))
  server.runExternalTurn(sessionId, 'other', 'done', { delayMs: 200 })
  await a.readUntil(state('running'))
  a.child.stdin.end()
  await until(() => a.child.exitCode !== null)
  assert.equal(server.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 1)
})

test('v2 keyed retries wait for insertion and reuse its ID after a new connection', async t => {
  const { client, server, home, until } = await fixture(t, { server: { holdInsertion: true } })
  const a = client()
  const sessionId = await open(a, home)
  const params = { ...promptParams(sessionId, 'same'), idempotencyKey: 'private-test-key' }
  const sends = () => server.calls.filter(c => c.method === 'SendUserCascadeMessage')
  a.request(12, 'session/prompt', params)
  a.request(13, 'session/prompt', params)
  await until(() => sends().length)
  a.request(14, 'session/options', { cwd: home })
  assert.deepEqual((await response(a, 14)).seen.map(m => m.id), [14])
  const conv = server.conversations.get(sessionId)
  const { items, clientMessageId } = sends()[0].body
  assert.ok(!JSON.stringify(sends()).includes(params.idempotencyKey))
  conv.steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { items, clientMessageId } })
  server.sendStepsUpdate(conv, [0], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  const first = await response(a, 12)
  const retry = await response(a, 13)
  assert.equal(first.msg.result.messageId, clientMessageId)
  assert.deepEqual(retry.msg.result, first.msg.result)
  assert.ok(!JSON.stringify(first.seen).includes(params.idempotencyKey))
  a.child.stdin.end()
  const b = await init(client())
  b.request(15, 'session/resume', { sessionId })
  await response(b, 15)
  b.request(16, 'session/prompt', params)
  const resumed = await response(b, 16)
  assert.deepEqual(resumed.msg.result, first.msg.result)
  assert.equal(resumed.seen.length, 1)
  assert.equal(sends().length, 1)
})

test('v2 validates keys, forgets failures and distinguishes deliberate repeats', async t => {
  const { client, home, server } = await fixture(t)
  const a = client()
  const sessionId = await open(a, home)
  const submit = async (idempotencyKey, text = 'hold') => {
    a.request(12, 'session/prompt', { ...promptParams(sessionId, text), idempotencyKey })
    return (await response(a, 12)).msg
  }
  for (const key of ['', 123, false, {}, '😀'.repeat(256)]) {
    assert.equal((await submit(key)).error.code, -32602)
  }
  const conv = server.conversations.get(sessionId)
  server.conversations.delete(sessionId)
  assert.ok((await submit('retry')).error)
  server.conversations.set(sessionId, conv)
  const first = (await submit('retry')).result
  assert.ok(first.messageId)
  assert.deepEqual((await submit('retry')).result, first)
  const ids = [first.messageId]
  for (const key of ['Retry', '😀'.repeat(255), null, undefined]) {
    ids.push((await submit(key)).result.messageId)
  }
  assert.equal(new Set(ids).size, 5)
  assert.equal(conv.steps.length, 5)
  const rename = await submit('local', '/rename Example')
  assert.deepEqual((await submit('local', '/rename Example')).result, rename.result)
  assert.equal(server.calls.filter(c => c.method === 'UpdateConversationAnnotations').length, 1)
})

test('v2 rejects unsupported mixed content and reports checkpoint failures after insertion',
  async t => {
    const opts = {}
    const { client, server, home } = await fixture(t, { server: opts })
    const a = client()
    const sessionId = await open(a, home)
    const params = promptParams(sessionId, 'hello')
    params.prompt.push({ type: 'audio', mimeType: 'audio/wav', data: 'YWJj' })
    a.request(12, 'session/prompt', params)
    assert.equal((await response(a, 12)).msg.error.code, -32602)
    assert.ok(!server.calls.some(c => c.method === 'SendUserCascadeMessage'))
    for (const compact of ['done', 'error']) {
      opts.compact = compact
      a.request(13, 'session/prompt', promptParams(sessionId, '/compact'))
      const { msg, seen } = await a.readUntil(state('idle'))
      assert.ok(seen.some(m => m.id === 13 && m.result.messageId))
      if (compact === 'error') {
        assert.equal(update(msg).stopReason, 'error')
        assert.match(update(msg).error.message, /compaction/i)
      } else {
        assert.ok(updates(seen).some(u => u.content?.text === 'Context compacted.'))
        assert.equal(update(msg).stopReason, 'end_turn')
      }
    }
  })

test('v2 shows an automatic checkpoint failure without failing the continuing turn', async t => {
  const { client, home, server } = await fixture(t)
  const a = client()
  const sessionId = await open(a, home)
  a.request(12, 'session/prompt', promptParams(sessionId, 'hold'))
  await response(a, 12)
  const conv = server.conversations.get(sessionId)
  const step = { type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_RUNNING' }
  conv.steps.push(step)
  server.sendStepsUpdate(conv, [1])
  step.status = 'CORTEX_STEP_STATUS_ERROR'
  server.sendStepsUpdate(conv, [1])
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'continued' }
  })
  server.sendStepsUpdate(conv, [2], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { msg, seen } = await a.readUntil(state('idle'))
  assert.equal(update(msg).stopReason, 'end_turn')
  const tools = updates(seen).filter(u => u.toolCallId)
  assert.deepEqual(tools.map(u => u.status), ['in_progress', 'failed'])
  assert.ok(tools.every(u => u.sessionUpdate === 'tool_call_update'))
  assert.equal(tools[0].toolCallId, tools[1].toolCallId)
  assert.ok(updates(seen).some(u => u.content?.text === 'continued'))
})
