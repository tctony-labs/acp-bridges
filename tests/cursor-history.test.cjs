const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, prompt } = require('./harness/cursor.cjs')

// Minimal length-delimited protobuf fields for the locally persisted messages.
function field(id, bytes) {
  const value = Buffer.from(bytes)
  const tag = id * 8 + 2
  const prefix = tag < 128 ? [tag] : [tag % 128 + 128, tag >> 7]
  const size = value.length
  assert.ok(size < 16384)
  const length = size < 128 ? [size] : [size % 128 + 128, size >> 7]
  return Buffer.concat([Buffer.from([...prefix, ...length]), value])
}
const key = s => Buffer.from(s).toString('base64')

function page(id) {
  const image = Buffer.concat([field(1, 'png'), field(7, 'image/png')])
  const user = Buffer.concat([field(1, 'prompt ' + id), field(2, 'u' + id),
    field(3, field(1, image))])
  const call = Buffer.concat([field(1, field(1, 'ls')), field(2, field(1, field(5, 'file')))])
  const tool = field(2, Buffer.concat([field(1, call), field(57, 'call')]))
  const turn = field(1, Buffer.concat([field(1, 'user'), field(2, 'thought'),
    field(2, 'shell'), field(2, 'text')]))
  const blobs = { [id]: turn, user, shell: tool, thought: field(3, field(1, 'think')),
    text: field(1, field(1, 'answer ' + id)) }
  return { turns: [{ turnBlobId: key(id) }], blobs: Object.entries(blobs).map(([name, data]) =>
    ({ blobId: key(name), data: data.toString('base64') })) }
}

test('load and read across pages, restore image blobs, fork with a separate history', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const cwd = f.home
  const sessionId = a.sessionId
  assert.ok(a.init.result.agentCapabilities.sessionCapabilities.fork)
  f.handlers.GetSessionBlobs = () => ({ blobs: [{ blobId: key('png'), data: key('bytes') }] })
  f.handlers.ListSessionTurns = ({ before }) => ({
    page: before ? page('one') : { ...page('two'), nextCursor: key('cursor') }
  })
  const read = await a.call('_session/read', { sessionId })
  assert.equal(f.requests('AttachSession').length, 1)
  const records = read.result.updates
  assert.equal(records[0].content.text, 'prompt one')
  assert.equal(records[1].content.data, key('bytes'))
  assert.equal(records[2].sessionUpdate, 'agent_thought_chunk')
  assert.equal(records[3].title, 'ls')
  assert.equal(records[3].content[0].content.text, 'file')
  assert.equal(records.at(-1).content.text, 'answer two')
  assert.ok((await a.call('session/load', { sessionId, cwd })).result)
  assert.ok(a.updates().some(u => u.content?.data === key('bytes')))
  f.handlers.ForkSession = ({ forkSessionId, workspace }) => {
    f.sessions.set(forkSessionId, { sessionId: forkSessionId, workspace })
    return {}
  }
  const fork = await a.call('session/fork', { sessionId, cwd })
  assert.ok(fork.result.sessionId && fork.result.sessionId !== sessionId)
  assert.equal(f.requests('ForkSession')[0].params.sessionId, sessionId)
  const branch = { sessionId: fork.result.sessionId }
  await a.call('session/set_title', { ...branch, title: 'branch' })
  assert.equal(f.sessions.get(sessionId).title, undefined)
  await a.call('session/delete', branch)
  await a.call('_session/unarchive', branch)
  assert.deepEqual(f.requests('SetSessionArchived').map(r => r.params.archived), [true, false])
  assert.equal(f.requests('SendAction').length, 0)
})

