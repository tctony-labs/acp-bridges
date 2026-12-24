const assert = require('node:assert/strict')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { test } = require('node:test')
const { setTimeout: delay } = require('node:timers/promises')
const { fixture, promptParams } = require('./harness/client.cjs')

test('reuses existing shared server without starting remote-control or agy acp', async t => {
  const { client, home, server, invocations } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  assert.ok(sessionId)
  assert.equal(invocations().length, 0)
  assert.ok(!fs.existsSync(path.join(home, '.agy-acp-bridge')))
  assert.ok(!a.stderr.includes(server.token))
})

test('auto-starts shared server via agy remote-control start and strips cmux', async t => {
  const { client, server, invocations, env } = await fixture(t, {
    writeDiscovery: false,
    stageDiscovery: true,
    settings: { sharedServer: 'auto-start' }
  })
  const cmuxKeys = [
    'CMUX_WORKSPACE_ID', 'CMUX_SURFACE_ID', 'CMUX_SOCKET_PATH',
    'CMUXD_UNIX_PATH', 'CMUX_ANTIGRAVITY_HOOKS_DISABLED'
  ]
  for (const k of cmuxKeys) env[k] = '1'
  const a = client()
  await a.open()
  const calls = invocations()
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ['remote-control', 'start'])
  assert.deepEqual(calls[0].cmuxKeys, ['CMUX_ANTIGRAVITY_HOOKS_DISABLED'])
  assert.equal(calls[0].hooksDisabled, '1')
  assert.equal(calls[0].insideEmacs, 'agent-shell')
  assert.ok(!a.stderr.includes(server.token))
})

test('concurrent clients trigger agy remote-control start only once', async t => {
  const { client, invocations } = await fixture(t, {
    writeDiscovery: false,
    stageDiscovery: true,
    fakeAgyMode: 'slow-start',
    settings: { sharedServer: 'auto-start' }
  })
  const a = client()
  const b = client()
  const [sa, sb] = await Promise.all([a.open(), b.open()])
  assert.notEqual(sa.sessionId, sb.sessionId)
  const starts = invocations().filter(x => x.args[0] === 'remote-control')
  assert.equal(starts.length, 1)
  assert.deepEqual(starts[0].args, ['remote-control', 'start'])
})

test('failed or disabled startup never falls back to standalone ACP', async t => {
  for (const [mode, pattern] of [
    ['fail-start', /remote-control start failed/],
    ['hang-start', /Timed out running/],
    ['no-discovery', /Timed out waiting/],
    ['off', /off/],
    ['attach', /attach/]
  ]) {
    const disabled = ['off', 'attach'].includes(mode)
    const f = await fixture(t, {
      writeDiscovery: false, startTimeoutMs: 400, fakeAgyMode: mode,
      settings: { sharedServer: disabled ? mode : 'auto-start' }
    })
    const { init } = await f.client().handshake()
    assert.match(init.error.message, pattern)
    const starts = disabled ? [] : [['remote-control', 'start']]
    assert.deepEqual(f.invocations().map(x => x.args), starts)
  }
})

test('Emacs prompt streams thinking, deduped response, usage, and sets model', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId, configOptions } = await a.open()
  const modelOpt = configOptions.find(o => o.id === 'model')
  assert.ok(modelOpt.options.some(o => o.value === 'gemini-4-hydrogen'))

  a.request(4, 'session/set_config_option', {
    sessionId,
    configId: 'model',
    value: 'gemini-4-hydrogen'
  })
  const setRes = await a.readUntil(m => m.id === 4)
  assert.equal(setRes.msg.result.configOptions.find(o => o.id === 'model').currentValue,
    'gemini-4-hydrogen')

  a.request(5, 'session/prompt', promptParams(sessionId, 'world'))
  const { msg, seen } = await a.readUntil(m => m.id === 5)
  assert.equal(msg.result.stopReason, 'end_turn')

  const updates = seen.filter(m => m.method === 'session/update').map(m => m.params.update)
  // Own prompt must not echo user_message_chunk.
  assert.equal(updates.filter(u => u.sessionUpdate === 'user_message_chunk').length, 0)
  const thought = updates
    .filter(u => u.sessionUpdate === 'agent_thought_chunk')
    .map(u => u.content.text).join('')
  assert.equal(thought, 'plan...done')
  const text = updates
    .filter(u => u.sessionUpdate === 'agent_message_chunk')
    .map(u => u.content.text).join('')
  // Duplicate frame must be deduplicated cleanly.
  assert.equal(text, 'Hello: world')
  const usageUpd = updates.find(u => u.sessionUpdate === 'usage_update')
  assert.deepEqual(usageUpd, { sessionUpdate: 'usage_update', used: 1200, size: 100000 })

  const sendCall = server.calls.find(c => c.method === 'SendUserCascadeMessage')
  assert.equal(sendCall.body.cascadeConfig.plannerConfig.requestedModel.model,
    'MODEL_PLACEHOLDER_M525')
})

