const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId, turn, ended, user, agent } = require('./harness/codex.cjs')

const sessionId = threadId
const prompt = { sessionId, prompt: user.content }
const updates = a => a.frames.flatMap(f => f.params?.update ?? [])
const calls = (a, method) => a.backend.filter(f => f.method === method)
const messages = a => updates(a).flatMap(u => u.content?.text ?? [])

async function open(t, version = 1) {
  const a = await fixture(t)
  await a.request('initialize', initialize(version))
  const base = a.results['model/list'].data[0]
  a.results['model/list'].data = [
    [base.id, 'medium', 'high'], ['compatible', 'low', 'high'], ['limited', 'low']
  ].map(([id, ...levels]) => ({
    ...base, id, model: id, defaultReasoningEffort: levels[0],
    supportedReasoningEfforts: levels.map(reasoningEffort => ({ reasoningEffort }))
  }))
  a.results['thread/start'].thread.name = 'Test'
  const setup = await a.request('session/new', { cwd: a.home })
  assert.equal(setup.result.sessionId, sessionId)
  return a
}

async function setOption(a, configId, value) {
  const response = await a.request('session/set_config_option', { sessionId, configId, value })
  return response.result.configOptions.find(o =>
    (o.id ?? o.configId) === 'reasoning_effort').currentValue
}

for (const version of [1, 2]) {
  test('v' + version + ' keeps compatible effort and falls back otherwise', async t => {
    const a = await open(t, version)
    await setOption(a, 'reasoning_effort', 'high')
    for (const [model, effort] of [['compatible', 'high'], ['limited', 'low']]) {
      assert.equal(await setOption(a, 'model', model), effort)
      const pending = a.request('session/prompt', prompt)
      const start = await a.wait(() => calls(a, 'turn/start').find(f => f.params.model === model))
      assert.equal(start.params.effort, effort)
      a.notify('turn/started', { turn })
      a.notify('item/started', { item: { ...user, id: model,
        clientId: start.params.clientUserMessageId } })
      a.notify('turn/completed', { turn: ended })
      assert.ok((await pending).result)
      if (version === 2) {
        await a.wait(() => updates(a).filter(u => u.state === 'idle').length ===
          (model === 'compatible' ? 1 : 2))
      }
    }
  })

  test('v' + version + ' resubscribes, skips old history and receives live events', async t => {
    const a = await open(t, version)
    a.notify('turn/started', { turn })
    a.notify('item/completed', { item: user })
    a.notify('item/completed', { item: agent })
    a.notify('turn/completed', { turn: ended })
    await a.wait(() => messages(a).length === 2)
    const ack = () => {
      const push = a.frames.findLast(f => f.method === 'session/push')
      if (push) a.send({ id: push.id, result: {} })
    }
    ack()
    const offline = { ...ended, id: 'offline', items: [
      { ...user, id: 'u2' }, { ...agent, id: 'a2', text: 'Missed' }
    ] }
    const result = a.results['thread/resume']
    result.thread.turns = [ended, offline]
    a.results['thread/resume'] = ({ id }, rpc) => {
      a.notify('turn/started', { turn: offline })
      a.notify('item/completed', { turnId: offline.id, item: offline.items[1] })
      a.notify('turn/completed', { turn: offline })
      rpc({ id, result })
    }
    a.disconnect()
    await a.wait(() => calls(a, 'thread/resume').length)
    await a.wait(() => messages(a).includes('Missed'))
    ack()
    const live = { ...turn, id: 'live' }
    a.notify('turn/started', { turn: live })
    a.notify('item/completed', { turnId: live.id, item: { ...agent, id: 'a3', text: 'Live' } })
    a.notify('turn/completed', { turn: { ...ended, id: live.id } })
    await a.wait(() => messages(a).includes('Live'))
    assert.deepEqual(messages(a), ['Question', 'Reply', 'Question', 'Missed', 'Live'])
    if (version === 1) assert.equal(a.frames.filter(f => f.method === 'session/push').length, 3)
    else assert.equal(updates(a).filter(u => u.state === 'running').length, 3)
    assert.equal(calls(a, 'initialize').length, 2)
    assert.equal(calls(a, 'turn/start').length, 0)
    assert.equal(calls(a, 'thread/resume')[0].params.threadId, sessionId)
  })
}

test('local prompt continues streaming from the saved prefix without resubmission', async t => {
  const a = await open(t)
  const pending = a.request('session/prompt', prompt)
  const start = await a.wait(() => calls(a, 'turn/start')[0])
  a.notify('turn/started', { turn })
  a.notify('item/agentMessage/delta', { itemId: agent.id, delta: 'Re' })
  await a.wait(() => messages(a).includes('Re'))
  const local = { ...user, clientId: start.params.clientUserMessageId }
  a.results['thread/resume'].thread.turns = [{ ...turn, items: [
    local, { ...agent, text: 'Repl', status: 'inProgress' }
  ] }]
  a.disconnect()
  await a.wait(() => a.stderr().includes('session restored'))
  a.notify('item/agentMessage/delta', { itemId: agent.id, delta: 'y' })
  a.notify('item/completed', { item: agent })
  a.notify('turn/completed', { turn: ended })
  assert.equal((await pending).result.stopReason, 'end_turn')
  assert.deepEqual(messages(a), ['Re', 'pl', 'y'])
  assert.equal(calls(a, 'turn/start').length, 1)
  assert.ok(!a.frames.some(f => f.method === 'session/push'))
})

