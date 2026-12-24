const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, initialize, threadId, turn, ended } = require('./harness/codex.cjs')

const list = 'thread/backgroundTerminals/list'
const terminate = 'thread/backgroundTerminals/terminate'
const sessionId = threadId
const row = { itemId: 'call', processId: '42', command: 'cdx exec private' }

test('only live terminals survive a turn, stop one without interrupting the thread', async t => {
  const a = await fixture(t)
  const init = await a.request('initialize', initialize(1))
  assert.ok(init.result._meta.backgroundTasks.supported)
  await a.request('session/new', { cwd: a.home })
  a.results[list] = { data: [row] }
  a.notify('turn/started', { turn })
  a.notify('turn/completed', { turn: ended })
  const latest = () => a.frames.filter(m => m.method === '_session/background').at(-1)?.params
  await a.wait(latest)
  const [task] = latest().tasks
  assert.equal(task.toolCallId, row.itemId)
  assert.ok(task.canStop)
  assert.ok(!JSON.stringify(task).includes('private'))
  const stop = taskId => a.request('_session/background/stop', { sessionId, taskId })
  assert.ok((await stop('other')).error)
  a.results[terminate] = { terminated: false }
  assert.ok((await stop(task.id)).error)
  a.results[terminate] = { terminated: true }
  assert.ok((await stop(task.id)).result)
  assert.deepEqual(a.backend.filter(m => m.method === terminate).map(m => m.params),
    Array(2).fill({ threadId, processId: '42' }))
  assert.ok(!a.backend.some(m => m.method === 'turn/interrupt'))
  a.results[list] = { data: [] }
  await a.wait(() => latest().tasks.length === 0)
})

test('resume queries the live thread, including subsequent terminal pages', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(2))
  a.results[list] = ({ id, params }, reply) => reply({ id, result: params.cursor
    ? { data: [row] } : { data: [], nextCursor: 'next' } })
  await a.request('session/resume', { sessionId, cwd: a.home })
  const m = await a.wait(() => a.frames.find(m => m.method === '_session/background'))
  assert.equal(m.params.tasks.length, 1)
  assert.equal(m.params.sessionId, threadId)
})

test('a foreground terminal does not become a new background task during a later turn', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  a.results[list] = { data: [row] }
  await a.request('session/resume', { sessionId, cwd: a.home })
  const events = () => a.frames.filter(m => m.method === '_session/background')
  await a.wait(() => events().length)
  a.notify('turn/started', { turn: { ...turn, id: 'new' } })
  a.results[list] = { data: [{ itemId: 'current', processId: '43', command: 'test' }] }
  await a.wait(() => events().length === 2)
  assert.deepEqual(events()[1].params.tasks, [])
  assert.ok((await a.request('_session/background/stop', { sessionId, taskId: '43' })).error)
  assert.ok(!a.backend.some(m => m.method === terminate))
})