test('CLI/Web external turn syncs via session/push, tools, and session_push_end', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()

  // Drain initial available_commands_update if emitted.
  await delay(50)
  server.runExternalTurn(sessionId, 'from terminal', 'terminal reply', { tool: 'ls -la' })

  const { msg: pushReq } = await a.readUntil(m => m.method === 'session/push')
  assert.equal(pushReq.params.sessionId, sessionId)

  const { seen } = await a.readUntil(
    m => m.params?.update?.sessionUpdate === 'session_push_end'
  )
  const updates = seen.filter(m => m.method === 'session/update').map(m => m.params.update)
  assert.equal(updates.find(u => u.sessionUpdate === 'user_message_chunk')?.content.text,
    'from terminal')
  assert.ok(updates.some(u => u.sessionUpdate === 'tool_call' && u.title === 'Run ls -la'))
  assert.ok(updates.some(u => u.sessionUpdate === 'tool_call_update' && u.status === 'completed'))
  assert.equal(updates.find(u => u.sessionUpdate === 'agent_message_chunk')?.content.text,
    'terminal reply')

  // Ack first push, then ensure a second external turn pushes cleanly.
  a.send({ id: pushReq.id, result: null })
  server.runExternalTurn(sessionId, 'from web', 'web reply')
  const { msg: pushReq2 } = await a.readUntil(m => m.method === 'session/push')
  const { seen: seen2 } = await a.readUntil(
    m => m.params?.update?.sessionUpdate === 'session_push_end'
  )
  a.send({ id: pushReq2.id, result: null })
  const u2 = seen2.filter(m => m.method === 'session/update').map(m => m.params.update)
  assert.equal(u2.find(u => u.sessionUpdate === 'user_message_chunk')?.content.text, 'from web')
  assert.equal(u2.find(u => u.sessionUpdate === 'agent_message_chunk')?.content.text, 'web reply')
})

test('v1 keeps replies separate when two steps share the same upstream message ID', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  a.request(42, 'session/prompt', promptParams(sessionId, 'hold'))
  await until(() => conv.steps.length === 1)

  const reply = response => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    plannerResponse: { messageId: 'shared', response }
  })
  conv.steps.push(reply('working'), {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
    status: 'CORTEX_STEP_STATUS_DONE',
    metadata: { toolCall: { id: 'tool' } },
    runCommand: { commandLine: 'pwd' }
  }, reply('fin'))
  server.sendStepsUpdate(conv, [1, 2, 3])
  conv.steps[3] = reply('finished')
  server.sendStepsUpdate(conv, [3], { status: 'CASCADE_RUN_STATUS_IDLE' })

  const { seen } = await a.readUntil(m => m.id === 42)
  const updates = seen.flatMap(m => m.params?.update ?? [])
  const messages = records => records.filter(u => u.sessionUpdate === 'agent_message_chunk')
  const live = messages(updates)
  assert.deepEqual(live.map(u => u.content.text), ['working', 'fin', 'ished'])
  assert.ok(updates.slice(updates.indexOf(live[0]) + 1, updates.indexOf(live[1]))
    .some(u => u.toolCallId))
  assert.notEqual(live[0].messageId, live[1].messageId)
  assert.equal(live[1].messageId, live[2].messageId)

  a.request(43, '_session/read', { sessionId })
  const { msg } = await a.readUntil(m => m.id === 43)
  const replay = messages(msg.result.updates)
  assert.deepEqual(replay.map(u => u.content.text), ['working', 'finished'])
  assert.deepEqual(replay.map(u => u.messageId), [live[0].messageId, live[1].messageId])
})

test('after end_turn a sparse update recovers the web query before its reply', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  a.request(42, 'session/prompt', promptParams(sessionId, 'hold'))
  await until(() => conv.steps.length === 1)
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'local reply' }
  })
  server.sendStepsUpdate(conv, [1], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { msg } = await a.readUntil(m => m.id === 42)
  assert.equal(msg.result.stopReason, 'end_turn')
  assert.ok(!server.calls.some(c => c.method === 'GetCascadeTrajectorySteps'))

  conv.steps.push(
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      userInput: { items: [{ text: 'web query' }], clientMessageId: 'remote' }
    },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'web reply' } }
  )
  // The delta repeats the previous answer and skips the new user step at index 2.
  server.sendStepsUpdate(conv, [1, 3], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  server.sendStepsUpdate(conv, [3], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const { seen } = await a.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  assert.deepEqual(seen.map(m => m.params.update?.sessionUpdate ?? m.method), [
    'session/push', 'user_message_chunk', 'agent_message_chunk', 'session_push_end'
  ])
  assert.equal(seen[1].params.update.content.text, 'web query')
  assert.equal(seen[2].params.update.content.text, 'web reply')
  a.send({ id: seen[0].id, result: null })
  const reads = server.calls.filter(c => c.method === 'GetCascadeTrajectorySteps')
  assert.deepEqual(reads.map(c => c.body.stepOffset), [2])
})

