const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId, ended, agent } = require('./harness/codex.cjs')

const preferred = 'gpt-6-luna'
const prompt = { sessionId: threadId, prompt: [{ type: 'text', text: '如何让 git log 分页？' }] }
const calls = (a, method) => a.backend.filter(f => f.method === method).map(f => f.params)
const temporary = a => calls(a, 'thread/start').filter(p => p.ephemeral)

async function setup(t, { version = 1, available = true, apiKey = false } = {}) {
  const a = await fixture(t)
  if (available) a.results['model/list'].data.push({ id: preferred, model: preferred })
  if (apiKey) a.results['account/read'].account = { type: 'apiKey' }
  a.results['config/read'].config.mcp_servers = { example: { enabled: true } }
  await a.request('initialize', initialize(version))
  await a.request('session/new', { cwd: a.home })
  a.results['thread/start'] = { ...a.results['thread/start'], sandbox: { type: 'readOnly' } }
  return a
}

async function start(a) {
  const main = a.request('session/prompt', prompt)
  const request = await a.wait(() => calls(a, 'turn/start').find(p => p.threadId === threadId))
  a.notify('item/completed', {
    item: { type: 'userMessage', id: 'first', clientId: request.clientUserMessageId,
      content: prompt.prompt }
  })
  a.notify('turn/completed', { turn: ended })
  assert.ok((await main).result)
  return a.wait(() => calls(a, 'turn/start').find(p => p.threadId === 'title'))
}

function complete(a, text) {
  a.notify('item/completed', { threadId: 'title', item: { ...agent, text } })
  a.notify('turn/completed', { threadId: 'title', turn: ended })
}

for (const version of [1, 2]) {
  test('Codex v' + version + ' generates one title without blocking the prompt', async t => {
    const a = await setup(t, { version })
    const request = await start(a)
    const [thread] = temporary(a)
    assert.equal(thread.model, preferred)
    assert.equal(thread.threadSource, 'thread_title')
    assert.equal(thread.approvalPolicy, 'never')
    assert.equal(thread.permissions, ':read-only')
    assert.deepEqual(thread.environments, [])
    assert.deepEqual(thread.config.mcp_servers, { example: { enabled: false } })
    assert.equal(thread.config['features.shell_tool'], false)
    assert.equal(thread.config.web_search, 'disabled')
    assert.equal(request.effort, 'low')
    assert.equal(request.outputSchema.properties.title.maxLength, 36)
    assert.ok(request.input[0].text.includes(prompt.prompt[0].text))
    assert.equal(calls(a, 'turn/start')[0].model, 'gpt-5')
    complete(a, '{"title":"设置 Git 日志分页"}')
    await a.wait(() => calls(a, 'thread/name/set').length)
    assert.deepEqual(calls(a, 'thread/name/set'), [{ threadId, name: '设置 Git 日志分页' }])
    assert.deepEqual(calls(a, 'thread/unsubscribe'), [{ threadId: 'title' }])
    a.notify('thread/name/updated', { threadName: '设置 Git 日志分页' })
    await a.wait(() => a.frames.some(f => f.params?.update?.title === '设置 Git 日志分页'))
    assert.ok(!a.frames.some(f => f.params?.update?.content?.text?.includes('设置 Git 日志分页')))
    assert.ok(!a.frames.some(f => f.params?.sessionId === 'title'))
    const second = { ...ended, id: 'turn2' }
    a.results['turn/start'] = { turn: { ...second, status: 'inProgress' } }
    const next = a.request('session/prompt', prompt)
    await a.wait(() => calls(a, 'turn/start').length === 3)
    const clientId = calls(a, 'turn/start')[2].clientUserMessageId
    a.notify('turn/started', a.results['turn/start'])
    a.notify('item/completed', {
      turnId: second.id,
      item: { type: 'userMessage', id: 'second', clientId, content: prompt.prompt }
    })
    a.notify('turn/completed', { turn: second })
    assert.ok((await next).result)
    assert.equal(temporary(a).length, 1)
  })
}

