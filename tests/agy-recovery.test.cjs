const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, promptParams } = require('./harness/client.cjs')

const form = m => m.method === 'elicitation/create'
const sent = server => server.calls.filter(c => c.method === 'SendUserCascadeMessage')
const answers = server => server.calls.filter(c => c.method === 'HandleCascadeUserInteraction')
const steer = sessionId => ({
  ...promptParams(sessionId, 'next'),
  _meta: { steering: { idleBehavior: 'promptRequired' } }
})

async function running(t) {
  const f = await fixture(t, { settings: { sharedServer: 'attach' } })
  const a = f.client()
  const { sessionId } = await a.open()
  const conv = f.server.conversations.get(sessionId)
  a.request(10, 'session/prompt', promptParams(sessionId, 'hold'))
  await f.until(() => conv.steps.length > 0)
  return { ...f, a, sessionId, conv }
}

test('conversation and summary subscriptions have no socket idle timeout', async t => {
  const { client, env, server } = await fixture(t)
  env.NODE_OPTIONS = '--require="' + require.resolve('./harness/agy-subscriptions.cjs') + '"'
  const a = client()
  const { sessionId } = await a.open()
  a.request(10, 'session/list', {})
  assert.deepEqual((await a.readUntil(m => m.id === 10)).msg.result.sessions, [])

  a.request(11, 'session/prompt', promptParams(sessionId, 'after idle'))
  assert.equal((await a.readUntil(m => m.id === 11)).msg.result.stopReason, 'end_turn')
  a.request(12, 'session/list', {})
  const sessions = (await a.readUntil(m => m.id === 12)).msg.result.sessions
  assert.equal(sessions[0].sessionId, sessionId)
  for (const method of ['StreamAgentStateUpdates', 'JetboxSubscribeToSummaries']) {
    assert.equal(server.calls.filter(c => c.method === method).length, 1)
    assert.ok(a.stderr.includes('subscription timeout ' + method + ' 0'), method)
  }
})

test('Agent Shell can resend only after the cancelled prompt finishes', async t => {
  const { a, server, sessionId } = await running(t)
  a.send({ method: 'session/cancel', params: { sessionId } })
  a.request(11, '_session/steering', steer(sessionId))
  const { msg, seen } = await a.readUntil(m => m.id === 11)
  assert.equal(seen.find(m => m.id === 10)?.result.stopReason, 'cancelled')
  assert.equal(msg.result.outcome, 'promptRequired')
  assert.equal(sent(server).length, 1)
  a.request(12, 'session/prompt', promptParams(sessionId, 'next'))
  assert.equal((await a.readUntil(m => m.id === 12)).msg.result.stopReason, 'end_turn')
  assert.deepEqual(sent(server).map(c => c.body.items[0].text), ['hold', 'next'])
  assert.equal(sent(server)[1].body.deliveryStrategy, undefined)
})

test('failed cancellation releases the follow-up and keeps the actual result', async t => {
  const { a, server, sessionId, conv, until } = await running(t)
  server.conversations.delete(sessionId)
  a.send({ method: 'session/cancel', params: { sessionId } })
  a.request(11, '_session/steering', steer(sessionId))
  const { msg } = await a.readUntil(m => m.id === 11)
  await until(() => a.stderr.includes('cancellation failed'))
  server.conversations.set(sessionId, conv)
  conv.steps.push({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    status: 'CORTEX_STEP_STATUS_DONE',
    plannerResponse: { response: 'finished normally' }
  })
  server.sendStepsUpdate(conv, [1], { status: 'CASCADE_RUN_STATUS_IDLE' })
  const end = await a.readUntil(m => m.id === 10)
  assert.equal(end.msg.result.stopReason, 'end_turn')
  assert.ok(end.seen.some(m => m.params?.update?.content?.text === 'finished normally'))
  assert.match(msg.error.message, /not sent/)
  assert.equal(sent(server).length, 1)
})

