const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId, ended } = require('./harness/codex.cjs')

const sessionId = threadId
const prompt = text => ({ sessionId, prompt: [{ type: 'text', text }] })
const updates = a => a.frames.filter(f => f.params?.update).map(f => f.params.update)
const menus = a => a.frames.filter(f => f.params?.update?.sessionUpdate ===
  'available_commands_update')

for (const version of [1, 2]) {
  test('Codex v' + version + ' publishes skills for each session setup', async t => {
    const a = await fixture(t)
    await a.request('initialize', initialize(version))
    const skill = { name: 'triage', description: 'Details', shortDescription: 'Investigate' }
    a.results['skills/list'] = { data: [
      { skills: [skill, { name: 'disabled', enabled: false }] },
      { skills: [{ ...skill, shortDescription: 'Duplicate' }, { name: 'extra' }] }
    ] }
    a.results['thread/fork'] = a.results['thread/start']
    const methods = version === 1 ? ['new', 'load', 'resume', 'fork'] : ['new', 'resume', 'fork']
    for (const method of methods) {
      a.frames.length = 0
      const setup = await a.request('session/' + method, {
        sessionId, cwd: a.home, additionalDirectories: ['/extra']
      })
      assert.ok(setup.result)
      const list = a.backend.findLast(f => f.method === 'skills/list')
      assert.deepEqual(list?.params.cwds, [a.home, '/extra'])
      let commands = setup.result.availableCommands
      if (version === 1) {
        assert.equal(commands, undefined)
        const notification = await a.wait(() => menus(a)[0])
        assert.ok(a.frames.indexOf(notification) > a.frames.indexOf(setup))
        assert.equal(notification.params.sessionId, sessionId)
        commands = notification.params.update.availableCommands
      } else {
        assert.equal(menus(a).length, 0)
      }
      for (const name of ['usage', 'status']) assert.ok(commands.some(c => c.name === name))
      const kind = version === 2 ? { type: 'command' } : {}
      assert.deepEqual(commands.filter(c => c.name.startsWith('$')), [
        { name: '$triage', description: 'Investigate', input: null, ...kind },
        { name: '$extra', description: 'extra', input: null, ...kind }
      ])
    }
  })
}

async function open(t, version = 1, skills = []) {
  const a = await fixture(t)
  await a.request('initialize', initialize(version))
  a.results['skills/list'] = { data: [{ skills }] }
  await a.request('session/new', { cwd: a.home })
  if (version === 1) await a.wait(() => menus(a).length)
  return a
}

const messages = a => updates(a).filter(u => u.sessionUpdate === 'agent_message_chunk')
  .map(u => u.content.text)
const calls = (a, method) => a.backend.filter(f => f.method === method).map(f => f.params)

async function run(a, text) {
  const reply = await a.request('session/prompt', prompt(text))
  assert.deepEqual(reply.result, { stopReason: 'end_turn' }, JSON.stringify(reply))
  return messages(a).at(-1)
}

test('skill discovery errors keep builtins available and the session usable', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  a.results['skills/list'] = ({ id }, rpc) => rpc({ id, error: { message: 'private-value' } })
  const setup = await a.request('session/new', { cwd: a.home })
  assert.equal(setup.result.sessionId, sessionId)
  const menu = await a.wait(() => menus(a)[0])
  assert.equal(menu.params.update.availableCommands.length, 12)
  assert.equal((await a.request('session/prompt', prompt('/skills'))).error.code, -32000)
  assert.match(a.stderr(), /skills\/list/)
  assert.doesNotMatch(a.stderr(), /private-value/)
  assert.equal(calls(a, 'turn/start').length, 0)
})

