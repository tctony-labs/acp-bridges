const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, promptParams } = require('./harness/client.cjs')

test('preview and read do not create or attach, close is advertised and reusable', async t => {
  const { client, server, home: cwd } = await fixture(t)
  const a = client()
  const { init } = await a.handshake()
  const caps = init.result.agentCapabilities.sessionCapabilities
  assert.ok(caps.close && caps.options && init.result._meta.sessionRead.supported)
  const call = async (id, method, params) => {
    a.request(id, method, params)
    return a.readUntil(m => m.id === id)
  }
  const preview = await call(3, 'session/options', { cwd })
  assert.equal((await call(4, 'session/options', { cwd: 'relative' })).msg.error.code, -32602)
  const saved = { sessionId: 'saved' }
  server.makeConv('saved', { steps: [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', userInput: { query: 'question' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', plannerResponse: { response: 'answer' },
      metadata: { modelUsage: { responseHeader: { auth: 'private-header' } } } }
  ] })
  const read = await call(5, '_session/read', saved)
  assert.equal(read.seen.length, 1)
  assert.deepEqual(read.msg.result.updates.map(u => u.content.text), ['question', 'answer'])
  assert.doesNotMatch(JSON.stringify(read), /private-header/)
  assert.ok((await call(6, '_session/read', { sessionId: 'missing' })).msg.error)
  assert.ok(!server.calls.some(c => ['StreamAgentStateUpdates', 'StartCascade'].includes(c.method)))
  const created = (await call(7, 'session/new', { cwd })).msg.result
  assert.deepEqual(preview.msg.result.configOptions, created.configOptions)
  const session = { sessionId: created.sessionId }
  await call(8, 'session/close', session)
  assert.ok((await call(9, 'session/resume', session)).msg.result)
  assert.equal(server.deleted.length, 0)
})

test('rename from the list and /rename use the same annotation without a turn', async t => {
  const { client, server } = await fixture(t)
  const a = client()
  await a.handshake()
  server.makeConv('saved', { title: 'old', steps: [{}] })
  const sessionId = 'saved'
  const call = async (id, method, params) => {
    a.request(id, method, params)
    return a.readUntil(m => m.id === id)
  }
  const renamed = await call(3, 'session/set_title', { sessionId, title: '  new ' })
  assert.equal(renamed.msg.result.title, 'new')
  assert.equal((await call(4, 'session/list', {})).msg.result.sessions[0].title, 'new')
  assert.ok(!server.calls.some(c => c.method === 'StreamAgentStateUpdates'))
  await call(5, 'session/resume', { sessionId })
  const run = (id, text) => call(id, 'session/prompt', promptParams(sessionId, text))
  assert.equal((await run(6, '/rename  ')).msg.error.code, -32602)
  const result = await run(7, '/rename 项目 A')
  assert.ok(result.seen.some(m => m.params?.update?.title === '项目 A'))
  assert.equal(server.conversations.get(sessionId).title, '项目 A')
  assert.equal(server.calls.filter(c => c.method === 'UpdateConversationAnnotations').length, 2)
  assert.ok(!server.calls.some(c => c.method === 'SendUserCascadeMessage'))
})
