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

test('summarize the final top-level exec after setup when a turn ends', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  await a.request('session/new', { cwd: a.home })
  a.results[list] = { data: [{ ...row, command: require('./harness/background.cjs').script }] }
  a.notify('turn/started', { turn })
  a.notify('turn/completed', { turn: ended })
  const m = await a.wait(() => a.frames.find(m => m.method === '_session/background'))
  assert.deepEqual(m.params.tasks, [
    { id: '42', toolCallId: 'call', title: 'just site', canStop: true }
  ])
})

test('background titles omit arguments and reject ambiguous scripts on resume', async t => {
  const cases = [
    ['cdx exec private', 'cdx'],
    ['/private/bin/python3 -c "private"', 'python3'],
    ['just site --token private', 'just site'],
    ['exec /private/bin/just build-docs private', 'just build-docs'],
    ['just --dotenv-path private', 'just'],
    ['just TOKEN=private site', 'just'],
    ['just $private', 'just'],
    ['just "private"', 'just'],
    ['just site/private', 'just'],
    ['TOKEN=/path/private cdx exec private', 'Shell'],
    ['set -e\nTOKEN=private\nexec just site\n# private\n', 'just site'],
    ['set -e\njust site\nrm -rf private', 'Shell'],
    ['set -e; echo private; exec just private', 'Shell'],
    ['set -e\n# exec just private', 'Shell'],
    ['set -e\necho "text\nexec just private\n# end"', 'Shell'],
    ["set -e\necho 'text\nexec just private\n# end'", 'Shell'],
    ['set -e\necho `text\nexec just private\n# end`', 'Shell'],
    ['set -e\ncat <<EOF\nexec just private\nEOF', 'Shell'],
    ['cat <<-EOF\n\texec just private', 'Shell'],
    ["cat <<'exec just private'\ntext\nexec just private", 'Shell'],
    ['set -e\nif true; then\nexec just private\nfi', 'Shell'],
    ['set -e\nif true; then\nexec just private', 'Shell'],
    ['set -e\nfor i in a; do\nexec just private', 'Shell'],
    ['set -e\nfalse &&\n# comment\nexec just private', 'Shell'],
    ['set -e\necho \\\nexec just private', 'Shell'],
    ['set -e\nexec just private || cleanup', 'Shell'],
    ['set -e\nexec just private\necho done', 'Shell'],
    ['set -e\nexec just private\nexec just site', 'Shell'],
    ['set -e\nexec "$private"', 'Shell'],
    ['set -e\nexec just site # private', 'just site'],
    ['set -e\nfor i in $(seq 1 3); do test "$i"; done\nexec just site', 'just site'],
    ['set -e\nfor i in {1..3}; do :; done\nexec just site', 'just site'],
    ['set -e\necho "# private" # <<EOF\nexec just site', 'just site'],
    ['set -e\ncat <<-EOF\n\texec just private\n\tEOF\nexec just site', 'just site'],
    ['set -e\n<<EOF\nexec just private', 'Shell'],
    ['set -e\ncat <<<EOF\nif true; then\nEOF\nexec just private', 'Shell'],
    ['set -e\necho text;# <<EOF\ncat <<TAG\nEOF\nexec just private', 'Shell'],
    ['set -e\ncat <<EOF\nexec just private\n# EOF', 'Shell'],
    ['set -e\ncat <<ONE <<TWO\nONE\nexec just private', 'Shell'],
    ['set -e\nvalue=$(\nexec just private', 'Shell'],
    ['set -e\ncase x in\nx)\nexec just private', 'Shell'],
    ['set -e\nexec just private &', 'Shell'],
    ['set -e\nexec just private | cat', 'Shell'],
    ['exec TOKEN=/path/private just site', 'Shell'],
    ['exec just site --key=private', 'just site'],
    ['just ' + 'x'.repeat(80), 'just'],
    [{ command: 'private' }, 'Shell'],
    [null, 'Shell']
  ]
  const a = await fixture(t)
  await a.request('initialize', initialize(2))
  a.results[list] = { data: cases.map(([command], i) => ({
    itemId: 'call-' + i, processId: String(i), command
  })) }
  await a.request('session/resume', { sessionId, cwd: a.home })
  const m = await a.wait(() => a.frames.find(m => m.method === '_session/background'))
  assert.equal(m.params.tasks.length, cases.length)
  cases.forEach(([command, title], i) => {
    assert.equal(m.params.tasks[i].title, title, JSON.stringify(command))
  })
  assert.ok(!JSON.stringify(m.params).includes('private'))
})