test('a web input inserted during a local prompt opens a push before its reply', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  a.request(42, 'session/prompt', promptParams(sessionId, 'hold'))
  await until(() => conv.steps.length === 1)

  // Remote Control can insert a user step in the same execution without an idle event.
  conv.steps.push(
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'local reply' } },
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      metadata: { isInterruptingStep: true, remoteControlDetails: {} },
      userInput: { items: [{ text: 'web query' }], clientMessageId: 'remote' }
    }
  )
  server.sendStepsUpdate(conv, [1, 2], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  const { seen } = await a.readUntil(m => m.params?.update?.sessionUpdate === 'user_message_chunk')
  const frames = seen.filter(m => m.params?.update?.sessionUpdate !== 'available_commands_update')
  assert.deepEqual(frames.map(m => m.method ?? m.id), [
    'session/update', 42, 'session/push', 'session/update'
  ])
  assert.equal(frames[0].params.update.content.text, 'local reply')
  assert.equal(frames[1].result.stopReason, 'end_turn')
  assert.equal(frames[3].params.update.content.text, 'web query')

  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'web reply' }
  })
  server.sendStepsUpdate(conv, [2, 3], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const end = m => m.params?.update?.sessionUpdate === 'session_push_end'
  const tail = await a.readUntil(end)
  assert.deepEqual(tail.seen.map(m => m.params.update.sessionUpdate), [
    'agent_message_chunk', 'session_push_end'
  ])
  assert.equal(tail.seen[0].params.update.content.text, 'web reply')
  a.send({ id: frames[2].id, result: null })
  assert.ok(!server.calls.some(c => c.method === 'CancelCascadeInvocation'))
})

test('Emacs Busy rejection of session/push buffers updates and retries when ready', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  await delay(40)

  server.runExternalTurn(sessionId, 'queued msg', 'queued reply', { delayMs: 0 })
  const { msg: firstPush } = await a.readUntil(m => m.method === 'session/push')
  // Simulate Emacs busy rejecting the push!
  a.send({ id: firstPush.id, error: { code: -32000, message: 'Busy' } })

  // Bridge must retry with a new session/push and replay the buffered updates.
  const { msg: retryPush } = await a.readUntil(
    m => m.method === 'session/push' && m.id !== firstPush.id
  )
  const { seen } = await a.readUntil(
    m => m.params?.update?.sessionUpdate === 'session_push_end'
  )
  a.send({ id: retryPush.id, result: null })
  const updates = seen.filter(m => m.method === 'session/update').map(m => m.params.update)
  assert.equal(updates.find(u => u.sessionUpdate === 'user_message_chunk')?.content.text,
    'queued msg')
  assert.equal(updates.find(u => u.sessionUpdate === 'agent_message_chunk')?.content.text,
    'queued reply')
})

const isInteraction = m =>
  m.method === 'elicitation/create' || m.method === 'session/request_permission'

test('askQuestion uses a form and preserves option IDs, custom text and skips', async t => {
  const options = [{ id: 'a', text: 'First' }, { id: 'b', text: 'Second' }]
  const questions = [
    { question: 'Pick one', options },
    { question: 'Pick several', options, isMultiSelect: true },
    { question: 'Notes' },
    { question: 'Optional', options }
  ]
  const { client, server } = await fixture(t, { server: { questions } })
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, 'session/prompt', promptParams(sessionId, 'ask?'))
  const { msg, seen } = await a.readUntil(isInteraction)
  assert.equal(msg.method, 'elicitation/create')
  assert.equal(msg.params.mode, 'form')
  assert.equal(msg.params.sessionId, sessionId)
  assert.equal(msg.params.toolCallId, 'form-1')
  assert.ok(seen.some(m => m.params?.update?.toolCallId === msg.params.toolCallId))
  const fields = msg.params.requestedSchema.properties
  assert.equal(fields.question_0.title, 'Pick one')
  assert.deepEqual(fields.question_0.oneOf[1], { const: 'b', title: 'Second' })
  assert.equal(fields.question_0_custom._meta._askUserQuestionCustomAnswer.questionId,
    'question_0')
  assert.deepEqual(fields.question_1.items.anyOf, fields.question_0.oneOf)
  assert.equal(fields.question_2.type, 'string')
  const content = {
    question_0: 'b', question_1: ['a', 'b'], question_1_custom: 'more', question_2: '备注'
  }
  a.send({ id: msg.id, result: { action: 'accept', content } })
  assert.equal((await a.readUntil(m => m.id === 4)).msg.result.stopReason, 'end_turn')
  const calls = server.calls.filter(c => c.method === 'HandleCascadeUserInteraction')
  assert.equal(calls.length, 1)
  const answer = calls[0].body.interaction
  assert.equal(answer.trajectoryId, 'traj-' + sessionId)
  assert.equal(answer.stepIndex, 1)
  assert.equal(answer.permission, undefined)
  const responses = answer.askQuestion.responses
  assert.deepEqual(responses[0].selectedOptionIds, ['b'])
  assert.deepEqual(responses[1].selectedOptionIds, ['a', 'b'])
  assert.equal(responses[1].writeInResponse, 'more')
  assert.equal(responses[2].writeInResponse, '备注')
  assert.equal(responses[3].skipped, true)
})

