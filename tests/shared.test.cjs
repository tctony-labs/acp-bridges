const { test } = require('node:test')
const assert = require('node:assert/strict')
const { once } = require('node:events')
const { fixture, promptParams } = require('./harness/client.cjs')

const form = m => m.method === 'elicitation/create'
const permission = m => m.method === 'session/request_permission'
const withdrawn = m => m.method === '$/cancel_request'
const interactions = server => server.calls.filter(c => c.method === 'HandleCascadeUserInteraction')

test('three concurrent questions withdraw individually without affecting permissions', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  for (const i of [0, 1, 2]) {
    conv.steps.push({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: 'CORTEX_STEP_STATUS_WAITING',
      metadata: { toolCall: { id: 'ask-' + i } },
      requestedInteraction: { askQuestion: { questions: [{ question: 'Pick' }] } }
    })
  }
  server.sendStepsUpdate(conv, [0, 1, 2], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  const forms = []
  for (let i = 0; i < 3; i++) forms.push((await a.readUntil(form)).msg)
  assert.equal(new Set(forms.map(f => f.id)).size, 3)
  const index = server.triggerApprovalStep(sessionId)
  const approval = (await a.readUntil(permission)).msg

  for (const i of [1, 0, 2]) {
    conv.steps[i].status = 'CORTEX_STEP_STATUS_DONE'
    delete conv.steps[i].requestedInteraction
    server.sendStepsUpdate(conv, [i])
    const { msg } = await a.readUntil(withdrawn)
    assert.deepEqual(msg.params, { requestId: forms[i].id })
    a.send({ id: forms[i].id, result: { action: 'decline' } })
    server.sendStepsUpdate(conv, [i])
  }
  server.resolveApprovalExternally(sessionId, index)
  assert.equal((await a.readUntil(withdrawn)).msg.params.requestId, approval.id)
  assert.equal(interactions(server).length, 0)
})

test('two live clients can answer the same Ask and only the first answer counts', async t => {
  const { client, home, server } = await fixture(t)
  const a = client()
  const b = client()
  const { sessionId } = await a.open()
  await b.handshake()
  b.request(8, 'session/resume', { sessionId, cwd: home })
  assert.ok((await b.readUntil(m => m.id === 8)).msg.result)
  a.request(9, 'session/prompt', promptParams(sessionId, 'ask?'))
  const first = (await a.readUntil(form)).msg
  const { msg: second, seen } = await b.readUntil(form)
  assert.equal(first.params.toolCallId, second.params.toolCallId)
  assert.ok(seen.some(m => m.params?.update?.content?.text === 'ask?'))
  b.send({ id: second.id, result: { action: 'accept', content: { question_0: 'b' } } })
  assert.equal((await a.readUntil(withdrawn)).msg.params.requestId, first.id)
  a.send({ id: first.id, result: { action: 'cancel' } })
  await a.readUntil(m => m.id === 9)
  a.request(10, 'session/close', { sessionId })
  await a.readUntil(m => m.id === 10)
  assert.equal(interactions(server).length, 1)
  assert.equal(server.deleted.length, 0)
})

test('closing during a prompt only detaches and never answers or interrupts', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, 'session/prompt', promptParams(sessionId, 'approve?'))
  const { msg } = await a.readUntil(permission)
  a.send({ id: msg.id, result: { outcome: { outcome: 'selected', optionId: 'bad' } } })
  a.request(5, 'session/close', { sessionId })
  assert.ok((await a.readUntil(m => m.id === 5)).msg.result)
  const closed = once(a.child, 'close')
  a.child.stdin.end()
  await closed
  assert.equal(interactions(server).length, 0)
  assert.ok(!server.calls.some(c => c.method === 'CancelCascadeInvocation'))
})

test('tail-only reconnect reconciles a pending permission answered while offline', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  server.triggerApprovalStep(sessionId)
  const { msg } = await a.readUntil(permission)
  server.streamTailOnlyOnReconnect = true
  await server.restart({ newToken: 'rotated', newPid: process.pid })
  server.resolveApprovalExternally(sessionId, 0)
  server.runExternalTurn(sessionId, 'another', 'done', { delayMs: 0 })
  const { msg: cancel } = await a.readUntil(withdrawn)
  assert.equal(cancel.params.requestId, msg.id)
  a.send({ id: msg.id, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } })
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  assert.equal(interactions(server).length, 0)
})

