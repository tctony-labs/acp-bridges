const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, prompt } = require('./harness/cursor.cjs')

test('streamed replies stay after intervening activity without stepCompleted', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const done = a.call('session/prompt', prompt(a.sessionId, 'go'))
  await a.wait(() => f.requests('SendAction').length)
  const text = value => f.delta({ textDelta: { text: value } })
  text('progress')
  const call = { callId: 't', toolCall: { shellToolCall: { args: { command: 'pwd' } } } }
  f.delta({ toolCallStarted: call })
  f.delta({ toolCallCompleted: call })
  text('after tool')
  f.delta({ thinkingDelta: { text: 'thinking' } })
  text('final')
  f.event({ conversationState: { tokenDetails: { usedTokens: 10, maxTokens: 100 } } })
  text(' answer')
  f.settle()
  assert.equal((await done).result.stopReason, 'end_turn')

  const messages = new Map()
  for (const update of a.updates()) {
    if (update.sessionUpdate !== 'agent_message_chunk') continue
    assert.ok(update.messageId)
    const previous = messages.get(update.messageId) ?? ''
    messages.set(update.messageId, previous + update.content.text)
  }
  assert.deepEqual([...messages.values()], ['progress', 'after tool', 'final answer'])
})

test('v2 retries, streamed tools, thoughts, plan and per-turn tokens', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const { sessionId } = a
  assert.equal(a.init.result.protocolVersion, 2)
  assert.ok(a.init.result.capabilities.session.prompt.image)
  assert.equal(a.configOptions[1].configId, 'context')
  assert.equal(a.configOptions[1].category, 'model_config')
  const send = key => a.call('session/prompt', { ...prompt(sessionId, 'hey'), idempotencyKey: key })
  const first = await send('one')
  assert.ok(first.result.messageId)
  assert.deepEqual((await send('one')).result, first.result)
  assert.equal(f.requests('SendAction').length, 1)
  f.delta({ thinkingDelta: { text: 'thinking' } })
  const shell = { args: { command: 'pwd' } }
  f.delta({ toolCallStarted: { callId: 't', toolCall: { shellToolCall: shell } } })
  f.delta({ toolCallDelta: { callId: 't', toolCallDelta: {
    shellToolCallDelta: { stdout: { content: 'output' } }
  } } })
  shell.result = { success: { stdout: 'output', exitCode: 0 } }
  f.delta({ toolCallCompleted: { callId: 't', toolCall: { shellToolCall: shell } } })
  const todos = [{ content: 'Do it', status: 'in_progress' }]
  f.delta({ toolCallCompleted: { callId: 'plan', toolCall: {
    updateTodosToolCall: { args: { todos } }
  } } })
  f.delta({ textDelta: { text: 'answer' } })
  f.event({ conversationState: { tokenDetails: { usedTokens: 42, maxTokens: 300000 } } })
  f.delta({ turnEnded: { inputTokens: '11', outputTokens: '5',
    cacheReadTokens: '4', cacheWriteTokens: '1', reasoningTokens: '2' } })
  f.settle()
  const ends = () => a.updates().filter(u => u.sessionUpdate === 'state_update' && u.stopReason)
  await a.wait(() => ends().length)
  assert.equal(ends()[0].usage.totalTokens, 21)
  assert.equal(ends()[0].usage.thoughtTokens, 2)
  assert.equal(a.updates().find(u => u.sessionUpdate === 'usage_update').used, 42)
  assert.equal(a.updates().find(u => u.sessionUpdate === 'plan').entries[0].status, 'in_progress')
  const updates = a.updates().filter(u => u.toolCallId === 't')
  assert.equal(updates[1].content[0].content.text, 'output')
  assert.equal(updates.at(-1).status, 'completed')
  assert.deepEqual(a.updates().filter(u => u.sessionUpdate.endsWith('_chunk'))
    .map(u => u.content.text), ['hey', 'thinking', 'answer'])
  assert.notEqual((await send('two')).result.messageId, first.result.messageId)
  f.settle('turn', { usage: { inputTokens: 2, outputTokens: 1 } })
  await a.wait(() => ends().length === 2)
  assert.equal(ends()[1].usage.totalTokens, 3)
  assert.ok(!a.frames.some(m => m.method === 'session/push'))
})

