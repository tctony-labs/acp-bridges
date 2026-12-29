const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, promptParams } = require('./harness/client.cjs')

function command(id) {
  return {
    type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_RUNNING',
    metadata: { toolCall: { id: 'call-' + id } }, runCommand: { commandLine: 'private' },
    taskDetails: { id, title: 'Review', progress: 'private', logUri: 'private',
      movedToBackgroundAt: new Date().toISOString() }
  }
}

const background = m => m.method === '_session/background'
const read = (a, id) => a.readUntil(m => m.id === id && !m.method)

test('detached commands survive idle, stop only the selected step during another turn', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  const send = (id, taskId) => a.request(id, '_session/background/stop', { sessionId, taskId })
  send(4, '')
  assert.equal((await read(a, 4)).msg.error.code, -32602)
  a.request(5, 'session/prompt', promptParams(sessionId, 'slow-background'))
  await until(() => conv.steps.length > 0)
  const step = command('a')
  const details = step.taskDetails
  delete step.taskDetails
  const index = conv.steps.push(step) - 1
  server.sendStepsUpdate(conv, [index])
  await a.readUntil(m => m.params?.update?.toolCallId === 'call-a')
  step.taskDetails = details
  server.sendStepsUpdate(conv, [index])
  step.taskDetails.progress = 'private update'
  server.sendStepsUpdate(conv, [index])
  const events = (await read(a, 5)).seen.filter(background)
  assert.deepEqual(events.map(m => m.params), [{ sessionId,
    tasks: [{ id: 'a', title: 'Review', toolCallId: 'call-a', canStop: true }] }])
  a.request(6, 'session/prompt', promptParams(sessionId, 'slow-background'))
  send(7, 'other')
  assert.ok((await read(a, 7)).msg.error)
  send(8, 'a')
  const stopped = await read(a, 8)
  assert.ok(stopped.msg.result)
  const ended = await read(a, 6)
  assert.equal(ended.msg.result.stopReason, 'end_turn')
  assert.deepEqual([...stopped.seen, ...ended.seen].find(background).params.tasks, [])
  assert.deepEqual(server.calls.filter(c => c.method.startsWith('Cancel')).map(c => c.body),
    [{ cascadeId: sessionId, stepIndices: [index] }])
})

test('resume restores only active tasks and rejects a stale step before cancellation', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  const { init } = await a.handshake()
  assert.ok(init.result._meta.backgroundTasks.supported)
  const conv = server.makeConv('saved', { steps: [
    { ...command('old'), status: 'CORTEX_STEP_STATUS_DONE' }, command('live')
  ] })
  a.request(3, 'session/resume', { sessionId: 'saved', cwd: home })
  const opened = await read(a, 3)
  assert.deepEqual(opened.seen.find(background).params.tasks.map(v => v.id), ['live'])
  conv.steps[1] = command('replacement')
  a.request(4, '_session/background/stop', { sessionId: 'saved', taskId: 'live' })
  assert.ok((await read(a, 4)).msg.error)
  assert.ok(!server.calls.some(c => c.method.startsWith('Cancel')))
})

test('reattach restores background work without a new prompt or progress text', async t => {
  const { client, server, home } = await fixture(t)
  const a = client()
  a.request(1, 'initialize', { protocolVersion: 2 })
  await read(a, 1)
  const conv = server.makeConv('saved', { steps: [command('old')] })
  a.request(2, 'session/resume', { sessionId: 'saved', cwd: home })
  assert.ok((await read(a, 2)).seen.some(background))
  conv.steps = [command('new')]
  await server.restart({ newToken: 'second' })
  assert.deepEqual((await a.readUntil(background)).msg.params.tasks, [])
  const restored = await a.readUntil(background)
  assert.deepEqual(restored.msg.params.tasks.map(t => t.id), ['new'])
  conv.steps[0].status = 'CORTEX_STEP_STATUS_DONE'
  server.sendStepsUpdate(conv, [0])
  assert.deepEqual((await a.readUntil(background)).msg.params.tasks, [])
  assert.ok(!server.calls.some(c => c.method === 'SendUserCascadeMessage'))
})

test('prefer native task titles, summarize commands only for unnamed or generic tasks', async t => {
  const { script } = require('./harness/background.cjs')
  const { client, server, home } = await fixture(t)
  const a = client()
  await a.handshake()
  const cases = [
    ['Preview docs', script, 'Preview docs'],
    ['Run command', script, 'just site'],
    ['set', script, 'just site'],
    ['set -e', script, 'just site'],
    ['  Review  ', script, 'Review'],
    ['cdx exec private', '  cdx exec private ', 'cdx'],
    ['TOKEN=private', 'just site', 'just site'],
    ['Run cdx exec private', 'cdx exec private', 'cdx'],
    ['cdx exec private', 'set -e\ncdx exec private\nexec just site', 'just site'],
    ['Build & preview docs', script, 'Build & preview docs'],
    ['', 'cdx exec private', 'cdx'],
    ['  ', script, 'just site'],
    [script, script, 'just site'],
    ['cdx exec private', 'cdx exec private', 'cdx'],
    [undefined, 'set -e\necho private', 'Task'],
    [undefined, undefined, 'Task']
  ]
  const steps = cases.map(([title, commandLine], i) => {
    const step = command(String(i))
    step.taskDetails.title = title
    step.taskDetails.description = 'private'
    step.runCommand = { commandLine, combinedOutput: { full: 'private' } }
    return step
  })
  const agent = command('agent')
  agent.type = 'CORTEX_STEP_TYPE_INVOKE_SUBAGENT'
  delete agent.runCommand
  delete agent.taskDetails.title
  agent.invokeSubagent = { prompt: 'private' }
  const proposed = command('proposed')
  proposed.runCommand = { proposedCommandLine: 'just site --token private' }
  delete proposed.taskDetails.title
  server.makeConv('saved', { steps: [...steps, agent, proposed] })
  a.request(3, 'session/resume', { sessionId: 'saved', cwd: home })
  const tasks = (await read(a, 3)).seen.find(background).params.tasks
  const titles = cases.map(([, , title]) => title)
  assert.deepEqual(tasks.map(task => task.title), [...titles, 'Subagent', 'just site'])
  assert.ok(!JSON.stringify(tasks).includes('private'))
})