test('a file permission is scoped to the requested file and only answered once', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  const absolutePathUri = 'file:///tmp/file'
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_VIEW_FILE',
    status: 'CORTEX_STEP_STATUS_WAITING',
    requestedInteraction: { filePermission: { absolutePathUri } }
  })
  server.sendStepsUpdate(conv, [0], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  const { msg } = await a.readUntil(permission)
  const result = { outcome: { outcome: 'selected', optionId: 'allow_always' } }
  a.send({ id: msg.id, result })
  a.send({ id: msg.id, result })
  await a.readUntil(m => m.params?.update?.status === 'completed')
  assert.equal(interactions(server).length, 1)
  assert.deepEqual(interactions(server)[0].body.interaction.filePermission, {
    absolutePathUri, scope: 'PERMISSION_SCOPE_CONVERSATION', allow: true
  })
})

test('Agent Shell steers without answering the form or ending the prompt', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { init } = await a.handshake()
  assert.equal(init.result._meta?.steering?.supported, true)
  a.request(3, 'session/new', { cwd: home, mcpServers: [] })
  const { sessionId } = (await a.readUntil(m => m.id === 3)).msg.result
  a.request(4, 'session/prompt', promptParams(sessionId, 'ask?'))
  const ask = (await a.readUntil(form)).msg
  a.request(5, '_session/steering', promptParams(sessionId, 'hold'))
  const reply = await a.readUntil(m => m.id === 5)
  assert.deepEqual(reply.msg.result, { outcome: 'injected' })

  const sends = server.calls.filter(c => c.method === 'SendUserCascadeMessage')
  assert.equal(sends.length, 2)
  assert.equal(sends[0].body.deliveryStrategy, undefined)
  const steer = sends[1].body
  assert.equal(steer.cascadeId, sessionId)
  assert.equal(steer.deliveryStrategy, 'MESSAGE_DELIVERY_STRATEGY_NEXT_INVOCATION')
  assert.deepEqual(steer.items, [{ text: 'hold' }])
  assert.ok(steer.clientMessageId && steer.clientMessageId !== sends[0].body.clientMessageId)
  assert.equal(interactions(server).length, 0)
  a.send({ id: ask.id, result: { action: 'accept', content: { question_0: 'b' } } })
  const end = await a.readUntil(m => m.id === 4)
  assert.equal(end.msg.result.stopReason, 'end_turn')
  const frames = [...reply.seen, ...end.seen]
  assert.ok(frames.some(m => m.params?.update?.content?.text === 'answer received'))
  assert.ok(!frames.some(m => m.params?.update?.sessionUpdate === 'user_message_chunk'))
  assert.ok(!frames.some(m => m.method === 'session/push' || withdrawn(m)))
  assert.ok(!server.calls.some(c => c.method === 'CancelCascadeInvocation'))
})

test('steering handles idle sessions, empty prompts and Connect failures', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, '_session/steering', {
    ...promptParams(sessionId, 'wait'), _meta: { steering: { idleBehavior: 'promptRequired' } }
  })
  assert.deepEqual((await a.readUntil(m => m.id === 4)).msg.result, { outcome: 'promptRequired' })
  server.triggerApprovalStep(sessionId)
  await a.readUntil(permission)
  a.request(5, '_session/steering', { sessionId, prompt: [] })
  assert.equal((await a.readUntil(m => m.id === 5)).msg.error.code, -32602)
  assert.ok(!server.calls.some(c => c.method === 'SendUserCascadeMessage'))

  server.conversations.delete(sessionId)
  a.request(6, '_session/steering', promptParams(sessionId, 'rejected'))
  assert.equal((await a.readUntil(m => m.id === 6)).msg.error.code, -32002)
})

test('only explicit steering can enter an external turn and never grants permission', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  server.triggerApprovalStep(sessionId)
  await a.readUntil(permission)
  a.request(50, 'session/prompt', promptParams(sessionId, 'do not inject'))
  assert.equal((await a.readUntil(m => m.id === 50)).msg.error?.code, -32000)
  assert.ok(!server.calls.some(c => c.method === 'SendUserCascadeMessage'))

  a.request(51, '_session/steering', promptParams(sessionId, 'hold'))
  assert.deepEqual((await a.readUntil(m => m.id === 51)).msg.result, { outcome: 'injected' })
  assert.equal(interactions(server).length, 0)
  a.send({ method: 'session/cancel', params: { sessionId } })
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  assert.equal(server.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 1)
})