test('rejected steering or cancellation never resends, disconnect leaves work alive', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const p = prompt(sessionId, 'hello')
  const done = a.call('session/prompt', p)
  await a.wait(() => f.requests('SendAction').length)
  f.handlers.InterruptTurn = () => ({ interrupted: false })
  assert.ok((await a.call('session/cancel', { sessionId })).error)
  f.handlers.SendAction = () => ({ code: 'failed_precondition' })
  assert.ok((await a.call('_session/steering', p)).error)
  f.settle()
  assert.equal((await done).result.stopReason, 'end_turn')
  f.event({ turnStarted: { turnId: 'another' } })
  await a.wait(() => a.frames.some(m => m.method === 'session/push'))
  a.child.stdin.end()
  await a.done
  assert.equal(f.requests('SendAction').length, 2)
  assert.equal(f.requests('InterruptTurn').length, 1)
  assert.equal(f.requests('ShutdownDaemon').length, 0)
})

test('Busy keeps turns separate and late results do not reopen a turn', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const pushes = () => a.frames.filter(m => m.method === 'session/push')
  const ends = () => a.updates().filter(u => u.sessionUpdate === 'session_push_end')
  for (const turnId of ['first', 'second']) {
    f.event({ turnStarted: { turnId } })
    f.delta({ userMessageAppended: { userMessage: { messageId: turnId, text: 'same' } } })
    f.settle(turnId)
  }
  await a.wait(() => ends().length)
  assert.equal(pushes().length, 1)
  a.send({ id: pushes()[0].id, error: { code: -32000, message: 'Busy' } })
  await a.wait(() => ends().length === 2)
  a.send({ id: pushes()[1].id, result: {} })
  await a.wait(() => ends().length === 3)
  a.send({ id: pushes()[2].id, result: {} })
  f.delta({ toolCallCompleted: { callId: 'late', toolCall: { readToolCall: {} } } })
  await a.wait(() => a.updates().some(u => u.toolCallId === 'late'))
  assert.deepEqual(a.updates().filter(u => u.messageId).map(u => u.messageId),
    ['first', 'first', 'second'])
  assert.equal(pushes().length, 3)
})

function question(id) {
  const options = [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }]
  const questions = [
    { id: 'multi', prompt: 'Select', allowMultiple: true, options },
    { id: 'other', prompt: 'Explain' }
  ]
  return { interactionId: id, interactionQuery: {
    id: 'query-' + id, askQuestionInteractionQuery: { toolCallId: 'q', args: { questions } }
  } }
}

test('YOLO keeps forms, multiple choices and cross-client withdrawals independent', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const b = f.client()
  await b.init()
  const { sessionId } = a
  await b.call('session/resume', { sessionId, cwd: f.home })
  const forms = c => c.frames.filter(m => m.method === 'elicitation/create')
  const pending = [question('1'), question('2'), {
    interactionId: '3', execApproval: { operation: { shell: { command: 'hidden' } } }
  }]
  f.interactions(pending)
  f.interactions(pending)
  await b.wait(() => forms(b).length === 2 && forms(a).length === 2)
  const schema = forms(a)[0].params.requestedSchema
  assert.deepEqual(schema.properties.question_0.items.anyOf.map(o => o.const), ['a', 'b'])
  assert.equal(a.frames.some(m => m.method === 'session/request_permission'), false)
  assert.ok((await a.call('session/prompt', prompt(sessionId, 'do not answer'))).error)
  assert.equal(a.stderr().match(/execApproval/g).length, 1)
  assert.doesNotMatch(a.stderr(), /hidden/)
  const result = { action: 'accept', content: { question_0: ['b', 'a'], question_1: 'hello' } }
  const replies = () => f.requests('RespondToInteraction').map(r => r.params.interactionResponse)
  a.send({ id: forms(a)[0].id, result })
  await a.wait(() => replies().length === 1)
  assert.deepEqual(replies()[0].askQuestionInteractionResponse.result.success.answers, [
    { questionId: 'multi', selectedOptionIds: ['b', 'a'] },
    { questionId: 'other', selectedOptionIds: [], freeformText: 'hello' }
  ])
  f.interactions(pending.slice(1))
  const cancel = await b.wait(() => b.frames.find(m => m.method === '$/cancel_request'))
  assert.equal(cancel.params.requestId, forms(b)[0].id)
  b.send({ id: forms(b)[0].id, result })
  b.send({ id: forms(b)[1].id, result: { action: 'decline' } })
  await b.wait(() => replies().length >= 2)
  assert.equal(replies()[1].id, 'query-2')
  assert.ok(replies()[1].askQuestionInteractionResponse.result.rejected)
  assert.equal(f.requests('SendAction').length, 0)
})