for (const options of [{ available: false }, { apiKey: true }]) {
  test('Codex uses the session model for titles with ' + JSON.stringify(options), async t => {
    const a = await setup(t, options)
    const request = await start(a)
    assert.equal(temporary(a)[0].model, 'gpt-5')
    assert.equal(request.effort, undefined)
    complete(a, 'invalid output')
    await a.wait(() => calls(a, 'thread/unsubscribe').length)
    assert.deepEqual(calls(a, 'thread/name/set'), [])
    assert.ok(!a.stderr().includes('invalid output'))
  })
}

test('Codex skips writing a generated title if the shared thread already has a name', async t => {
  const a = await setup(t)
  await start(a)
  a.results['thread/read'].thread.name = 'From CLI'
  complete(a, '{"title":"Generated"}')
  await a.wait(() => calls(a, 'thread/read').length)
  await a.request('session/list')
  assert.deepEqual(calls(a, 'thread/name/set'), [])
})

test('Codex cancels pending title generation on a manual rename', async t => {
  const a = await setup(t)
  await start(a)
  await a.request('session/set_title', { sessionId: threadId, title: 'Manual' })
  await a.wait(() => calls(a, 'thread/unsubscribe').length)
  assert.deepEqual(calls(a, 'turn/interrupt'), [{ threadId: 'title', turnId: 'turn1' }])
  complete(a, '{"title":"Generated"}')
  await a.request('session/list')
  assert.deepEqual(calls(a, 'thread/name/set'), [{ threadId, name: 'Manual' }])
})

test('Codex refuses to prompt a writable title thread', async t => {
  const a = await setup(t)
  a.results['thread/start'].sandbox = { type: 'workspaceWrite' }
  const main = a.request('session/prompt', prompt)
  await a.wait(() => calls(a, 'turn/start').length)
  a.notify('turn/completed', { turn: ended })
  await main
  await a.wait(() => calls(a, 'thread/unsubscribe').length)
  assert.equal(calls(a, 'turn/start').length, 1)
  assert.deepEqual(calls(a, 'thread/name/set'), [])
})

test('Codex skips title generation if it cannot read the effective tool config', async t => {
  const a = await setup(t)
  a.results['config/read'] = ({ id }, rpc) => {
    rpc({ id, error: { code: -32000, message: 'private settings' } })
  }
  const main = a.request('session/prompt', prompt)
  await a.wait(() => a.stderr().includes('could not start title generation'))
  a.notify('turn/completed', { turn: ended })
  assert.equal((await main).result.stopReason, 'end_turn')
  assert.deepEqual(temporary(a), [])
  assert.ok(!a.stderr().includes('private settings'))
})

test('Codex only sends bounded user text to the title model and cancels on close', async t => {
  const a = await setup(t)
  const resource = { type: 'resource', resource: { text: 'private document' } }
  const text = { type: 'text', text: '如何设置分页？'.repeat(100) }
  const main = a.request('session/prompt', { sessionId: threadId, prompt: [resource, text] })
  const request = await a.wait(() => calls(a, 'turn/start').find(p => p.threadId === 'title'))
  const input = request.input[0].text
  assert.ok(Buffer.byteLength(input) <= 960)
  assert.ok(input.includes('如何设置分页？'))
  assert.ok(!input.includes('\uFFFD') && !input.includes('private document'))
  await a.request('session/close', { sessionId: threadId })
  await main
  assert.deepEqual(calls(a, 'turn/interrupt'), [{ threadId: 'title', turnId: 'turn1' }])
  assert.ok(calls(a, 'thread/unsubscribe').some(p => p.threadId === 'title'))
})

test('Codex does not generate a title after loading an existing session', async t => {
  const a = await setup(t)
  await a.request('session/load', { sessionId: threadId, cwd: a.home })
  const main = a.request('session/prompt', prompt)
  await a.wait(() => calls(a, 'turn/start').length)
  a.notify('turn/completed', { turn: ended })
  assert.equal((await main).result.stopReason, 'end_turn')
  assert.deepEqual(temporary(a), [])
})