test('elicitation passes through form schema and typed content; ask cancellation stays distinct',
  async t => {
    const { client, server } = await fixture(t)
    const a = client()
    const { sessionId } = await a.open()
    const answers = () => server.calls.filter(c => c.method === 'HandleCascadeUserInteraction')
    a.request(4, 'session/prompt', promptParams(sessionId, 'form?'))
    const { msg: form } = await a.readUntil(isInteraction)
    assert.equal(form.method, 'elicitation/create')
    assert.equal(form.params.message, 'Set count')
    assert.equal(form.params.requestedSchema.properties.count.type, 'integer')
    a.send({ id: form.id, result: { action: 'accept', content: { count: 0 } } })
    await a.readUntil(m => m.id === 4)
    assert.deepEqual(answers()[0].body.interaction.elicitation, {
      action: 'accept', contentJson: '{"count":0}'
    })
    a.request(5, 'session/prompt', promptParams(sessionId, 'ask?'))
    const { msg: ask } = await a.readUntil(isInteraction)
    a.send({ id: ask.id, result: { action: 'cancel' } })
    await a.readUntil(m => m.id === 5)
    assert.deepEqual(answers()[1].body.interaction.askQuestion, { cancelled: true })
  })

test('askQuestion remains answerable after disconnect and skips unsupported clients', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, 'session/prompt', promptParams(sessionId, 'ask?'))
  const { msg: original } = await a.readUntil(isInteraction)
  assert.equal(original.method, 'elicitation/create')
  const closed = once(a.child, 'close')
  a.child.stdin.end()
  await closed

  const b = client()
  await b.handshake({ protocolVersion: 1, clientCapabilities: {} })
  b.request(10, 'session/load', { sessionId, cwd: home })
  const { seen } = await b.readUntil(m => m.method === 'session/push')
  assert.ok(!seen.some(isInteraction))
  const disconnected = once(b.child, 'close')
  b.child.stdin.end()
  await disconnected

  const c = client()
  await c.handshake()
  c.request(11, 'session/resume', { sessionId, cwd: home })
  const { msg } = await c.readUntil(isInteraction)
  assert.equal(msg.method, 'elicitation/create')
  assert.equal(msg.params.toolCallId, original.params.toolCallId)
  c.send({ id: msg.id, result: { action: 'accept', content: { question_0: 'invalid' } } })
  await delay(50)
  assert.ok(!server.calls.some(c => c.method === 'HandleCascadeUserInteraction'))
})

test('external questions follow their tool call and a late form response is ignored', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_GENERIC',
    status: 'CORTEX_STEP_STATUS_WAITING',
    requestedInteraction: { askQuestion: { questions: [{ question: 'Your suggestion?' }] } }
  })
  server.sendStepsUpdate(conv, [0], { status: 'CASCADE_RUN_STATUS_RUNNING' })
  const { msg: push } = await a.readUntil(m => m.method === 'session/push')
  const { msg: form, seen } = await a.readUntil(isInteraction)
  assert.equal(form.method, 'elicitation/create')
  assert.ok(seen.some(m => m.params?.update?.toolCallId === form.params.toolCallId))

  conv.steps[0].status = 'CORTEX_STEP_STATUS_DONE'
  delete conv.steps[0].requestedInteraction
  server.sendStepsUpdate(conv, [0], { status: 'CASCADE_RUN_STATUS_IDLE' })
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  a.send({ id: push.id, result: null })
  a.send({ id: form.id, result: { action: 'decline' } })
  a.request(10, 'session/prompt', promptParams(sessionId, 'continue'))
  assert.equal((await a.readUntil(m => m.id === 10)).msg.result.stopReason, 'end_turn')
  assert.ok(!server.calls.some(c => c.method === 'HandleCascadeUserInteraction'))
})