test('MCP forms preserve types, retry submission errors and distinguish cancellation', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const schema = { type: 'object', properties: { n: { type: 'integer' } } }
  f.interactions([{ interactionId: 'id', mcpElicitation: { elicitation: {
    message: 'Choose', requestedSchemaJson: JSON.stringify(schema)
  } } }])
  const forms = () => a.frames.filter(m => m.method === 'elicitation/create')
  await a.wait(() => forms().length === 1)
  assert.deepEqual(forms()[0].params.requestedSchema, schema)
  f.handlers.RespondToInteraction = () => ({ code: 'unavailable' })
  a.send({ id: forms()[0].id, result: { action: 'accept', content: { n: 1 } } })
  await a.wait(() => forms().length === 2)
  f.handlers.RespondToInteraction = () => ({})
  a.send({ id: forms()[1].id, result: { action: 'cancel' } })
  await a.wait(() => f.requests('RespondToInteraction').length === 2)
  assert.deepEqual(f.requests('RespondToInteraction').map(c => c.params.mcpElicitation),
    [{ action: 1, content: { n: 1 } }, { action: 3 }])
})

test('reconnect restores pending forms and rejects unknown choices', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const forms = () => a.frames.filter(m => m.method === 'elicitation/create')
  f.interactions([question('old')])
  await a.wait(() => forms().length)
  f.handlers.WatchSessionInteractions = () => ({ snapshot: { interactions: [question('new')] } })
  f.disconnect()
  await a.wait(() => forms().length === 2)
  const invalid = { action: 'accept', content: { question_0: ['unknown'], question_1: 'text' } }
  a.send({ id: forms()[1].id, result: invalid })
  await a.wait(() => forms().length === 3)
  assert.equal(f.requests('RespondToInteraction').length, 0)
  a.send({ id: forms()[2].id, result: { action: 'cancel' } })
  await a.wait(() => f.requests('RespondToInteraction').length)
  assert.equal(f.requests('RespondToInteraction')[0].params.interactionId, 'new')
})

test('v2 retries reuse admitted message IDs across clients and restarts', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const { sessionId } = a
  const open = async () => {
    const client = f.client()
    await client.init(2)
    await client.call('session/resume', { sessionId, cwd: f.home })
    return client
  }
  const b = await open()
  const send = (client, idempotencyKey) => client.call('session/prompt', {
    ...prompt(sessionId, 'same text'), idempotencyKey
  })
  assert.equal((await send(a, {})).error?.code, -32602)
  assert.equal(f.requests('SendAction').length, 0)
  const { result } = await send(a, 'key-one')
  const { messageId } = result
  assert.equal(f.requests('SendAction')[0].params.action.userMessageAction.userMessage.messageId,
    messageId)
  assert.ok(!messageId.includes('key-one'))
  await b.wait(() => b.updates().some(u => u.messageId === messageId))
  assert.deepEqual((await send(b, 'key-one')).result, result)
  f.settle()
  f.sessions.get(sessionId).runningTurnId = undefined
  f.handlers.AttachSession = () => ({ conversationState: { recentUserMessageIds: [messageId] } })
  const c = await open()
  assert.deepEqual((await send(c, 'key-one')).result, result)
  assert.equal(f.requests('SendAction').length, 1)
  assert.notEqual((await send(c, 'key-two')).result.messageId, messageId)
  assert.equal(f.requests('SendAction').length, 2)
})

test('local turns settle without turnStarted and cancel survives send errors', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  f.handlers.SendAction = () => ({ turnId: 'fast', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' })
  const fast = a.call('session/prompt', prompt(sessionId, 'quick'))
  await a.wait(() => f.requests('SendAction').length === 1)
  f.settle('fast', { outcome: 'AGENT_HOST_TURN_OUTCOME_FAILED' })
  assert.ok((await fast).error)
  let release
  f.handlers.SendAction = () => new Promise(resolve => { release = resolve })
  const failed = a.call('session/prompt', prompt(sessionId, 'fail'))
  await a.wait(() => f.requests('SendAction').length === 2)
  const cancel = a.call('session/cancel', { sessionId })
  release({ code: 'unavailable' })
  assert.ok((await failed).error)
  assert.deepEqual((await cancel).result, {})
})

test('tool results preserve non-failure error text and read/search kinds', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  f.delta({ toolCallCompleted: { callId: 'ls1', toolCall: {
    lsToolCall: { args: { path: '/tmp' }, result: { error: { message: 'missing dir' } } }
  } } })
  f.delta({ toolCallCompleted: { callId: 'grep1', toolCall: {
    grepToolCall: { args: { path: '/tmp' }, result: { permissionDenied: { reason: 'blocked' } } }
  } } })
  await a.wait(() => a.updates().some(u => u.toolCallId === 'grep1'))
  const ls = a.updates().find(u => u.toolCallId === 'ls1')
  const grep = a.updates().find(u => u.toolCallId === 'grep1')
  assert.equal(ls.kind, 'read')
  assert.equal(ls.status, 'failed')
  assert.equal(ls.content[0].content.text, 'missing dir')
  assert.equal(grep.kind, 'search')
  assert.equal(grep.status, 'failed')
  assert.equal(grep.content[0].content.text, 'blocked')
})

