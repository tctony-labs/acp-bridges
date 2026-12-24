const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, promptParams } = require('./harness/client.cjs')
const { browser } = require('./harness/browser.cjs')

const authUrl = 'https://example.invalid/login?state=private-value'
const mode = 'PLUGIN_AUTH_SIGN_IN_MODE_REDIRECT'
const login = 'StartMcpOAuthSignIn'
const response = (a, id) => a.readUntil(m => !m.method && m.id === id)

async function setup(t) {
  const state = { spec: { serverName: 'demo' }, status: 'MCP_SERVER_STATUS_ERROR', authUrl }
  const opts = { mcpLogin: { authUrl, mode }, mcpStates: [state] }
  const { client, home, server, until } = await fixture(t, { server: opts })
  const opened = browser(home)
  const a = client()
  const { sessionId } = await a.open()
  const send = (id, text) => a.request(id, 'session/prompt', promptParams(sessionId, text))
  const calls = name => server.calls.filter(c => c.method === name)
  return { a, state, opts, opened, send, sessionId, until, calls }
}

test('Antigravity waits for MCP authentication without refreshing servers', async t => {
  const { a, state, opened, send, calls, until } = await setup(t)
  send(4, '/mcp')
  const status = (await response(a, 4)).seen
  assert.match(JSON.stringify(status), /login required/)
  assert.doesNotMatch(JSON.stringify(status), /private-value/)
  send(5, '/mcp login demo')
  await until(opened)
  assert.deepEqual(calls(login).map(c => c.body), [{ serverName: 'demo', mode }])
  send(6, '/mcp login demo')
  assert.ok((await response(a, 6)).msg.error)
  state.hasAuthToken = true
  state.status = 'MCP_SERVER_STATUS_READY'
  const { msg, seen } = await response(a, 5)
  assert.equal(msg.result.stopReason, 'end_turn')
  assert.match(JSON.stringify(seen), /Signed in/)
  assert.doesNotMatch(JSON.stringify(seen) + a.stderr, /private-value/)
  assert.equal(calls('RefreshMcpServers').length, 0)
  assert.equal(calls('SendUserCascadeMessage').length, 0)
})

test('Antigravity rejects invalid login attempts and stops polling on cancellation', async t => {
  const { a, opts, opened, send, calls, until, sessionId } = await setup(t)
  for (const arg of ['login', 'login a b', 'login missing']) {
    send(4, '/mcp ' + arg)
    assert.ok((await response(a, 4)).msg.error)
  }
  assert.equal(calls(login).length, 0)
  for (const reply of [null, { authUrl: 'file:///private-value', mode },
    { authUrl, mode: 'PLUGIN_AUTH_SIGN_IN_MODE_PASTE' }]) {
    opts.mcpLogin = reply
    send(5, '/mcp login demo')
    const { msg, seen } = await response(a, 5)
    assert.ok(msg.error)
    assert.doesNotMatch(JSON.stringify(seen) + a.stderr, /private/)
  }
  assert.ok(!opened())
  opts.mcpLogin = { authUrl, mode }
  send(6, '/mcp login demo')
  await until(opened)
  a.send({ method: 'session/cancel', params: { sessionId } })
  assert.ok((await response(a, 6)).msg.error)
  assert.equal(calls('CancelCascadeInvocation').length, 0)
  assert.equal(calls('SendUserCascadeMessage').length, 0)
})

test('Antigravity URL requests keep the URL private and forward only the action', async t => {
  const { client, home, server, until } = await fixture(t)
  const opened = browser(home)
  const a = client()
  a.request(1, 'initialize', { protocolVersion: 2, capabilities: { elicitation: { form: {} } } })
  await response(a, 1)
  a.request(2, 'session/new', { cwd: home })
  const { sessionId } = (await response(a, 2)).msg.result
  const conv = server.conversations.get(sessionId)
  const replies = () => server.calls.filter(c => c.method === 'HandleCascadeUserInteraction')
  for (const [index, action] of ['decline', 'cancel', 'accept'].entries()) {
    const elicitation = { serverName: 'demo', mode: 'url', url: authUrl }
    conv.steps.push({ type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_WAITING',
      requestedInteraction: { elicitation } })
    server.sendStepsUpdate(conv, [conv.steps.length - 1], { status: 'CASCADE_RUN_STATUS_RUNNING' })
    const { msg, seen } = await a.readUntil(m => m.method === 'elicitation/create', 1800)
    assert.match(msg.params.message, /demo.*example.invalid/)
    assert.doesNotMatch(JSON.stringify(seen) + a.stderr, /private-value/)
    assert.ok(!opened())
    a.send({ id: msg.id, result: { action, content: { decision: 'login' } } })
    await until(() => replies().length === index + 1)
    assert.deepEqual(replies()[index].body.interaction.elicitation, { action })
  }
  assert.ok(opened())
})