test('multi-client approvals: Emacs approves, external resolves, disconnect safe', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()

  // 1) Emacs approves a permission step.
  a.request(4, 'session/prompt', promptParams(sessionId, 'approve?'))
  const { msg: permReq } = await a.readUntil(m => m.method === 'session/request_permission')
  assert.ok(permReq.params.options.some(o => o.optionId === 'allow_once'))
  a.send({ id: permReq.id, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } })
  const { msg: done1, seen: seen1 } = await a.readUntil(m => m.id === 4)
  assert.equal(done1.result.stopReason, 'end_turn')
  const ans1 = server.calls.filter(c => c.method === 'HandleCascadeUserInteraction')
  assert.equal(ans1.length, 1)
  assert.equal(ans1[0].body.interaction.permission.allow, true)
  assert.equal(ans1[0].body.interaction.trajectoryId, 'traj-' + sessionId)
  assert.ok(seen1.some(m => m.params?.update?.content?.text === 'approved-done'))

  // 2) External client (CLI/Web) resolves first -> late Emacs reply ignored.
  a.request(5, 'session/prompt', promptParams(sessionId, 'approve-cmd?'))
  const { msg: permReq2 } = await a.readUntil(m => m.method === 'session/request_permission')
  const waitingIdx = server.conversations.get(sessionId).steps
    .findIndex(s => s.status === 'CORTEX_STEP_STATUS_WAITING')
  server.resolveApprovalExternally(sessionId, waitingIdx, true)
  const { msg: done2, seen: seen2 } = await a.readUntil(m => m.id === 5)
  assert.equal(done2.result.stopReason, 'end_turn')
  assert.ok(seen2.some(m => m.params?.update?.sessionUpdate === 'tool_call_update' &&
    m.params?.update?.status === 'completed'))
  // Late stale reply from Emacs must NOT call HandleCascadeUserInteraction again!
  a.send({ id: permReq2.id, result: { outcome: { outcome: 'selected', optionId: 'reject_once' } } })
  await delay(50)
  assert.equal(server.calls.filter(c => c.method === 'HandleCascadeUserInteraction').length, 1)

  // 3) Emacs disconnects while approval is pending -> must NOT send reject to Shared Server.
  a.request(6, 'session/prompt', promptParams(sessionId, 'approve?'))
  await a.readUntil(m => m.method === 'session/request_permission')
  const closed = once(a.child, 'close')
  a.child.stdin.end()
  await closed
  await delay(80)
  assert.equal(server.calls.filter(c => c.method === 'HandleCascadeUserInteraction').length, 1)
  const stillWaiting = server.conversations.get(sessionId).steps
    .findIndex(s => s.status === 'CORTEX_STEP_STATUS_WAITING')
  assert.ok(stillWaiting >= 0)
  // CLI/Web can still approve it!
  server.resolveApprovalExternally(sessionId, stillWaiting, true)
  await until(() => server.conversations.get(sessionId).status === 'CASCADE_RUN_STATUS_IDLE')
})

test('load restores a detached approval', async t => {
  const { client, home, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, 'session/prompt', promptParams(sessionId, 'approve?'))
  const { msg: original } = await a.readUntil(m => m.method === 'session/request_permission')

  const b = client()
  await b.handshake()
  const params = { sessionId, cwd: home }
  const closed = once(a.child, 'close')
  a.child.stdin.end()
  await closed
  b.request(11, 'session/load', params)
  const { msg: loaded, seen } = await b.readUntil(m => m.id === 11)
  assert.ok(loaded.result, loaded.error?.message)
  assert.ok(seen.some(m => m.params?.update?.content?.text === 'approve?'))
  const { msg: permission } = await b.readUntil(m => m.method === 'session/request_permission')
  assert.equal(permission.params.toolCall.toolCallId, original.params.toolCall.toolCallId)
  const { msg: push } = await b.readUntil(m => m.method === 'session/push')
  b.send({
    id: permission.id,
    result: { outcome: { outcome: 'selected', optionId: 'allow_once' } }
  })
  const { seen: updates } = await b.readUntil(
    m => m.params?.update?.sessionUpdate === 'session_push_end'
  )
  assert.ok(updates.some(m => m.params?.update?.content?.text === 'approved-done'))
  assert.ok(!updates.some(m => m.method === 'session/request_permission'))
  b.send({ id: push.id, result: null })
  assert.equal(server.calls.filter(c => c.method === 'HandleCascadeUserInteraction').length, 1)
  assert.equal(server.calls.filter(c => c.method === 'SendUserCascadeMessage').length, 1)
  assert.ok(!server.calls.some(c => c.method === 'CancelCascadeInvocation'))

  b.request(12, 'session/prompt', promptParams(sessionId, 'continue'))
  assert.equal((await b.readUntil(m => m.id === 12)).msg.result.stopReason, 'end_turn')
})

test('resume takes over a running prompt without replay and can cancel it', async t => {
  const { client, home, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, 'session/prompt', promptParams(sessionId, 'hold'))
  await until(() => server.conversations.get(sessionId).status === 'CASCADE_RUN_STATUS_RUNNING')
  const closed = once(a.child, 'close')
  a.child.stdin.end()
  await closed

  const b = client()
  await b.handshake()
  b.request(10, 'session/resume', { sessionId, cwd: home })
  const { msg, seen } = await b.readUntil(m => m.id === 10)
  assert.ok(msg.result, msg.error?.message)
  assert.ok(!seen.some(m => m.params?.update?.sessionUpdate === 'user_message_chunk'))
  const { msg: push } = await b.readUntil(m => m.method === 'session/push')
  assert.ok(!server.calls.some(c => c.method === 'CancelCascadeInvocation'))
  b.send({ method: 'session/cancel', params: { sessionId } })
  await b.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  b.send({ id: push.id, result: null })
  assert.equal(server.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 1)
  b.request(11, 'session/close', { sessionId })
  assert.deepEqual((await b.readUntil(m => m.id === 11)).msg.result, {})
})