test('single-choice form accepts empty selection with custom answer text', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const options = [{ id: 'a', label: 'One' }, { id: 'b', label: 'Two' }]
  f.interactions([{
    interactionId: 'custom-1',
    interactionQuery: {
      id: 'query-custom',
      askQuestionInteractionQuery: {
        toolCallId: 'q',
        args: { questions: [{ id: 'single', prompt: 'Pick one', options }] }
      }
    }
  }])
  const form = await a.wait(() => a.frames.find(m => m.method === 'elicitation/create'))
  a.send({
    id: form.id,
    result: { action: 'accept', content: { question_0: '', question_0_custom: 'other answer' } }
  })
  await a.wait(() => f.requests('RespondToInteraction').length === 1)
  const reply = f.requests('RespondToInteraction')[0].params.interactionResponse
  assert.deepEqual(reply.askQuestionInteractionResponse.result.success.answers, [
    { questionId: 'single', selectedOptionIds: [], freeformText: 'other answer' }
  ])
})

test('steering cancels pending forms, interrupts the turn and requests a new prompt', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const first = a.call('session/prompt', prompt(sessionId, 'plan'))
  await a.wait(() => f.requests('SendAction').length === 1)
  f.interactions([question('ask-1')])
  const form = await a.wait(() => a.frames.find(m => m.method === 'elicitation/create'))

  const steered = a.call('_session/steering', {
    ...prompt(sessionId, 'new question'),
    _meta: { steering: { idleBehavior: 'promptRequired' } }
  })
  await a.wait(() => f.requests('InterruptTurn').length === 1)
  const cancel = await a.wait(() => a.frames.find(m => m.method === '$/cancel_request'))
  assert.equal(cancel.params.requestId, form.id)
  assert.equal(f.requests('RespondToInteraction').length, 0)
  assert.equal(f.requests('SendAction').length, 1)

  const duplicate = await a.call('_session/steering', prompt(sessionId, 'second'))
  assert.equal(duplicate.error?.message, 'Busy')

  f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
  assert.equal((await first).result.stopReason, 'cancelled')
  assert.equal((await steered).result.outcome, 'promptRequired')

  const resend = a.call('session/prompt', prompt(sessionId, 'new question'))
  await a.wait(() => f.requests('SendAction').length === 2)
  f.settle('turn')
  assert.equal((await resend).result.stopReason, 'end_turn')
})

test('steering keeps unsupported interactions blocked and preserves forms on cancel failure',
  async t => {
    const f = await fixture(t)
    const a = await f.open()
    const { sessionId } = a
    const first = a.call('session/prompt', prompt(sessionId, 'plan'))
    await a.wait(() => f.requests('SendAction').length === 1)
    f.interactions([question('ask-1'), {
      interactionId: 'approval-1',
      execApproval: { operation: { shell: { command: 'rm -rf /tmp/x' } } }
    }])
    await a.wait(() => a.frames.some(m => m.method === 'elicitation/create'))

    const blocked = await a.call('_session/steering', prompt(sessionId, 'skip approval'))
    assert.equal(blocked.error?.message, 'Waiting for user input')
    assert.equal(f.requests('InterruptTurn').length, 0)
    assert.equal(a.frames.some(m => m.method === '$/cancel_request'), false)

    f.interactions([question('ask-2')])
    await a.wait(() => a.frames.filter(m => m.method === 'elicitation/create').length === 2)
    f.handlers.InterruptTurn = () => ({ interrupted: false })
    const failed = await a.call('_session/steering', prompt(sessionId, 'retry'))
    assert.equal(failed.error?.message, 'Cancel failed')
    assert.equal(a.frames.filter(m => m.method === '$/cancel_request').length, 1)

    f.handlers.InterruptTurn = () => ({ interrupted: true })
    await a.call('session/cancel', { sessionId })
    f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
    assert.equal((await first).result.stopReason, 'cancelled')
    assert.equal(a.frames.filter(m => m.method === '$/cancel_request').length, 2)

    const next = a.call('session/prompt', prompt(sessionId, 'after cancel'))
    await a.wait(() => f.requests('SendAction').length === 2)
    f.settle('turn')
    assert.equal((await next).result.stopReason, 'end_turn')
  })