test('oversized turns replay in batches and missing blobs do not hide later replies', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const refs = Array.from({ length: 64 }, (_, i) => 'step' + i)
  const root = field(1, Buffer.concat([field(1, 'user'), ...refs.map(id => field(2, id))]))
  const blobs = [
    { blobId: key('large'), data: key(root) },
    { blobId: key('user'), data: key(field(1, 'prompt large')) },
    ...refs.map(id => ({ blobId: key(id), data: key(field(1, field(1, id))) }))
  ]
  const omitted = 'AGENT_HOST_PAGED_TURN_OMISSION_TOO_LARGE'
  f.handlers.ListSessionTurns = ({ before }) => ({
    page: before ? { turns: [{ turnBlobId: key('large'), omitted }] }
      : { ...page('recent'), nextCursor: key('before') }
  })
  f.handlers.GetSessionBlobs = ({ blobIds }) => ({
    blobs: blobs.filter(b => blobIds.includes(b.blobId)).reverse()
  })
  const read = await a.call('_session/read', { sessionId })
  const replies = read.result.updates.filter(u => u.sessionUpdate === 'agent_message_chunk')
  assert.deepEqual(replies.map(u => u.content.text), [...refs, 'answer recent'])
  assert.ok(f.requests('GetSessionBlobs').every(r => r.params.blobIds.length <= 64))

  blobs.splice(2, 2)
  const partial = await a.call('_session/read', { sessionId })
  assert.deepEqual(partial.result.updates.slice(0, 3).map(u => u.content.text), [
    '[History unavailable]', 'prompt large', 'step2'
  ])

  f.handlers.GetSessionBlobs = () => ({ code: 'not_found' })
  assert.ok((await a.call('session/load', { sessionId, cwd: f.home })).result)
  const texts = a.updates().map(u => u.content?.text).filter(Boolean)
  assert.equal(texts[0], '[History unavailable]')
  assert.equal(texts.at(-1), 'answer recent')
  assert.equal(f.requests('SendAction').length, 0)
})

test('reconnect only replays unseen turns and does not resubmit a running prompt', async t => {
  const f = await fixture(t)
  let turns = [key('one')]
  f.handlers.AttachSession = () => ({ eventId: '2', conversationState: { turns } })
  f.handlers.ListSessionTurns = ({ before }) => ({
    page: before ? page('one') : { ...page('two'), nextCursor: key('before') }
  })
  const a = await f.open()
  const { sessionId } = a
  const pending = a.call('session/prompt', prompt(sessionId, 'go'))
  await a.wait(() => f.requests('SendAction').length)
  f.sessions.get(sessionId).runningTurnId = undefined
  f.disconnect()
  assert.ok((await pending).error)
  await a.wait(() => a.stderr().includes('session restored'))
  await a.wait(() => a.updates().some(u => u.content?.text === 'answer two'))
  const replay = a.frames.find(m => m.method === 'session/push')
  assert.ok(replay)
  await a.wait(() => a.updates().some(u => u.sessionUpdate === 'session_push_end'))
  a.send({ id: replay.id, result: {} })
  const text = a.updates().map(u => u.content?.text).filter(Boolean)
  assert.ok(!text.includes('answer one'))
  assert.equal(text.filter(t => t === 'answer two').length, 1)
  assert.equal(f.requests('SendAction').length, 1)
  assert.equal(f.requests('UpdateDaemonAuth').length, 2)
  f.disconnect()
  await a.wait(() => a.stderr().split('session restored').length === 3)
  assert.equal(a.updates().filter(u => u.content?.text === 'answer two').length, 1)
  f.event({ turnStarted: { turnId: 'other' } })
  f.delta({ textDelta: { text: 'new event' } })
  await a.wait(() => a.updates().some(u => u.content?.text === 'new event'))
})

test('list preview falls back to text blob and survives empty pages', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const blobUser = field(18, 'body')
  const blobTurn = field(1, field(1, 'user'))
  const blobPage = {
    turns: [{ turnBlobId: key('t') }],
    blobs: [
      { blobId: key('t'), data: key(blobTurn) },
      { blobId: key('user'), data: key(blobUser) },
      { blobId: key('body'), data: key('  from   blob  ') }
    ]
  }
  f.handlers.ListSessionTurns = () => ({ page: blobPage })
  const withBlob = await a.call('session/list', { cwd: f.home })
  assert.equal(withBlob.result.sessions[0].title, 'from blob')
  f.handlers.ListSessionTurns = () => ({})
  const empty = await a.call('session/list', { cwd: f.home })
  assert.equal(empty.result.sessions[0].sessionId, sessionId)
  assert.equal(empty.result.sessions[0].title, undefined)
})