test('a remote cancellation holds only one follow-up and close releases it', async t => {
  const { a, server, sessionId, conv } = await running(t)
  server.sendStepsUpdate(conv, [], {
    status: 'CASCADE_RUN_STATUS_CANCELING',
    contextWindowUsage: { estimatedTokensUsed: 30, maxContextTokens: 100 }
  })
  await a.readUntil(m => m.params?.update?.sessionUpdate === 'usage_update')
  a.request(11, '_session/steering', steer(sessionId))
  a.request(12, '_session/steering', steer(sessionId))
  assert.equal((await a.readUntil(m => m.id === 12)).msg.error.message, 'Busy')
  a.request(13, 'session/close', { sessionId })
  const closed = await a.readUntil(m => m.id === 11)
  assert.match(closed.msg.error.message, /not sent/)
  assert.equal(sent(server).length, 1)
})

for (const resolved of [false, true]) {
  const outcome = resolved ? 'already answered' : 'still waiting'
  test('answer lost during disconnection, question ' + outcome, async t => {
    const { client, server, until } = await fixture(t, { settings: { sharedServer: 'attach' } })
    const a = client()
    const { sessionId } = await a.open()
    const conv = server.conversations.get(sessionId)
    a.request(10, 'session/prompt', promptParams(sessionId, 'ask?'))
    const first = (await a.readUntil(form)).msg
    const result = { action: 'accept', content: { question_0: 'b' } }
    await server.stop({ removeFile: false })
    a.send({ id: first.id, result })
    await until(() => a.stderr.includes('interaction rejected'))
    if (resolved) {
      conv.steps[1].status = 'CORTEX_STEP_STATUS_DONE'
      delete conv.steps[1].requestedInteraction
      conv.status = 'CASCADE_RUN_STATUS_IDLE'
    }
    await server.start({ writeFile: true })
    if (resolved) {
      const end = await a.readUntil(m => m.id === 10)
      assert.ok(!end.seen.some(form))
      assert.equal(answers(server).length, 0)
      return
    }
    const again = (await a.readUntil(form)).msg
    assert.notEqual(again.id, first.id)
    assert.equal(again.params.toolCallId, first.params.toolCallId)
    assert.equal(answers(server).length, 0)
    server.sendStepsUpdate(conv, [1])
    a.send({ id: first.id, result: { action: 'decline' } })
    a.send({ id: again.id, result })
    const end = await a.readUntil(m => m.id === 10)
    assert.ok(!end.seen.some(form))
    assert.equal(answers(server).length, 1)
    const reply = answers(server)[0].body.interaction.askQuestion
    assert.deepEqual(reply.responses[0].selectedOptionIds, ['b'])
  })
}

test('automatic checkpoints report progress and close on cancellation without a final step',
  async t => {
    const { a, server, sessionId, conv } = await running(t)
    const checkpoint = {
      type: 'CORTEX_STEP_TYPE_CHECKPOINT', status: 'CORTEX_STEP_STATUS_GENERATING'
    }
    conv.steps.push({ ...checkpoint, checkpoint: { intentOnly: true } }, checkpoint)
    server.sendStepsUpdate(conv, [1, 2])
    server.sendStepsUpdate(conv, [2])
    conv.steps[2] = { ...checkpoint, status: 'CORTEX_STEP_STATUS_DONE',
      checkpoint: { sessionSummary: 'private' } }
    server.sendStepsUpdate(conv, [2])
    conv.steps.push(checkpoint)
    server.sendStepsUpdate(conv, [3])
    server.cancelExternally(sessionId)
    const { msg, seen } = await a.readUntil(m => m.id === 10)
    assert.equal(msg.result.stopReason, 'cancelled')
    const tools = seen.map(m => m.params?.update).filter(u => u?.toolCallId)
    assert.deepEqual(tools.map(u => [u.sessionUpdate, u.status]), [
      ['tool_call', 'in_progress'], ['tool_call_update', 'completed'],
      ['tool_call', 'in_progress'], ['tool_call_update', 'failed']
    ])
    assert.equal(tools[0].title, 'Compacting context')
    assert.equal(tools[0].toolCallId, tools[1].toolCallId)
    assert.equal(tools[2].toolCallId, tools[3].toolCallId)
    assert.notEqual(tools[0].toolCallId, tools[2].toolCallId)
    assert.doesNotMatch(JSON.stringify(seen), /private/)
  })
