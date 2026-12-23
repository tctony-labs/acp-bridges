const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, prompt } = require('./harness/cursor.cjs')

test('commands act locally, refresh skills and track compaction through settlement', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const send = text => a.call('session/prompt', prompt(sessionId, text))
  f.handlers.ListSkills = () => ({ skills: [{ name: 'new', skill: { description: 'Demo' } }] })
  await send('/skills')
  assert.ok(a.updates().at(-2).availableCommands.some(c => c.name === '$new'))
  await send('/rename title')
  assert.equal(f.sessions.get(sessionId).title, 'title')
  await send('/plan')
  f.event({ conversationState: { tokenDetails: { usedTokens: 12, maxTokens: 100 } } })
  await a.wait(() => a.updates().some(u => u.sessionUpdate === 'usage_update'))
  await send('/status')
  assert.match(a.updates().at(-1).content.text, /Plan.*12 \/ 100.*75%/s)
  await send('/mcp')
  assert.equal(f.requests('UpdateMcpServer').length, 0)
  await send('/mcp reconnect local')
  assert.equal(f.requests('UpdateMcpServer')[0].params.identifier, 'local')
  assert.ok((await send('/goal')).error)
  assert.equal(f.requests('SendAction').length, 0)
  const done = send('/$new task')
  const requests = () => f.requests('SendAction')
  await a.wait(() => requests().length === 1)
  const user = requests()[0].params.action.userMessageAction.userMessage
  assert.equal(user.text, '/new task')
  assert.equal(user.mode, 3)
  f.settle()
  await done
  const compact = send('/compact')
  await a.wait(() => requests().length === 2)
  assert.deepEqual(requests()[1].params.action, { summarizeAction: {} })
  f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_FAILED' })
  assert.ok((await compact).error)
})

test('rename, MCP listing and explicit reload do not run the model', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const { sessionId } = a
  const send = text => a.call('session/prompt', prompt(sessionId, text))
  const names = a.availableCommands.map(c => c.name)
  assert.ok(names.includes('rename') && names.includes('mcp'))
  assert.ok(!names.includes('goal') && !names.includes('review'))
  assert.equal((await send('/rename')).error.code, -32602)
  assert.equal(f.requests('SetSessionTitle').length, 0)
  assert.ok((await send('/rename 切片  测试')).result)
  assert.equal(f.sessions.get(sessionId).title, '切片  测试')
  const mcp = () => f.requests('UpdateMcpServer')
  f.handlers.ListMcpServers = () => ({
    servers: [{ identifier: 'demo', status: mcp().length ? 'ready' : 'offline' }]
  })
  await send('/mcp')
  assert.match(a.updates().at(-1).content.text, /demo.*offline/)
  assert.ok((await send('/mcp reconnect a b')).error)
  assert.equal(mcp().length, 0)
  await send('/mcp reconnect demo')
  assert.match(a.updates().at(-1).content.text, /demo.*ready/)
  await send('/mcp reconnect')
  assert.deepEqual(mcp().map(c => c.params), [
    { action: 8, identifier: 'demo', workspacePath: f.home },
    { action: 8, identifier: '', workspacePath: f.home }
  ])
  assert.equal(f.requests('ListMcpServers').length, 3)
  assert.equal(f.requests('SendAction').length, 0)
})

test('skills discovery failures keep builtins and compact follows the real turn', async t => {
  const f = await fixture(t)
  f.handlers.ListSkills = () => ({ code: 'unavailable' })
  const a = await f.open()
  const { sessionId } = a
  await a.wait(() => a.updates().some(u => u.availableCommands?.some(c => c.name === 'compact')))
  for (const [index, stopReason] of ['end_turn', 'cancelled'].entries()) {
    const turn = a.call('session/prompt', prompt(sessionId, '/compact'))
    await a.wait(() => f.requests('SendAction').length > index)
    if (stopReason === 'cancelled') {
      await a.call('session/cancel', { sessionId })
      f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
    } else f.settle()
    assert.equal((await turn).result.stopReason, stopReason)
  }
})

test('v2 runs local commands during active turns and rejects compact while busy', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const { sessionId } = a
  const send = text => a.call('session/prompt', prompt(sessionId, text))
  assert.ok((await send('working')).result.messageId)
  await a.wait(() => a.updates().some(u => u.sessionUpdate === 'state_update' &&
    u.state === 'running'))
  assert.equal(f.requests('SendAction').length, 1)
  assert.ok((await send('/status')).result.messageId)
  assert.match(a.updates().at(-1).content.text, /Agent.*75%/s)
  assert.equal((await send('/compact')).error?.message, 'Session busy')
  assert.equal(f.requests('SendAction').length, 1)
  f.settle()
})