test('failed takeover preserves the detached turn and allows a retry', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(4, 'session/prompt', promptParams(sessionId, 'approve?'))
  await a.readUntil(m => m.method === 'session/request_permission')
  const closed = once(a.child, 'close')
  a.child.stdin.end()
  await closed

  const conv = server.conversations.get(sessionId)
  const b = client()
  await b.handshake()
  conv.failStream = true
  b.request(10, 'session/load', { sessionId, cwd: home })
  assert.match((await b.readUntil(m => m.id === 10)).msg.error.message, /Snapshot failed/)

  conv.failStream = false
  const c = client()
  await c.handshake()
  c.request(11, 'session/resume', { sessionId, cwd: home })
  assert.ok((await c.readUntil(m => m.id === 11)).msg.result)
  await c.readUntil(m => m.method === 'session/request_permission')
  const { msg: push } = await c.readUntil(m => m.method === 'session/push')
  const index = conv.steps.findIndex(s => s.requestedInteraction)
  server.resolveApprovalExternally(sessionId, index, true)
  await c.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  c.send({ id: push.id, result: null })
  assert.ok(!server.calls.some(c => c.method === 'HandleCascadeUserInteraction'))
})

test('3-way cancellation works from Emacs (own & external turns) and from CLI/Web', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()

  // 1) Emacs cancels its own turn.
  a.request(4, 'session/prompt', promptParams(sessionId, 'hold'))
  await delay(40)
  a.send({ method: 'session/cancel', params: { sessionId } })
  const { msg: res1 } = await a.readUntil(m => m.id === 4)
  assert.equal(res1.result.stopReason, 'cancelled')
  assert.equal(server.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 1)

  // 2) CLI/Web cancels a turn started by Emacs.
  a.request(5, 'session/prompt', promptParams(sessionId, 'hold'))
  await delay(40)
  server.cancelExternally(sessionId)
  const { msg: res2 } = await a.readUntil(m => m.id === 5)
  assert.equal(res2.result.stopReason, 'cancelled')

  // 3) Emacs cancels an external turn started from CLI/Web.
  server.runExternalTurn(sessionId, 'long cli task', 'never', { delayMs: 2000 })
  const { msg: pushReq } = await a.readUntil(m => m.method === 'session/push')
  a.send({ method: 'session/cancel', params: { sessionId } })
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'session_push_end')
  a.send({ id: pushReq.id, result: null })
  assert.equal(server.calls.filter(c => c.method === 'CancelCascadeInvocation').length, 2)
})

test('shared server restart rotates PID/port/token and reconnects with catch-up', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()

  // Complete turn 1 before restart.
  a.request(4, 'session/prompt', promptParams(sessionId, 'before'))
  const { msg: r1 } = await a.readUntil(m => m.id === 4)
  assert.equal(r1.result.stopReason, 'end_turn')

  // Restart Shared Server on a brand-new port with new CSRF token & PID,
  // and simulate a missed external turn that only sends tail step on reconnect!
  const newToken = 'secret-csrf-token-rotated'
  const oldPort = server.port
  server.streamTailOnlyOnReconnect = true
  await server.restart({ newToken, newPid: process.pid })
  assert.notEqual(server.port, oldPort)

  // Add 2 steps while disconnected (user + assistant) so backfill catches up both!
  const conv = server.conversations.get(sessionId)
  conv.steps.push(
    {
      type: 'CORTEX_STEP_TYPE_USER_INPUT',
      status: 'CORTEX_STEP_STATUS_DONE',
      userInput: { items: [{ text: 'missed while down' }], clientMessageId: 'ext-missed' }
    },
    {
      type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
      status: 'CORTEX_STEP_STATUS_DONE',
      plannerResponse: { response: 'caught up reply', messageId: 'm-missed' }
    }
  )

  const { msg: pushReq } = await a.readUntil(m => m.method === 'session/push')
  const { seen } = await a.readUntil(
    m => m.params?.update?.sessionUpdate === 'session_push_end'
  )
  a.send({ id: pushReq.id, result: null })
  const updates = seen.filter(m => m.method === 'session/update').map(m => m.params.update)
  assert.equal(updates.find(u => u.sessionUpdate === 'user_message_chunk')?.content.text,
    'missed while down')
  assert.equal(updates.find(u => u.sessionUpdate === 'agent_message_chunk')?.content.text,
    'caught up reply')
  // Previously emitted turn 1 must NOT be duplicated!
  assert.ok(!updates.some(u => u.content?.text?.includes('Hello: before')))

  // Subsequent prompt works on the rotated server too.
  a.request(5, 'session/prompt', promptParams(sessionId, 'after'))
  const { msg: r2 } = await a.readUntil(m => m.id === 5)
  assert.equal(r2.result.stopReason, 'end_turn')
})