test('v2 resume with replayFrom and v1 list pagination', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  f.handlers.ListSessionTurns = () => ({ page: page('one') })
  const b = f.client()
  await b.init(2)
  await b.call('session/resume', { cwd: f.home, sessionId, replayFrom: { type: 'start' } })
  assert.ok(b.updates().some(u => u.sessionUpdate === 'replay_complete'))
  assert.ok(b.updates().some(u => u.sessionUpdate === 'tool_call_update'))
  const base = f.sessions.get(sessionId)
  const first = Array.from({ length: 100 }, (_, i) => ({
    ...base, sessionId: 's' + i, title: 'row'
  }))
  f.handlers.ListSessions = p => ({ sessions: p.updatedBeforeSessionId ? [base] : first })
  const list = await a.call('session/list', { cwd: f.home })
  const next = await a.call('session/list', { cwd: f.home, cursor: list.result.nextCursor })
  assert.equal(f.requests('ListSessions').at(-1).params.updatedBeforeSessionId, 's99')
  assert.equal(next.result.sessions[0].title, 'prompt one')
})

test('rejoining the same running turn skips already displayed stream events', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  f.sessions.get(sessionId).runningTurnId = 'active'
  f.event({ eventId: '2', turnStarted: { turnId: 'active' } })
  const message = (eventId, text) =>
    f.event({ eventId, interactionUpdate: { textDelta: { text } } })
  message('3', 'first')
  await a.wait(() => a.updates().some(u => u.content?.text === 'first'))
  f.disconnect()
  await a.wait(() => a.stderr().includes('session restored'))
  f.event({ eventId: '2', turnStarted: { turnId: 'active' } })
  message('3', 'first')
  message('4', 'second')
  f.settle('active')
  await a.wait(() => a.updates().some(u => u.sessionUpdate === 'session_push_end'))
  assert.deepEqual(a.updates().filter(u => u.content).map(u => u.content.text),
    ['first', 'second'])
})

test('daemon-generated title reaches both clients once and survives reload', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const b = f.client()
  await b.init(2)
  const params = { sessionId, cwd: f.home }
  await b.call('session/resume', params)
  const done = a.call('session/prompt', prompt(sessionId, 'first prompt'))
  await a.wait(() => f.requests('SendAction').length)
  f.settle()
  await done
  const session = f.sessions.get(sessionId)
  session.title = 'Generated'
  for (const type of ['added', 'updated']) {
    f.event({ [type]: { session } }, undefined, 'WatchSessions')
  }
  for (const c of [a, b]) {
    const titles = () => c.updates().filter(u => u.sessionUpdate === 'session_info_update')
    await c.wait(() => titles().length)
    assert.equal((await c.call('session/list', params)).result.sessions[0].title, 'Generated')
    assert.deepEqual(titles().map(u => u.title), ['Generated'])
  }
  await b.call('session/close', { sessionId })
  await b.call('session/resume', params)
  assert.equal(b.updates().filter(u => u.title === 'Generated').length, 2)
  assert.equal(f.requests('SetSessionTitle').length, 0)
  assert.equal(f.requests('SendAction').length, 1)
})

