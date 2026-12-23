const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, prompt } = require('./harness/cursor.cjs')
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

test('busy push retries preserve turn boundaries and late results do not reopen a turn', async t => {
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