for (const version of [1, 2]) {
  test('v' + version + ' tracks automatic compactions within one turn', async t => {
    const f = await fixture(t)
    const a = await f.open(version)
    const pending = a.call('session/prompt', prompt(a.sessionId, 'go'))
    await a.wait(() => f.requests('SendAction').length)
    const tools = () => a.updates().filter(u => u.toolCallId)
    f.delta({ textDelta: { text: 'before' } })
    f.delta({ summaryStarted: { estimatedTokens: '256868', contextWindow: '300000' } })
    f.delta({ summary: { summary: 'private' } })
    f.delta({ summaryCompleted: {} })
    f.event({ conversationState: { tokenDetails: { usedTokens: 17, maxTokens: 300 } } })
    f.delta({ textDelta: { text: 'after' } })
    f.delta({ summaryStarted: {} })
    f.delta({ summaryCompleted: { failed: true, hookMessage: 'private' } })
    f.delta({ summaryStarted: {} })
    f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
    const response = await pending
    const end = version === 1 ? response.result
      : await a.wait(() => a.updates().find(u => u.stopReason))
    assert.equal(end.stopReason, 'cancelled')
    assert.deepEqual(tools().map(u => u.status), [
      'in_progress', 'completed', 'in_progress', 'failed', 'in_progress', 'failed'
    ])
    const ids = new Set()
    for (let i = 0; i < tools().length; i += 2) {
      const [start, finish] = tools().slice(i)
      assert.equal(start.sessionUpdate, version === 1 ? 'tool_call' : 'tool_call_update')
      assert.equal(start.title, 'Compacting context')
      assert.equal(finish.sessionUpdate, 'tool_call_update')
      assert.equal(start.toolCallId, finish.toolCallId)
      ids.add(start.toolCallId)
    }
    assert.equal(ids.size, 3)
    const replies = a.updates().filter(u => u.sessionUpdate === 'agent_message_chunk')
    assert.deepEqual(replies.map(u => u.content.text), ['before', 'after'])
    assert.notEqual(replies[0].messageId, replies[1].messageId)
    assert.ok(a.updates().some(u => u.sessionUpdate === 'usage_update' && u.used === 17))
    assert.doesNotMatch(JSON.stringify(a.updates()), /private/)
  })
}

for (const version of [1, 2]) {
  test('Cursor v' + version + ' keeps MCP arguments separate from tool metadata', async t => {
    const f = await fixture(t)
    const a = await f.open(version)
    const done = a.call('session/prompt', prompt(a.sessionId, 'go'))
    await a.wait(() => f.requests('SendAction').length)
    const input = { path: '/file', status: false, args: { count: 2 } }
    const args = { providerIdentifier: 'demo', toolName: 'lookup', args: input,
      filePath: 'wrapper', toolCallId: 'call' }
    const result = { success: { content: [
      { text: { text: 'one' } }, { image: { data: 'AA==' } }, { type: 'text', text: 'two' }
    ], structuredContent: { count: 2 } } }
    const event = (callId, args, result) => ({
      callId, toolCall: { mcpToolCall: { args, result } }
    })
    f.delta({ toolCallStarted: event('call', args) })
    f.delta({ toolCallCompleted: event('call', args, result) })
    f.delta({ toolCallCompleted: event('bad', { toolName: 'read', arguments: input },
      { success: { isError: true, content: [{ text: { text: 'denied' } }] } }) })
    f.delta({ toolCallCompleted: event('error', args, { error: { error: 'offline' } }) })
    f.delta({ toolCallCompleted: event('missing', args, { toolNotFound: { name: 'lookup' } }) })
    f.settle()
    await done
    await a.wait(() => a.updates().some(u => u.toolCallId === 'missing'))
    const [start, finish, bad, error, missing] = a.updates().filter(u => u.toolCallId)
    for (const call of [start, finish]) {
      assert.equal(call.kind, 'other')
      assert.equal(call.title, 'demo: lookup')
      assert.deepEqual(call.rawInput, input)
      assert.equal(call.locations, undefined)
      assert.deepEqual(call._meta, { is_mcp_tool_call: true })
    }
    assert.deepEqual(finish.rawOutput, result)
    assert.deepEqual(finish.content, [{ type: 'content', content: {
      type: 'text', text: 'one\ntwo'
    } }])
    assert.equal(bad.title, 'read')
    assert.deepEqual(bad.rawInput, input)
    assert.equal(bad.status, 'failed')
    assert.equal(bad.content[0].content.text, 'denied')
    assert.equal(error.status, 'failed')
    assert.equal(error.content[0].content.text, 'offline')
    assert.equal(missing.status, 'failed')
    assert.match(missing.content[0].content.text, /not found.*lookup/)
  })
}
