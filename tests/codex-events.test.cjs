const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId, turn, ended, user } = require('./harness/codex.cjs')

async function open(t, version) {
  const a = await fixture(t)
  await a.request('initialize', initialize(version))
  await a.request('session/new', { cwd: a.home })
  return a
}

const updates = a => a.frames.flatMap(f => f.params?.update ?? [])
const command = { type: 'commandExecution', id: 'shell', command: 'ls', cwd: '/work' }
const search = { type: 'webSearch', id: 'search', query: 'abc' }
const image = { type: 'imageView', id: 'view', path: '/work/image.png' }
const mcp = { type: 'mcpToolCall', id: 'tool', server: 'demo', tool: 'list',
  arguments: { path: '/work', status: 'open' } }
const result = { content: [
  { type: 'text', text: 'one' }, { type: 'image', data: 'AA==' }, { type: 'text', text: 'two' }
], structuredContent: { count: 2 } }
const totals = { totalTokens: 100, inputTokens: 80, outputTokens: 20, cachedInputTokens: 30,
  cacheWriteInputTokens: 5, reasoningOutputTokens: 10 }
const tokenUsage = { total: totals, last: { ...totals, totalTokens: 50 }, modelContextWindow: 1000 }

for (const version of [1, 2]) {
  test('Codex v' + version + ' delivers usage, search, images and live tool output', async t => {
    const a = await open(t, version)
    const pending = a.request('session/prompt', { sessionId: threadId, prompt: user.content })
    const req = await a.wait(() => a.backend.find(f => f.method === 'turn/start'))
    a.notify('turn/started', { turn })
    a.notify('item/started', { item: { ...user, clientId: req.params.clientUserMessageId } })
    const unknownWindow = { ...tokenUsage, modelContextWindow: null }
    a.notify('thread/tokenUsage/updated', { tokenUsage: unknownWindow })
    a.notify('thread/tokenUsage/updated', { tokenUsage })
    for (const item of [search, image, command, mcp]) a.notify('item/started', { item })
    a.notify('item/commandExecution/outputDelta', { itemId: 'shell', delta: '你好\n' })
    a.notify('item/mcpToolCall/progress', { itemId: 'tool', message: 'Reading' })
    a.notify('item/agentMessage/delta', { itemId: 'reply', delta: 'ok' })
    await a.wait(() => updates(a).some(u => u.content?.text === 'ok'))
    const tools = id => updates(a).filter(u => u.toolCallId === id)
    assert.deepEqual(updates(a).filter(u => u.sessionUpdate === 'usage_update'), [
      { sessionUpdate: 'usage_update', used: 50, size: 1000 }
    ])
    assert.equal(tools('search')[0].kind, 'search')
    assert.equal(tools('search')[0].title, 'Web search: abc')
    assert.equal(tools('tool')[1]._meta.mcp_output_delta.data, 'Reading')
    assert.equal(tools('tool')[1]._meta.is_mcp_tool_call, true)
    if (version === 1) {
      assert.deepEqual(tools('shell')[1]._meta.terminal_output_delta,
        { terminal_id: 'shell', data: '你好\n' })
    } else {
      const terminal = updates(a).filter(u => u.terminalId === 'shell')
      assert.equal(terminal[0].command, 'ls')
      assert.equal(Buffer.from(terminal[1].data, 'base64').toString(), '你好\n')
      assert.equal(tools('shell')[0].sessionUpdate, 'tool_call_update')
    }
    for (const item of [search, image, { ...command, exitCode: 0 }, { ...mcp, result }]) {
      a.notify('item/completed', { item: { ...item, status: 'completed' } })
    }
    a.notify('turn/completed', { turn: ended })
    const response = await pending
    const idle = version === 2 ? await a.wait(() => updates(a).find(u => u.state === 'idle'))
      : response.result
    assert.deepEqual(idle.usage, { totalTokens: 100, inputTokens: 45, cachedReadTokens: 30,
      cachedWriteTokens: 5, outputTokens: 20, thoughtTokens: 10 })
    assert.equal(tools('search').at(-1).status, 'completed')
    const [start, , finish] = tools('tool')
    for (const call of [start, finish]) {
      assert.equal(call.kind, 'other')
      assert.equal(call.title, 'demo: list')
      assert.deepEqual(call.rawInput, mcp.arguments)
      assert.deepEqual(call._meta, { is_mcp_tool_call: true })
    }
    assert.deepEqual(finish.rawOutput, result)
    assert.deepEqual(finish.content, [{ type: 'content', content: {
      type: 'text', text: 'one\ntwo'
    } }])
    assert.equal(tools('view').length, 1)
    assert.equal(tools('view')[0].locations[0].path, image.path)
    assert.equal(tools('shell').at(-1).status, 'completed')
    if (version === 1) assert.equal(tools('shell').at(-1)._meta.terminal_exit.exit_code, 0)
    else assert.equal(updates(a).find(u => u.exitStatus).exitStatus.exitCode, 0)
  })

  test('Codex v' + version + ' replays MCP structured results and errors', async t => {
    const a = await open(t, version)
    const structured = { content: [], structuredContent: { total: 42 } }
    const error = { message: 'unavailable' }
    a.results['thread/resume'].thread.turns = [{ ...ended, items: [
      { ...mcp, server: '', result: structured, status: 'completed' },
      { ...mcp, id: 'bad', arguments: null, status: 'failed', error, result: null }
    ] }]
    const method = version === 1 ? 'session/load' : 'session/resume'
    await a.request(method, { sessionId: threadId, cwd: a.home, replayFrom: { type: 'start' } })
    const calls = updates(a).filter(u => u.toolCallId)
    const phases = version === 1 ? ['tool_call', 'tool_call_update'] : ['tool_call_update']
    assert.deepEqual(calls.map(u => u.sessionUpdate), [...phases, ...phases])
    const [ok, bad] = calls.filter(u => u.sessionUpdate === 'tool_call_update')
    assert.equal(ok.title, 'list')
    assert.deepEqual(ok.rawInput, mcp.arguments)
    assert.deepEqual(JSON.parse(ok.content[0].content.text), structured.structuredContent)
    assert.deepEqual(ok.rawOutput, structured)
    assert.equal(bad.status, 'failed')
    assert.deepEqual(bad.rawInput, {})
    assert.equal(bad.content[0].content.text, error.message)
  })
}