test('session/list merges batches and tracks changes in per-process streams', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const b = client()
  await Promise.all([a.handshake(), b.handshake()])
  const steps = [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { query: 'history' } }]
  for (let i = 0; i < 101; i++) server.makeConv('history-' + i, { steps })
  server.makeConv('empty')
  server.makeConv('child', { steps, parentConversationId: 'history-0' })
  const subscriptions = () => server.calls.filter(c => c.method === 'JetboxSubscribeToSummaries')

  a.request(10, 'session/list', { cwd: 'relative/path' })
  assert.equal((await a.readUntil(m => m.id === 10)).msg.error.code, -32602)
  assert.equal(subscriptions().length, 0)
  a.request(11, 'session/list', {})
  b.request(12, 'session/list', { cwd: home })
  const all = (await a.readUntil(m => m.id === 11)).msg.result.sessions
  assert.equal(all.length, 101)
  assert.ok(all.every(s => s.sessionId.startsWith('history-')))
  assert.deepEqual((await b.readUntil(m => m.id === 12)).msg.result.sessions, all)
  assert.equal(subscriptions().length, 2)

  server.conversations.delete('history-0')
  server.publishSummaries({}, ['history-0'])
  const other = path.join(home, 'other')
  server.makeConv('new', { steps, cwd: other, title: 'New' })
  server.makeConv('history-1', { steps, title: 'Updated' })
  await delay(40)
  a.request(13, 'session/list', { cwd: home })
  const changed = (await a.readUntil(m => m.id === 13)).msg.result.sessions
  assert.equal(changed.length, 100)
  assert.ok(!changed.some(s => s.sessionId === 'history-0'))
  assert.equal(changed.find(s => s.sessionId === 'history-1').title, 'Updated')
  b.request(14, 'session/list', { cwd: other })
  assert.equal((await b.readUntil(m => m.id === 14)).msg.result.sessions[0].title, 'New')
  assert.equal(subscriptions().length, 2)
})

test('session/list retries after a failed stream and drops stale history on restart', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  await a.handshake()
  server.failSummaries = true
  a.request(10, 'session/list', {})
  assert.match((await a.readUntil(m => m.id === 10)).msg.error.message, /summaries failed/)
  server.failSummaries = false
  server.makeConv('old', { steps: [{}] })
  a.request(11, 'session/list', {})
  assert.equal((await a.readUntil(m => m.id === 11)).msg.result.sessions[0].sessionId, 'old')
  await server.restart({ newToken: 'changed', newPid: process.pid })
  server.conversations.clear()
  await delay(40)
  a.request(12, 'session/list', {})
  assert.deepEqual((await a.readUntil(m => m.id === 12)).msg.result.sessions, [])
})

test('session/list, load, resume, fork+load, set_title, close keep shared conv', async t => {
  const { client, server, home } = await fixture(t)
  const dirA = path.join(home, 'proj-a')
  const dirB = path.join(home, 'proj-b')
  fs.mkdirSync(dirA)
  fs.mkdirSync(dirB)

  server.makeConv('hist-1', {
    cwd: dirA,
    title: 'Saved Chat',
    steps: [
      {
        type: 'CORTEX_STEP_TYPE_USER_INPUT',
        status: 'CORTEX_STEP_STATUS_DONE',
        userInput: { items: [{ text: 'old q' }] }
      },
      {
        type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
        status: 'CORTEX_STEP_STATUS_DONE',
        plannerResponse: { response: 'old a', messageId: 'old-m' }
      }
    ]
  })
  server.makeConv('hist-2', { cwd: dirB, title: 'Other Dir', steps: [{}] })

  const a = client()
  await a.handshake()

  // session/list filtered and unfiltered
  a.request(10, 'session/list', { cwd: dirA })
  const listA = (await a.readUntil(m => m.id === 10)).msg.result.sessions
  assert.deepEqual(listA.map(s => s.sessionId), ['hist-1'])
  assert.equal(listA[0].title, 'Saved Chat')

  a.request(11, 'session/list', {})
  const listAll = (await a.readUntil(m => m.id === 11)).msg.result.sessions
  assert.equal(listAll.length, 2)

  // Missing session returns -32002
  a.request(12, 'session/load', { sessionId: 'missing', cwd: dirA })
  const missing = (await a.readUntil(m => m.id === 12)).msg
  assert.equal(missing.error.code, -32002)

  // session/load replays history BEFORE replying
  a.request(13, 'session/load', { sessionId: 'hist-1', cwd: dirA })
  const { seen: loadSeen } = await a.readUntil(m => m.id === 13)
  const loadUpdates = loadSeen.filter(m => m.method === 'session/update').map(m => m.params.update)
  assert.equal(
    loadUpdates.find(u => u.sessionUpdate === 'user_message_chunk')?.content.text, 'old q'
  )
  assert.equal(
    loadUpdates.find(u => u.sessionUpdate === 'agent_message_chunk')?.content.text, 'old a'
  )

  // session/set_title updates annotation
  a.request(14, 'session/set_title', { sessionId: 'hist-1', title: 'Renamed Chat' })
  assert.equal((await a.readUntil(m => m.id === 14)).msg.result.title, 'Renamed Chat')
  assert.equal(server.conversations.get('hist-1').title, 'Renamed Chat')

  // Another client can fork hist-1 and immediately call session/load on the fork!
  const b = client()
  await b.handshake()
  b.request(20, 'session/fork', { sessionId: 'hist-1', cwd: dirA, mcpServers: [] })
  const forkId = (await b.readUntil(m => m.id === 20)).msg.result.sessionId
  assert.notEqual(forkId, 'hist-1')
  b.request(21, 'session/load', { sessionId: forkId, cwd: dirA })
  const { seen: forkLoad } = await b.readUntil(m => m.id === 21)
  assert.ok(forkLoad.some(m => m.params?.update?.content?.text === 'old a'))

  // Explicit close detaches stream without deleting conversation on Shared Server
  a.request(15, 'session/close', { sessionId: 'hist-1' })
  assert.deepEqual((await a.readUntil(m => m.id === 15)).msg.result, {})
  assert.equal(server.deleted.length, 0)
  assert.ok(server.conversations.has('hist-1'))

  // session/resume attaches without replaying past steps
  b.request(22, 'session/resume', { sessionId: 'hist-1', cwd: dirA })
  const { seen: resumeSeen } = await b.readUntil(m => m.id === 22)
  assert.equal(
    resumeSeen.filter(m => m.params?.update?.sessionUpdate === 'agent_message_chunk').length,
    0
  )

  // Resuming a conversation with a pending WAITING approval re-emits permission after reply
  const waitingConv = server.makeConv('wait-1', {
    cwd: dirA,
    status: 'CASCADE_RUN_STATUS_RUNNING',
    steps: [{
      type: 'CORTEX_STEP_TYPE_RUN_COMMAND',
      status: 'CORTEX_STEP_STATUS_WAITING',
      metadata: { toolCall: { id: 'wait-tool-0' }, toolSummary: 'Run echo test' },
      runCommand: { commandLine: 'echo test', proposedCommandLine: 'echo test' },
      requestedInteraction: { runCommand: {} }
    }]
  })
  b.request(23, 'session/resume', { sessionId: waitingConv.id, cwd: dirA })
  const { msg: res23 } = await b.readUntil(m => m.id === 23)
  assert.ok(res23.result)
  const { msg: permAfterResume } = await b.readUntil(
    m => m.method === 'session/request_permission' && m.params?.sessionId === waitingConv.id
  )
  assert.equal(permAfterResume.params.toolCall.toolCallId, 'wait-tool-0')
})