test('recovery withdraws stale requests and reopens only outstanding ones', async t => {
  const a = await open(t, 2)
  const question = { ...agent, delivery: 'async', questions: [{ title: 'Pick' }] }
  const approval = { method: 'item/fileChange/requestApproval', id: 91,
    params: { threadId, turnId: turn.id, itemId: 'edit' } }
  a.notify('turn/started', { turn })
  a.notify('item/completed', { item: question })
  a.rpc(approval)
  const requests = method => a.frames.filter(f => f.method === method)
  const oldForm = await a.wait(() => requests('elicitation/create')[0])
  const oldApproval = await a.wait(() => requests('session/request_permission')[0])
  const result = a.results['thread/resume']
  result.thread.turns = [{ ...turn, items: [question] }]
  a.results['thread/resume'] = ({ id }, rpc) => {
    rpc(approval)
    rpc({ id, result })
  }
  a.disconnect()
  const current = await a.wait(() => requests('session/request_permission')[1])
  await a.wait(() => requests('elicitation/create')[1])
  const withdrawn = requests('$/cancel_request').map(f => f.params.requestId)
  assert.deepEqual(new Set(withdrawn), new Set([oldForm.id, oldApproval.id]))
  assert.equal(requests('elicitation/create').length, 2)
  assert.deepEqual(messages(a), ['Reply'])
  const respond = (id, optionId) => a.send({ id, result: {
    outcome: { outcome: 'selected', optionId }
  } })
  respond(oldApproval.id, 'allow_once')
  respond(current.id, 'decline')
  const reply = await a.wait(() => a.backend.find(f => f.id === approval.id && f.result))
  assert.equal(reply.result.decision, 'decline')
})

test('a missing rollout stops recovery and tells the client how to proceed', async t => {
  const a = await open(t)
  a.results['thread/resume'] = ({ id }, rpc) => rpc({
    id, error: { code: -32600, message: 'no rollout found for thread id ' + sessionId }
  })
  a.disconnect()
  await a.wait(() => calls(a, 'thread/resume').length)
  await a.wait(() => a.stderr().includes('new session'))
  const reply = await a.request('session/prompt', prompt)
  assert.match(reply.error.message, /new session/)
  assert.equal(calls(a, 'turn/start').length, 0)
  assert.equal(calls(a, 'thread/resume').length, 1)
})

test('sessions share a reconnect and closing one during retry stops its recovery', async t => {
  const a = await open(t)
  a.results['thread/start'].thread.id = 'other'
  await a.request('session/new', { cwd: a.home })
  const result = a.results['thread/resume']
  a.results['thread/resume'] = ({ id, params }, rpc) => {
    if (params.threadId === 'other' || calls(a, 'thread/resume').length <= 2) {
      return rpc({ id, error: { message: 'Not ready' } })
    }
    rpc({ id, result })
  }
  a.disconnect()
  await a.wait(() => calls(a, 'thread/resume').length === 2)
  assert.match((await a.request('session/prompt', prompt)).error.message, /Reconnecting/)
  assert.ok((await a.request('session/close', { sessionId: 'other' })).result)
  await a.wait(() => messages(a).includes('Reply'))
  assert.equal(calls(a, 'initialize').length, 2)
  assert.equal(calls(a, 'thread/resume').filter(f => f.params.threadId === 'other').length, 1)
})

test('a failed handshake retries and retains model settings for the next prompt', async t => {
  const a = await open(t)
  await setOption(a, 'reasoning_effort', 'high')
  await setOption(a, 'model', 'compatible')
  const result = a.results.initialize
  a.results.initialize = ({ id }, rpc) => {
    a.results.initialize = result
    rpc({ id, error: { message: 'Starting up' } })
  }
  a.results['thread/resume'].thread.turns = []
  a.disconnect()
  await a.wait(() => a.stderr().includes('session restored'))
  assert.equal(calls(a, 'initialize').length, 3)
  assert.equal(calls(a, 'thread/resume').length, 1)
  const pending = a.request('session/prompt', prompt)
  const start = await a.wait(() => calls(a, 'turn/start')[0])
  assert.equal(start.params.model, 'compatible')
  assert.equal(start.params.effort, 'high')
  a.notify('turn/completed', { turn: ended })
  assert.equal((await pending).result.stopReason, 'end_turn')
})