test('replay keeps tool failures, search results, MCP text and later replies', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const data = page('one')
  // McpArgs.args is a map<string, google.protobuf.Value>. McpSuccess uses Struct.
  const entry = Buffer.concat([field(1, 'path'), field(2, field(3, '/repo'))])
  const args = Buffer.concat([field(2, entry), field(4, 'demo'), field(5, 'lookup')])
  const calls = [
    [8, field(1, 'absent'), 2, field(1, 'missing file')],
    [12, field(1, 'target'), 4, field(2, 'protected')],
    [1, field(1, 'sleep 10'), 3, Buffer.from([24, 10])],
    [4, field(2, '*.ts'), 1, field(3, 'index.ts')],
    [5, field(1, 'needle'), 1, field(4, field(2, field(2, field(1, 'match.txt'))))],
    [15, args, 1, field(1, field(1, field(1, 'MCP text')))],
    [15, field(5, 'lookup'), 1, Buffer.concat([Buffer.from([16, 1]), field(3, field(1, entry))])],
    [23, field(1, 'Choose'), 1, field(1, Buffer.concat([field(2, 'a'), field(2, 'b')]))],
    [37, field(1, 'https://example.org'), 1, field(2, 'page body')],
    [8, field(1, 'large'), 1, field(10, 'body')],
    [12, field(1, 'file'), 1, Buffer.concat([field(5, '+b'), field(6, 'a'), field(7, 'b')])]
  ]
  const refs = calls.map(([tag, args, outcome, value], index) => {
    const id = 'c' + index
    const body = Buffer.concat([field(1, args), field(2, field(outcome, value))])
    const call = Buffer.concat([field(tag, body), field(57, id)])
    const step = field(2, index === 3 ? field(34, field(5, call)) : call)
    data.blobs.push({ blobId: key(id), data: key(step) })
    return field(2, id)
  })
  data.blobs.push({ blobId: key('body'), data: key('from blob') })
  data.blobs[0].data = key(field(1, Buffer.concat([field(1, 'user'), ...refs, field(2, 'text')])))
  f.handlers.ListSessionTurns = () => ({ page: data })
  const { updates } = (await a.call('_session/read', { sessionId })).result
  const tools = updates.filter(u => u.toolCallId)
  assert.deepEqual(tools.map(u => u.toolCallId), calls.map((_, i) => 'c' + i))
  assert.deepEqual(tools.filter(u => u.status === 'failed').map(u => u.toolCallId),
    ['c0', 'c1', 'c2', 'c6'])
  const text = index => tools[index].content[0].content.text
  assert.equal(text(0), 'missing file')
  assert.equal(text(1), 'protected')
  assert.match(text(2), /timeout/i)
  assert.equal(text(3), 'index.ts')
  assert.equal(text(4), 'match.txt')
  assert.equal(text(5), 'MCP text')
  assert.equal(tools[5].title, 'demo: lookup')
  assert.deepEqual(tools[5].rawInput, { path: '/repo' })
  assert.equal(tools[5]._meta.is_mcp_tool_call, true)
  assert.equal(tools[6].title, 'lookup')
  assert.deepEqual(JSON.parse(text(6)), { path: '/repo' })
  assert.deepEqual(tools[6].rawOutput.success.structuredContent, { path: '/repo' })
  assert.equal(text(7), 'a, b')
  assert.equal(text(8), 'page body')
  assert.equal(text(9), 'from blob')
  assert.equal(text(10), '+b')
  assert.equal(tools[10].rawOutput.success.beforeFullFileContent, 'a')
  assert.equal(tools[10].rawOutput.success.afterFullFileContent, 'b')
  assert.equal(updates.at(-1).content.text, 'answer one')
  for (const version of [1, 2]) {
    const client = f.client()
    await client.init(version)
    const method = version === 1 ? 'session/load' : 'session/resume'
    await client.call(method, { sessionId, cwd: f.home, replayFrom: { type: 'start' } })
    const frames = client.updates().filter(u => u.toolCallId)
    const phases = version === 1 ? ['tool_call', 'tool_call_update'] : ['tool_call_update']
    assert.deepEqual(frames.map(u => u.sessionUpdate), tools.flatMap(() => phases))
    assert.deepEqual(frames.filter(u => u.sessionUpdate === 'tool_call_update'),
      tools.map(u => ({ ...u, sessionUpdate: 'tool_call_update' })))
  }
  assert.equal(f.requests('SendAction').length, 0)
})