test('invalid command arguments never start turns or perform actions', async t => {
  const a = await open(t)
  for (const name of ['rename', 'review-branch', 'review-commit', 'goal', 'plan extra',
    'logout extra', 'compact extra', 'mcp invalid', 'goal ' + 'x'.repeat(4001)]) {
    assert.ok((await run(a, '/' + name)).includes('/' + name.split(' ')[0]))
  }
  assert.equal(messages(a).length, 9)
  assert.ok(!a.backend.some(f => /^(turn|review|thread\/(goal|compact|name))\//.test(f.method)))
  assert.equal(calls(a, 'account/logout').length, 0)
})

test('plan toggles the next turn mode, skills and paths still use normal prompts', async t => {
  const skill = { name: 'triage', path: '/skills/triage/SKILL.md' }
  const a = await open(t, 1, [skill])
  for (const [i, text] of ['/$triage investigate', '/plan/example'].entries()) {
    await run(a, '/plan ')
    const config = updates(a).findLast(u => u.sessionUpdate === 'config_option_update')
    const mode = config.configOptions.find(o => o.id === 'collaboration_mode')
    assert.equal(mode.currentValue, i ? 'default' : 'plan')
    const pending = run(a, text)
    const start = await a.wait(() => calls(a, 'turn/start')[i])
    assert.equal(start.collaborationMode?.mode, i ? undefined : 'plan')
    assert.equal(start.input[0].text, text)
    assert.deepEqual(start.input.slice(1), i ? [] : [{ type: 'skill', ...skill }])
    a.notify('turn/completed', { turn: ended })
    await pending
  }
})

test('status, skills, mcp, rename, goals and logout use shared server requests', async t => {
  const a = await open(t)
  const tokenUsage = { total: { totalTokens: 500 }, last: { totalTokens: 100 },
    modelContextWindow: 1000 }
  a.notify('thread/tokenUsage/updated', { tokenUsage })
  a.results['account/rateLimits/read'] = { rateLimits: {
    primary: { usedPercent: 25, windowDurationMins: 300 }
  } }
  const status = await run(a, '/status')
  assert.equal(await run(a, '/usage'), status)
  assert.equal(calls(a, 'turn/start').length, 0)
  for (const value of ['gpt-5', a.home, '500', '100', '1000', '75%']) {
    assert.ok(status.includes(value), status)
  }
  a.results['skills/list'] = { data: [{ skills: [{ name: 'new', description: 'Added' }] }] }
  assert.match(await run(a, '/skills'), /new.*Added/)
  a.results['mcpServerStatus/list'] = { data: [{ name: 'demo', runtimeStatus: 'connected' }] }
  assert.match(await run(a, '/mcp'), /demo.*connected/)
  await run(a, '/mcp reconnect')
  assert.equal(calls(a, 'config/mcpServer/reload').length, 1)
  await run(a, '/rename Some title')
  assert.deepEqual(calls(a, 'thread/name/set'), [{ threadId, name: 'Some title' }])
  for (const arg of ['finish tests', 'pause', 'resume', 'clear']) await run(a, '/goal ' + arg)
  const base = { threadId, origin: 'user' }
  assert.deepEqual(calls(a, 'thread/goal/set'), [
    { ...base, objective: 'finish tests', status: 'active' },
    { ...base, status: 'paused' }, { ...base, status: 'active' }
  ])
  assert.deepEqual(calls(a, 'thread/goal/clear'), [base])
  a.results['account/read'] = { account: null }
  await run(a, '/logout')
  assert.equal(calls(a, 'account/logout').length, 1)
  assert.equal(a.frames.findLast(f => f.method === 'auth/status_update').params.state,
    'unauthenticated')
  assert.equal(calls(a, 'turn/start').length, 0)
})

test('reviews and compact await the command turn and display results', async t => {
  const a = await open(t)
  const turn = { id: 'review', status: 'inProgress', items: [] }
  a.results['review/start'] = { turn, reviewThreadId: threadId }
  a.results['thread/compact/start'] = {}
  const targets = [
    ['/review', { type: 'uncommittedChanges' }],
    ['/review check this', { type: 'custom', instructions: 'check this' }],
    ['/review-branch main', { type: 'baseBranch', branch: 'main' }],
    ['/review-commit abc', { type: 'commit', sha: 'abc', title: null }],
    ['/compact', null]
  ]
  for (const [i, [text, target]] of targets.entries()) {
    const pending = run(a, text)
    if (target) {
      const params = await a.wait(() => calls(a, 'review/start')[i])
      assert.deepEqual(params, { threadId, target, delivery: 'inline' })
    } else {
      assert.deepEqual(await a.wait(() => calls(a, 'thread/compact/start')[0]), { threadId })
    }
    a.notify('turn/started', { turn })
    const item = target ? { type: 'exitedReviewMode', review: 'Review ' + i }
      : { type: 'contextCompaction' }
    a.notify('item/completed', { item: { ...item, id: 'result' + i } })
    a.notify('turn/completed', { turn: { ...turn, status: 'completed' } })
    assert.equal(await pending, item.review ?? 'Context compacted.')
  }
  assert.equal(calls(a, 'turn/start').length, 0)
  assert.ok(!a.frames.some(f => f.method === 'session/push'))
})

test('v2 commands acknowledge once without waiting for a user item', async t => {
  const a = await open(t, 2)
  for (const text of ['/plan', '/compact']) {
    const params = { ...prompt(text), idempotencyKey: text }
    const reply = await a.request('session/prompt', params)
    assert.ok(reply.result.messageId)
    assert.deepEqual((await a.request('session/prompt', params)).result, reply.result)
    const echo = updates(a).filter(u => u.sessionUpdate === 'user_message_chunk'
      && u.messageId === reply.result.messageId)
    assert.deepEqual(echo.map(u => u.content.text), [text])
  }
  assert.equal(calls(a, 'thread/compact/start').length, 1)
  assert.equal(calls(a, 'turn/start').length, 0)
})

test('skill changes refresh completion without reopening the session', async t => {
  const a = await open(t)
  a.results['skills/list'] = { data: [{ skills: [{ name: 'new' }] }] }
  a.rpc({ method: 'skills/changed', params: {} })
  const menu = await a.wait(() => menus(a)[1])
  assert.equal(menu.params.update.availableCommands.at(-1).name, '$new')
})

test('plan toggles the shared setting and streams the proposed plan once', async t => {
  const a = await open(t)
  a.results['thread/settings/update'] = ({ id }, rpc) =>
    rpc({ id, error: { message: 'unavailable' } })
  const failed = await a.request('session/prompt', prompt('/plan'))
  assert.equal(failed.error?.code, -32000)
  assert.ok(!updates(a).some(u => u.sessionUpdate === 'config_option_update'))

  a.results['thread/settings/update'] = {}
  await run(a, '/plan')
  const pending = run(a, 'Plan this')
  await a.wait(() => calls(a, 'turn/start').length)
  a.notify('item/plan/delta', { itemId: 'p', delta: 'First' })
  a.notify('item/completed', { item: { id: 'p', type: 'plan', text: 'First step' } })
  a.notify('turn/completed', { turn: ended })
  await pending
  assert.equal(messages(a).slice(1).join(''), 'First step')
  await run(a, '/plan')
  const changes = calls(a, 'thread/settings/update')
  assert.deepEqual(changes.map(p => p.collaborationMode.mode), ['plan', 'plan', 'default'])
  assert.ok(changes.every(p => p.threadId === threadId))
})

test('failed review releases the session and compact can be cancelled early', async t => {
  const a = await open(t)
  a.results['review/start'] = ({ id }, rpc) => rpc({ id, error: { message: 'failed' } })
  const failed = await a.request('session/prompt', prompt('/review'))
  assert.equal(failed.error?.code, -32000)
  const pending = a.request('session/prompt', prompt('/compact'))
  await a.wait(() => calls(a, 'thread/compact/start').length)
  await a.request('session/cancel', { sessionId })
  a.notify('turn/started', { turn: { id: 'compact' } })
  const interrupt = await a.wait(() => calls(a, 'turn/interrupt')[0])
  assert.deepEqual(interrupt, { threadId, turnId: 'compact' })
  a.notify('turn/completed', { turn: { id: 'compact', status: 'interrupted' } })
  assert.equal((await pending).result.stopReason, 'cancelled')
})
