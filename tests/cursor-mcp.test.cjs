const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, prompt } = require('./harness/cursor.cjs')
const { browser } = require('./harness/browser.cjs')

async function setup(t, version) {
  const f = await fixture(t)
  f.env.PATH = f.home + ':' + f.env.PATH
  const opened = browser(f.home)
  const a = await f.open(version)
  f.handlers.ListMcpServers = () => ({
    servers: [{ identifier: 'local-demo', name: 'demo', status: 'needs_auth' }]
  })
  const logins = () => f.requests('SignInMcpServer')
  const send = text => a.call('session/prompt', prompt(a.sessionId, text))
  return { f, a, opened, logins, send }
}

const openUrl = { url: 'https://example.invalid/login?state=private-value' }
const auth = id => ({ interactionId: id, interactionQuery: {
  id: 42, mcpAuthRequestQuery: { args: { serverIdentifier: 'local-demo', toolCallId: 'tool' } }
} })
const accept = { action: 'accept', content: { decision: 'login' } }

test('Cursor MCP login uses the session and waits for the sign-in result', async t => {
  const { f, a, opened, logins, send } = await setup(t, 2)
  for (const arg of ['login', 'login a b', 'login absent']) {
    assert.ok((await send('/mcp ' + arg)).error)
  }
  assert.equal(logins().length, 0)
  f.handlers.SignInMcpServer = () => ({ openUrl })
  const login = send('/mcp login local-demo')
  await a.wait(opened, 2000)
  assert.match(logins()[0].url, /grok\.agenthost\.v1\.GrokAgentHostService/)
  assert.deepEqual(logins()[0].params, { sessionId: a.sessionId, serverName: 'demo' })
  f.event({ succeeded: {} }, null, 'SignInMcpServer')
  assert.ok((await login).result)
  assert.match(a.updates().at(-1).content.text, /Signed in/)
  f.handlers.SignInMcpServer = () => ({ failed: { message: 'private-value' } })
  assert.ok((await send('/mcp login demo')).error)
  f.handlers.SignInMcpServer = () => ({ openUrl: { url: 'file:///private-value' } })
  assert.ok((await send('/mcp login demo')).error)
  f.handlers.SignInMcpServer = () => ({ openUrl })
  const abort = send('/mcp login demo')
  await a.wait(() => logins().length === 4)
  await a.call('session/cancel', { sessionId: a.sessionId })
  assert.ok((await abort).error)
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-value/)
  assert.equal(f.requests('SendAction').length, 0)
  assert.equal(f.requests('InterruptTurn').length, 0)
})

test('Cursor requests explicit consent, rejects failure and ignores withdrawn logins', async t => {
  const { f, a, logins, opened } = await setup(t, 1)
  const answers = () => f.requests('RespondToInteraction').map(r => r.params.interactionResponse)
  const ask = async index => {
    f.interactions([auth(String(index))])
    return a.wait(() => a.frames.filter(m => m.method === 'elicitation/create')[index], 1500)
  }
  const form = await ask(0)
  assert.equal(form.params.mode, 'form')
  assert.match(form.params.message, /local-demo/)
  assert.equal(logins().length, 0)
  a.send({ id: form.id, result: { action: 'decline' } })
  await a.wait(() => answers().length === 1)
  assert.ok(answers()[0].mcpAuthRequestResponse.rejected)
  assert.equal(logins().length, 0)
  f.handlers.SignInMcpServer = () => ({ failed: { message: 'private-value' } })
  a.send({ id: (await ask(1)).id, result: accept })
  await a.wait(() => answers().length === 2)
  assert.ok(answers()[1].mcpAuthRequestResponse.rejected)
  f.handlers.SignInMcpServer = () => ({ openUrl })
  a.send({ id: (await ask(2)).id, result: accept })
  await a.wait(opened)
  assert.equal(answers().length, 2)
  f.interactions([])
  const next = await ask(3)
  f.event({ succeeded: {} }, null, 'SignInMcpServer')
  f.handlers.SignInMcpServer = () => ({ succeeded: {} })
  a.send({ id: next.id, result: accept })
  await a.wait(() => answers().length === 3)
  assert.equal(f.requests('RespondToInteraction')[2].params.interactionId, '3')
  assert.deepEqual(answers()[2], { id: 42, mcpAuthRequestResponse: { approved: {} } })
  assert.equal(f.requests('SendAction').length, 0)
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-value/)
})

test('Cursor leaves login to the terminal without form support', async t => {
  const f = await fixture(t)
  const a = f.client()
  await a.call('initialize', { protocolVersion: 1, clientCapabilities: {} })
  await a.call('session/new', { cwd: f.home })
  f.interactions([auth('pending')])
  await a.wait(() => a.stderr().includes('mcpAuthRequestQuery'))
  assert.equal(a.frames.some(m => m.method === 'elicitation/create'), false)
  assert.equal(f.requests('SignInMcpServer').length, 0)
  assert.equal(f.requests('RespondToInteraction').length, 0)
})

test('cancelling a Cursor v2 login leaves the running turn and event stream intact', async t => {
  const { f, a, opened, send } = await setup(t, 2)
  assert.ok((await send('work')).result)
  await a.wait(() => a.updates().some(u => u.state === 'running'))
  f.handlers.SignInMcpServer = () => ({ openUrl })
  const pending = send('/mcp login demo')
  await a.wait(opened)
  f.delta({ textDelta: { text: 'progress' } })
  await a.wait(() => a.updates().some(u => u.content?.text === 'progress'), 1500)
  await a.call('session/cancel', { sessionId: a.sessionId })
  assert.ok((await pending).error)
  f.settle()
  await a.wait(() => a.updates().some(u => u.state === 'idle'))
  assert.equal(f.requests('InterruptTurn').length, 0)
})