test('does not log in or start a private agent on authentication failure', async t => {
  const { client, invocations } = await fixture(t, { server: { userStatusFail: true } })
  const a = client()
  const { init } = await a.handshake()
  assert.equal(init.error.code, -32000)
  assert.deepEqual(invocations(), [])
  a.request(3, 'session/new', {})
  assert.equal((await a.read()).error.message, 'Initialize first')
})

test('configuration rejects unknown choices and maps model variants to the next turn', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  for (const [configId, value] of [
    ['mode', 'turbo'], ['thought_level', 'unknown'], ['model', 'invalid'],
    ['model', '__proto__'], ['model', 'toString']
  ]) {
    a.request(10, 'session/set_config_option', { sessionId, configId, value })
    assert.equal((await a.readUntil(m => m.id === 10)).msg.error?.code, -32602)
  }
  a.request(11, 'session/set_model', { sessionId, modelId: 'gemini-4-hydrogen-medium' })
  const { msg } = await a.readUntil(m => m.id === 11)
  const opts = msg.result.configOptions
  assert.equal(opts.find(o => o.id === 'thought_level').currentValue, 'medium')
  a.request(12, 'session/prompt', {
    sessionId,
    prompt: [
      { type: 'text', text: 'input' }, { type: 'image', data: 'YWJj', mimeType: 'image/png' },
      { type: 'resource', resource: { text: 'attachment' } },
      { type: 'resource_link', uri: 'file:///tmp/a%20b' }
    ]
  })
  await a.readUntil(m => m.id === 12)
  const { body } = server.calls.find(c => c.method === 'SendUserCascadeMessage')
  assert.deepEqual(body.media, [{ mimeType: 'image/png', inlineData: 'YWJj' }])
  assert.deepEqual(body.items, [{ text: 'input' }, { text: 'attachment' }, { text: '@/tmp/a b' }])
  assert.equal(body.cascadeConfig.plannerConfig.requestedModel.model, 'MODEL_PLACEHOLDER_M526')
})

test('/usage queries quota without sending a prompt, including errors', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  a.request(30, 'session/prompt', promptParams(sessionId, '/usage'))
  const { seen } = await a.readUntil(m => m.id === 30)
  const content = seen.map(m => m.params?.update?.content?.text).join('')
  assert.ok(content.includes('Weekly Limit Remaining: 95%'))
  server.quotaEmpty = true
  a.request(31, 'session/prompt', promptParams(sessionId, '/usage'))
  assert.equal((await a.readUntil(m => m.id === 31)).msg.error.code, -32000)
  assert.ok(!server.calls.some(c => c.method === 'SendUserCascadeMessage'))
})

test('Connect stream handles split gzip frames and a terminal error', async t => {
  const { client, server, home } = await fixture(t, { server: { compressed: true } })
  const a = client()
  await a.handshake()
  const steps = [{ type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { query: '历史' } }]
  server.makeConv('gzip', { steps })
  a.request(10, 'session/load', { sessionId: 'gzip', cwd: home })
  const { seen } = await a.readUntil(m => m.id === 10)
  assert.ok(seen.some(m => m.params?.update?.content?.text === '历史'))
  server.makeConv('broken').endError = true
  a.request(11, 'session/load', { sessionId: 'broken', cwd: home })
  assert.equal((await a.readUntil(m => m.id === 11)).msg.error.code, -32000)
})
