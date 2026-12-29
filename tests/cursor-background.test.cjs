const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture } = require('./harness/cursor.cjs')

test('watch only running work, stop by ID when supported, clear on completion', async t => {
  const f = await fixture(t)
  const watch = 'WatchSessionBackgroundWork'
  const one = { id: '1', hasAbort: true, kind: 'AGENT_HOST_BACKGROUND_WORK_KIND_SHELL',
    state: 'AGENT_HOST_BACKGROUND_WORK_STATE_RUNNING', metadata: { command: 'private' } }
  f.handlers[watch] = () => ({ snapshot: { work: [one, { ...one, id: '2', hasAbort: false },
    { ...one, id: '3', state: 'AGENT_HOST_BACKGROUND_WORK_STATE_QUEUED' }] } })
  const a = await f.open()
  assert.ok(a.init.result._meta.backgroundTasks.supported)
  const { sessionId } = a
  const latest = () => a.frames.filter(m => m.method === '_session/background').at(-1)?.params
  await a.wait(latest)
  assert.equal(latest().sessionId, sessionId)
  assert.deepEqual(latest().tasks.map(t => t.id), ['1', '2'])
  assert.ok(!JSON.stringify(latest()).includes('private'))
  const stop = taskId => a.call('_session/background/stop', { sessionId, taskId })
  assert.ok((await stop('2')).error)
  assert.ok((await stop('3')).error)
  f.handlers.AbortBackgroundWork = () => ({ aborted: false })
  assert.ok((await stop('1')).error)
  f.handlers.AbortBackgroundWork = () => ({ aborted: true })
  assert.ok((await stop('1')).result)
  assert.deepEqual(f.requests('AbortBackgroundWork').map(r => r.params),
    Array(2).fill({ sessionId, workId: '1' }))
  f.event({ state: {} }, sessionId, watch)
  await a.wait(() => latest()?.tasks.length === 0)
  assert.ok((await stop('1')).error)
  assert.equal(f.requests('SendAction').length, 0)
})

test('restore running subagents after reconnect, without reviving stale tasks', async t => {
  const f = await fixture(t)
  const watch = 'WatchSessionBackgroundWork'
  let id = 'before'
  f.handlers[watch] = () => ({ snapshot: { work: [{
    id, kind: 'AGENT_HOST_BACKGROUND_WORK_KIND_SUBAGENT',
    state: 'AGENT_HOST_BACKGROUND_WORK_STATE_RUNNING'
  }] } })
  const a = await f.open(2)
  const tasks = () => a.frames.filter(m => m.method === '_session/background')
    .map(m => m.params.tasks.map(t => t.id))
  await a.wait(() => tasks().length)
  id = 'after'
  f.disconnect()
  await a.wait(() => tasks().length === 3)
  assert.deepEqual(tasks(), [['before'], [], ['after']])
  assert.equal(f.requests('SendAction').length, 0)
})

test('only recognize reliable shell titles and keep subagents distinct', async t => {
  const { script } = require('./harness/background.cjs')
  const f = await fixture(t)
  const cases = [
    [script, 'just site'],
    ['just site --token private', 'just site'],
    ['set -e\ncat <<EOF\nexec just private\nEOF', 'Shell'],
    ['private', 'Shell'],
    ['echo private', 'Shell'],
    [undefined, 'Shell']
  ]
  const work = cases.map(([title], i) => ({
    id: String(i), kind: 'AGENT_HOST_BACKGROUND_WORK_KIND_SHELL',
    state: 'AGENT_HOST_BACKGROUND_WORK_STATE_RUNNING', hasAbort: true,
    metadata: { title, cwd: 'private', command: 'private', toolCallId: 'private' }
  }))
  work.push({ ...work[0], id: 'agent', kind: 'AGENT_HOST_BACKGROUND_WORK_KIND_SUBAGENT' })
  f.handlers.WatchSessionBackgroundWork = () => ({ snapshot: { work } })
  const a = await f.open(2)
  const latest = () => a.frames.find(m => m.method === '_session/background')
  await a.wait(latest)
  const tasks = latest().params.tasks
  assert.deepEqual(tasks.map(task => task.title), [...cases.map(([, title]) => title), 'Subagent'])
  assert.ok(!JSON.stringify(tasks).includes('private'))
})
