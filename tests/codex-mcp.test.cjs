const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId } = require('./harness/codex.cjs')
const { browser } = require('./harness/browser.cjs')

const authorizationUrl = 'https://example.invalid/login?state=private-value'
const completed = 'mcpServer/oauthLogin/completed'
const login = 'mcpServer/oauth/login'

async function setup(t, version) {
  const a = await fixture(t, { env: { NO_BROWSER: '' } })
  const opened = browser(a.home)
  await a.request('initialize', initialize(version))
  await a.request('session/new', { cwd: a.home })
  const send = text => a.request('session/prompt', {
    sessionId: threadId, prompt: [{ type: 'text', text }]
  })
  return { a, opened, send }
}

test('Codex waits for the matching MCP login and ignores unrelated completions', async t => {
  const { a, opened, send } = await setup(t, 1)
  a.results[login] = { authorizationUrl, loginId: 'attempt' }
  await send('/mcp login')
  await send('/mcp login a b')
  assert.ok(!a.backend.some(r => r.method === login))
  const result = send('/mcp login demo')
  await a.wait(opened)
  assert.deepEqual(a.backend.find(r => r.method === login).params,
    { name: 'demo', threadId, timeoutSecs: 300 })
  const ok = { name: 'demo', loginId: 'attempt', success: true }
  a.notify(completed, { ...ok, threadId: 'other', success: false })
  a.notify(completed, { ...ok, loginId: 'other', success: false })
  a.notify(completed, ok)
  assert.equal((await result).result.stopReason, 'end_turn')
  assert.ok(a.frames.some(m => m.params?.update?.content?.text?.includes('Signed in')))
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-value/)
  assert.ok(!a.backend.some(r => r.method === 'turn/start'))
})

test('Codex does not report a browser launch, failure or cancellation as success', async t => {
  const { a, opened, send } = await setup(t, 2)
  a.results[login] = { authorizationUrl: 'file:///private-value', loginId: 'bad' }
  assert.ok((await send('/mcp login demo')).error)
  assert.ok(!opened())
  a.results[login] = { authorizationUrl, loginId: 'login' }
  const result = send('/mcp login demo')
  await a.wait(opened)
  assert.ok((await send('/mcp login demo')).error)
  a.notify(completed, { name: 'demo', loginId: 'login', success: false, error: 'private-value' })
  assert.ok((await result).error)
  const cancel = send('/mcp login demo')
  await a.wait(() => a.backend.filter(r => r.method === login).length === 3)
  await a.request('session/cancel', { sessionId: threadId })
  assert.ok((await cancel).error)
  assert.ok(!a.backend.some(r => r.method === 'turn/interrupt'))
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-value/)
})

test('Codex URL requests need a deliberate choice and can be withdrawn', async t => {
  const { a, opened } = await setup(t, 1)
  const ask = (id, serverName = 'demo') => a.rpc({
    id, method: 'mcpServer/elicitation/request',
    params: { threadId, serverName, mode: 'url', url: authorizationUrl, elicitationId: 'id' }
  })
  const forms = () => a.frames.filter(m => m.method === 'elicitation/create')
  const reply = id => a.wait(() => a.backend.find(m => !m.method && m.id === id))
  const result = { action: 'accept', content: { decision: 'login' } }
  ask(1, 'codex_apps')
  ask(2)
  const first = await a.wait(() => forms()[0])
  assert.equal(forms().length, 1)
  assert.match(first.params.message, /demo.*example.invalid/)
  assert.ok(!opened())
  a.send({ id: first.id, result: { action: 'decline' } })
  assert.equal((await reply(2)).result.action, 'decline')
  ask(3)
  const stale = await a.wait(() => forms()[1])
  a.notify('serverRequest/resolved', { requestId: 3 })
  await a.wait(() => a.frames.some(m => m.method === '$/cancel_request'))
  a.send({ id: stale.id, result })
  ask(4)
  const last = await a.wait(() => forms()[2])
  assert.ok(!opened())
  a.send({ id: last.id, result })
  assert.equal((await reply(4)).result.action, 'accept')
  assert.ok(opened())
  assert.ok(!a.backend.some(m => !m.method && m.id === 3))
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-value/)
})

test('Codex handles completion before the login RPC returns and stops on session close', async t => {
  const { a, opened, send } = await setup(t, 1)
  a.results[login] = ({ id }, rpc) => {
    a.notify(completed, { name: 'demo', loginId: 'early', success: true })
    rpc({ id, result: { authorizationUrl, loginId: 'early' } })
  }
  assert.ok((await send('/mcp login demo')).result)
  assert.ok(!opened())
  a.results[login] = { authorizationUrl, loginId: 'next' }
  const next = send('/mcp login demo')
  await a.wait(opened)
  await a.request('session/close', { sessionId: threadId })
  assert.ok((await next).error)
})