test('Busy preserves two distinct identical turns and ignores late acknowledgements', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const push = m => m.method === 'session/push'
  const end = m => m.params?.update?.sessionUpdate === 'session_push_end'
  server.runExternalTurn(sessionId, 'same', 'one', { delayMs: 0 })
  const { msg: first } = await a.readUntil(push)
  await a.readUntil(end)
  a.send({ id: first.id, error: { code: -32000, message: 'Busy' } })
  server.runExternalTurn(sessionId, 'same', 'two', { delayMs: 0 })
  for (const answer of ['one', 'two']) {
    const { msg } = await a.readUntil(push)
    assert.notEqual(msg.id, first.id)
    a.send({ id: first.id, result: null })
    const { seen } = await a.readUntil(end)
    const text = seen.map(m => m.params?.update?.content?.text).filter(Boolean)
    assert.deepEqual(text, ['same', answer])
    a.send({ id: msg.id, result: null })
  }
})

test('simultaneous cancellation notifications interrupt the shared turn once', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(3, 'session/prompt', promptParams(sessionId, 'hold'))
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'available_commands_update')
  for (let i = 0; i < 2; i++) a.send({ method: 'session/cancel', params: { sessionId } })
  assert.equal((await a.readUntil(m => m.id === 3)).msg.result.stopReason, 'cancelled')
  assert.equal(server.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 1)
})

test('late tool results after cancellation update both clients without a new push', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const b = client()
  const { sessionId } = await a.open()
  await b.handshake()
  b.request(8, 'session/resume', { sessionId, cwd: home })
  assert.ok((await b.readUntil(m => m.id === 8)).msg.result)

  const push = m => m.method === 'session/push'
  const end = m => m.params?.update?.sessionUpdate === 'session_push_end'
  a.request(9, 'session/prompt', promptParams(sessionId, 'hold'))
  const { msg: first } = await b.readUntil(push)
  const conv = server.conversations.get(sessionId)
  const step = {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    metadata: { toolCall: { id: 'cmd' } },
    status: 'CORTEX_STEP_STATUS_RUNNING',
    runCommand: { commandLine: 'echo hi' }
  }
  conv.steps.push(step)
  server.sendStepsUpdate(conv, [1])
  for (const peer of [a, b]) {
    const { msg } = await peer.readUntil(m => m.params?.update?.sessionUpdate === 'tool_call')
    assert.equal(msg.params.update.toolCallId, 'cmd')
  }
  a.send({ method: 'session/cancel', params: { sessionId } })
  assert.equal((await a.readUntil(m => m.id === 9)).msg.result.stopReason, 'cancelled')
  await b.readUntil(end)
  b.send({ id: first.id, result: null })

  step.status = 'CORTEX_STEP_STATUS_DONE'
  step.runCommand.stdout = 'hi'
  server.sendStepsUpdate(conv, [1], {
    contextWindowUsage: { estimatedTokensUsed: 40, maxContextTokens: 1000 }
  })
  for (const peer of [a, b]) {
    const { seen } = await peer.readUntil(m => m.params?.update?.sessionUpdate === 'usage_update')
    assert.deepEqual(seen.map(m => m.method), ['session/update', 'session/update'])
    const result = seen[0].params.update
    assert.equal(result.sessionUpdate, 'tool_call_update')
    assert.equal(result.toolCallId, 'cmd')
    assert.equal(result.status, 'completed')
    assert.equal(result.content[0].content.text, 'hi')
  }

  a.request(10, 'session/prompt', promptParams(sessionId, 'next'))
  const { msg, seen } = await a.readUntil(m => m.id === 10)
  assert.equal(msg.result.stopReason, 'end_turn')
  assert.ok(!seen.some(m => push(m) || end(m)))
  const { msg: next } = await b.readUntil(push)
  const reply = await b.readUntil(end)
  assert.ok(reply.seen.some(m => m.params?.update?.content?.text === 'next'))
  b.send({ id: next.id, result: null })
})

test('a client without push support can still load the complete history', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  server.runExternalTurn(sessionId, 'external', 'reply', { delayMs: 0 })
  const { msg } = await a.readUntil(m => m.method === 'session/push')
  a.send({ id: msg.id, error: { code: -32601, message: 'Not implemented' } })
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  server.runExternalTurn(sessionId, 'second', 'again', { delayMs: 0 })
  a.request(15, 'session/load', { sessionId, cwd: home })
  const { seen } = await a.readUntil(m => m.id === 15)
  assert.ok(!seen.some(m => m.method === 'session/push'))
  const texts = seen.map(m => m.params?.update?.content?.text).filter(Boolean)
  assert.deepEqual(texts, ['external', 'reply', 'second', 'again'])
})