test('late events cannot reopen a finished turn or take over the next prompt', async t => {
  const a = await open(t, 1)
  a.notify('turn/started', { turn })
  a.notify('item/started', { item: command })
  a.notify('turn/completed', { turn: { ...ended, status: 'interrupted' } })
  await a.wait(() => updates(a).some(u => u.sessionUpdate === 'session_push_end'))
  const push = a.frames.find(f => f.method === 'session/push')
  a.send({ id: push.id, result: {} })
  const second = { ...turn, id: 'second' }
  a.results['turn/start'] = { turn: second }
  const pending = a.request('session/prompt', { sessionId: threadId, prompt: user.content })
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn: second })
  a.notify('item/completed', { item: user })
  a.notify('item/started', { item: search })
  a.notify('item/started', { turnId: second.id, item: mcp })
  a.notify('item/completed', { item: { ...mcp, status: 'failed' } })
  a.notify('item/completed', { item: { ...command, exitCode: 0 } })
  a.notify('item/completed', { item: { ...command, exitCode: 0 } })
  a.notify('item/commandExecution/outputDelta', { itemId: command.id, delta: 'late' })
  a.notify('turn/completed', { turn: { ...second, status: 'interrupted' } })
  assert.equal((await pending).result.stopReason, 'cancelled')
  const tools = updates(a).filter(u => u.toolCallId)
  assert.deepEqual(tools.map(u => u.toolCallId), ['shell', 'tool', 'shell'])
  assert.equal(tools[2].status, 'completed')
  assert.equal(a.frames.filter(f => f.method === 'session/push').length, 1)
})

test('history shows completed-only search, image and terminal output without a push', async t => {
  const a = await open(t, 1)
  const action = { type: 'openPage', url: 'https://example.org' }
  a.results['thread/resume'].thread.turns = [{ ...ended, items: [
    { ...search, action }, image, { ...command, aggregatedOutput: 'saved', exitCode: 0 }
  ] }]
  await a.request('session/load', { sessionId: threadId, cwd: a.home })
  const frames = updates(a).filter(u => u.toolCallId)
  assert.deepEqual(frames.map(u => [u.sessionUpdate, u.toolCallId]), [
    ['tool_call', 'search'], ['tool_call_update', 'search'],
    ['tool_call', 'view'], ['tool_call_update', 'view'],
    ['tool_call', 'shell'], ['tool_call_update', 'shell']
  ])
  const tools = frames.filter(u => u.sessionUpdate === 'tool_call_update')
  assert.deepEqual(tools.map(u => u.kind), ['search', 'read', 'execute'])
  assert.ok(tools.every(u => u.status === 'completed'))
  assert.equal(tools[0].title, 'Open page: https://example.org')
  assert.equal(tools[2].content[0].content.text, 'saved')
  assert.ok(!a.frames.some(f => f.method === 'session/push'))
})

for (const version of [1, 2]) {
  test('Codex v' + version + ' tracks automatic compaction through interruption', async t => {
    const a = await open(t, version)
    const pending = a.request('session/prompt', { sessionId: threadId, prompt: user.content })
    const req = await a.wait(() => a.backend.find(f => f.method === 'turn/start'))
    a.notify('turn/started', { turn })
    a.notify('item/started', { item: { ...user, clientId: req.params.clientUserMessageId } })
    const item = { type: 'contextCompaction', id: 'first' }
    a.notify('item/started', { item })
    a.notify('item/started', { item })
    a.notify('item/completed', { item })
    a.notify('item/completed', { item })
    a.notify('item/agentMessage/delta', { itemId: 'reply', delta: 'continued' })
    const second = { ...item, id: 'second' }
    a.notify('item/started', { item: second })
    a.notify('turn/completed', { turn: { ...ended, status: 'interrupted' } })
    a.notify('item/completed', { item: second })
    a.notify('thread/tokenUsage/updated', { tokenUsage })
    await a.wait(() => updates(a).some(u => u.sessionUpdate === 'usage_update'))
    const response = await pending
    const end = version === 1 ? response.result : updates(a).find(u => u.state === 'idle')
    assert.equal(end.stopReason, 'cancelled')
    const tools = updates(a).filter(u => u.toolCallId)
    const start = version === 1 ? 'tool_call' : 'tool_call_update'
    assert.deepEqual(tools.map(u => [u.toolCallId, u.sessionUpdate, u.status]), [
      ['first', start, 'in_progress'], ['first', 'tool_call_update', 'completed'],
      ['second', start, 'in_progress'], ['second', 'tool_call_update', 'failed']
    ])
    assert.equal(tools[0].title, 'Compacting context')
    assert.deepEqual(updates(a).filter(u => u.sessionUpdate === 'agent_message_chunk')
      .map(u => u.content.text), ['continued'])
    assert.ok(!a.frames.some(f => f.method === 'session/push'))
  })
}
