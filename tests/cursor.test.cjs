const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')
const { fixture, prompt } = require('./harness/cursor.cjs')

test('login is lazy, scoped to a private socket and errors disclose no secrets', async t => {
  const f = await fixture(t)
  const a = f.client()
  assert.ok((await a.call('session/new')).error)
  assert.equal((await a.init()).result.protocolVersion, 1)
  assert.equal(f.calls.length, 0)
  const create = () => a.call('session/new', { cwd: f.home })
  f.login(-10)
  assert.equal((await create()).error.code, -32002)
  f.login()
  fs.chmodSync(join(f.home, 'agent-host'), 0o755)
  assert.ok((await create()).error)
  assert.equal(f.calls.length, 0)
  fs.chmodSync(join(f.home, 'agent-host'), 0o700)
  f.handlers.UpdateDaemonAuth = () => ({ code: 'unauthenticated', message: 'fake-secret' })
  assert.equal((await create()).error.code, -32002)
  f.handlers.UpdateDaemonAuth = () => ({ accepted: true })
  assert.ok((await create()).result.sessionId)
  assert.equal(f.requests('UpdateDaemonAuth').at(-1).params.selectedTeamId, 12)
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /fake-secret/)
  f.login(-1)
  assert.equal((await a.call('auth/status')).result.state, 'unauthenticated')
})

test('new sessions refresh cached rules for all workspace roots before creation', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const cwd = f.home
  const method = 'NotifyAgentHostSkillsChanged'
  const params = { cwd, additionalDirectories: ['/extra/./repo'] }
  const created = await a.call('session/new', params)
  assert.ok(created.result.sessionId)
  const calls = f.calls.filter(c => c.method === method || c.method === 'CreateSession')
  assert.deepEqual(calls.map(c => c.method), [method, 'CreateSession', method, 'CreateSession'])
  const rules = join(cwd, '.cursor', 'rules')
  assert.deepEqual(calls[0].params.paths, [rules])
  assert.deepEqual(calls[2].params, {
    clientInstanceId: calls[3].params.clientInstanceId,
    paths: [rules, '/extra/repo/.cursor/rules']
  })
  assert.equal(calls[2].url, '/agent.v1.AgentHostService/' + method)
  assert.equal(f.requests('SendAction').length, 0)
})

test('hosts without rule refresh can still create sessions and warn without details', async t => {
  const f = await fixture(t)
  f.handlers.NotifyAgentHostSkillsChanged = () => ({
    code: 'unimplemented', message: 'fake-secret'
  })
  const a = await f.open()
  assert.ok(a.sessionId)
  assert.match(a.stderr(), /workspace rules may be stale/)
  assert.doesNotMatch(a.stderr(), /fake-secret/)
})

test('v1 model config, preview, context, permissions and scoped sessions', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const { agentCapabilities, _meta } = a.init.result
  assert.ok(agentCapabilities.loadSession && agentCapabilities.sessionCapabilities.close)
  assert.ok(_meta.steering.supported && agentCapabilities.promptCapabilities.image)
  const cwd = f.home
  const options = await a.call('session/options', { cwd })
  assert.deepEqual(options.result.configOptions, a.configOptions)
  for (const params of [{ cwd: '.' }, { cwd, mcpServers: [{}] },
    { cwd, systemPrompt: { mode: 'replace' } }, { cwd, additionalDirectories: [1] }]) {
    assert.equal((await a.call('session/new', params)).error.code, -32602)
  }
  assert.equal(f.requests('CreateSession').length, 1)
  const select = (configId, value) =>
    a.call('session/set_config_option', { sessionId, configId, value })
  assert.equal((await select('context', '123')).error.code, -32602)
  assert.equal(f.requests('SetSessionModel').length, 0)
  await select('context', '1m')
  await select('reasoning_effort', 'high')
  const changed = await select('model', 'flash')
  assert.equal(changed.result.configOptions[1].currentValue, 'high')
  assert.ok(!changed.result.configOptions.some(o => o.id === 'context'))
  await a.call('session/close', { sessionId })
  await a.call('session/set_title', { sessionId, title: 'Saved' })
  const resume = await a.call('session/resume', { sessionId, cwd })
  assert.deepEqual(resume.result.configOptions, changed.result.configOptions)
  assert.equal(f.requests('NotifyAgentHostSkillsChanged').length, 1)
  const other = await a.call('session/new', { cwd: '/elsewhere', additionalDirectories: ['/repo'],
    systemPrompt: { mode: 'append', content: [{ type: 'text', text: 'custom' }] } })
  const list = await a.call('session/list', { cwd })
  assert.deepEqual(list.result.sessions.map(s => s.title), ['Saved'])
  assert.deepEqual(f.requests('CreateSession').at(-1).params.sessionOptions.workspacePaths,
    ['/elsewhere', '/repo'])
  const pending = a.call('session/prompt', prompt(sessionId, 'go'))
  await a.wait(() => f.requests('SendAction').length)
  assert.equal(f.requests('SendAction')[0].params.requestedModel.modelId, 'flash')
  const perms = () => f.requests('PushAgentHostSessionPermissions').at(-1).params.permissions
  assert.equal(perms().approvalMode, 1)
  f.settle()
  assert.equal((await pending).result.stopReason, 'end_turn')
  fs.writeFileSync(f.config, '[sandbox]\nprofile="read-only"')
  const second = a.call('session/prompt', prompt(other.result.sessionId, 'go'))
  await a.wait(() => f.requests('SendAction').length === 2)
  assert.equal(perms().userConfiguredPolicy.type, 3)
  assert.notEqual(perms().approvalMode, 1)
  assert.equal(f.requests('SendAction')[1].params.turnOptions.systemPromptSpec.append, 'custom')
  f.settle()
  await second
})

test('mixed input, remote steering and cancellation keep the original prompt open', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const b = f.client()
  await b.init()
  await b.call('session/resume', { sessionId, cwd: f.home })
  const send = (blocks) => a.call('session/prompt', { sessionId, prompt: blocks })
  const steer = (blocks) => b.call('_session/steering', { sessionId, prompt: blocks })
  const image = { type: 'image', mimeType: 'image/png', data: 'YWJj' }
  const resource = { type: 'resource', resource: { mimeType: 'image/jpeg', blob: 'ZA==' } }
  const file = join(f.home, '截图 1.gif')
  const link = { type: 'resource_link', uri: pathToFileURL(file).href }
  for (const invalid of [[], [null], [image, link], [{ ...image, data: '@' }],
    [{ ...image, mimeType: 'application/pdf' }]]) {
    assert.equal((await send(invalid)).error.code, -32602)
  }
  assert.equal((await steer([image])).result.outcome, 'promptRequired')
  assert.equal(f.requests('SendAction').length, 0)
  fs.writeFileSync(file, 'GIF89a')
  const blocks = [{ type: 'text', text: 'first' }, image,
    { type: 'resource', resource: { text: 'second' } }, resource, link]
  const done = send(blocks)
  await b.wait(() => b.updates().filter(u => u.content?.type === 'image').length === 3)
  assert.equal(b.frames.filter(u => u.method === 'session/push').length, 1)
  assert.equal((await steer(blocks)).result.outcome, 'injected')
  const [first, next] = f.requests('SendAction').map(r => r.params.action)
  const injected = next.injectContextAction
  assert.equal(injected.expectedRunId, 'turn')
  for (const msg of [first.userMessageAction.userMessage, injected.userContext.userMessage]) {
    assert.equal(msg.text, 'firstsecond')
    assert.deepEqual(msg.selectedContext.selectedImages.map(i => [i.mimeType, i.data]), [
      ['image/png', 'YWJj'], ['image/jpeg', 'ZA=='], ['image/gif', 'R0lGODlh']
    ])
  }
  assert.ok((await send([image])).error)
  await a.wait(() => a.updates().some(u => u.content?.type === 'image'))
  assert.equal(a.updates().filter(u => u.content?.text === 'firstsecond').length, 1)
  await b.call('session/cancel', { sessionId })
  await b.call('session/cancel', { sessionId })
  const retry = steer([image])
  assert.equal(f.requests('InterruptTurn').length, 1)
  f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
  assert.equal((await done).result.stopReason, 'cancelled')
  assert.equal((await retry).result.outcome, 'promptRequired')
  assert.equal(f.requests('SendAction').length, 2)
  await b.wait(() => b.updates().some(u => u.sessionUpdate === 'session_push_end'))
})

test('context tracks Max variants and external changes update the picker', async t => {
  const f = await fixture(t)
  const original = f.handlers.ListModels()
  const neon = original.models[0]
  const variants = ['300k', '1m'].map(value => ({
    isMaxMode: value === '1m',
    parameters: [{ id: 'context', value }, { id: 'reasoning_effort', value: 'low' }]
  }))
  f.handlers.ListModels = () => ({ ...original, models: [{ ...neon, variants }, {
    modelId: 'sonic', parameters: [{ id: 'fast', options: [{ value: 'true' }] }]
  }] })
  const a = await f.open()
  const { sessionId } = a
  const change = value =>
    a.call('session/set_config_option', { sessionId, configId: 'context', value })
  await change('1m')
  assert.equal(f.requests('SetSessionModel').at(-1).params.requestedModel.maxMode, true)
  await change('300k')
  assert.equal(f.requests('SetSessionModel').at(-1).params.requestedModel.maxMode, false)
  const session = { sessionId, requestedModel: { modelId: 'sonic' }, title: 'Other device' }
  f.event({ updated: { session } }, undefined, 'WatchSessions')
  await a.wait(() => a.updates().some(u => u.title === session.title))
  const options = a.updates().filter(u => u.configOptions).at(-1).configOptions
  assert.equal(options[0].currentValue, 'sonic')
  assert.equal(options[1].category, 'speed')
  assert.ok(!options.some(o => o.id === 'context'))
})

test('restore uses temporary extra directories for skills and respects read-only', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const { sessionId } = a
  const cwd = f.home
  const extra = join(cwd, 'another project')
  const params = { sessionId, cwd, additionalDirectories: [extra] }
  const fullPath = join(extra, '.cursor/skills/check/SKILL.md')
  f.handlers.ListSkills = req => req.sessionId
    ? { skills: [{ name: 'fix', skill: { description: 'Local' } }] }
    : { skills: ['fix', 'check'].map(name => ({ name, skill: { fullPath, description: name } })) }
  const resume = (options = params) => a.call('session/resume', options)
  const invalid = await resume({ ...params, additionalDirectories: ['relative'] })
  assert.equal(invalid.error.code, -32602)
  const result = await resume()
  assert.ok(result.result)
  const skills = result.result.availableCommands.filter(c => c.name.startsWith('$'))
  assert.deepEqual(skills.map(c => c.description), ['Local', 'check'])
  assert.deepEqual(f.requests('ListSkills').at(-1).params.workspacePaths, [extra])
  const send = async (text, profile) => {
    fs.writeFileSync(f.config, '[sandbox]\nprofile="' + profile + '"')
    assert.ok((await a.call('session/prompt', prompt(sessionId, text))).result)
    f.settle()
    const count = f.requests('SendAction').length
    await a.wait(() => a.updates().filter(u => u.stopReason).length === count)
    return f.requests('PushAgentHostSessionPermissions').at(-1).params.permissions
      .userConfiguredPolicy
  }
  assert.deepEqual(await send('/$check this', 'workspace'),
    { type: 2, additionalReadwritePaths: [extra] })
  const message = () => f.requests('SendAction').at(-1).params.action.userMessageAction.userMessage
  assert.ok(message().selectedContext.extraContext.some(text => text.includes(fullPath)))
  assert.deepEqual(await send('/$fix it', 'read-only'), { type: 3, additionalReadPaths: [extra] })
  assert.equal(message().text, '/fix it')
  f.sessions.get(sessionId).runningTurnId = undefined
  await resume({ sessionId, cwd })
  assert.deepEqual(await send('go', 'workspace'), { type: 2 })
  assert.deepEqual(f.sessions.get(sessionId).workspace.workspacePaths, [cwd])
})

test('auth methods respect protocol version, paths normalize and list previews stay bounded',
  async t => {
    const f = await fixture(t)
    const v1 = f.client()
    await v1.init(1)
    assert.equal((await v1.call('auth/login', { methodId: 'cursor_login' })).error?.code, -32601)
    assert.equal((await v1.call('authentication/status')).result?.type, 'cursor')
    assert.deepEqual((await v1.call('authenticate', { methodId: 'cursor_login' })).result, {})
    const v2 = f.client()
    await v2.init(2)
    assert.equal((await v2.call('authenticate', { methodId: 'cursor_login' })).error?.code, -32601)
    assert.equal((await v2.call('authentication/status')).error?.code, -32601)
    assert.deepEqual((await v2.call('auth/login', { methodId: 'cursor_login' })).result, {})
    const created = await v2.call('session/new', {
      cwd: f.home + '/', additionalDirectories: [join(f.home, 'sub') + '/']
    })
    assert.ok(created.result.sessionId)
    assert.deepEqual(f.requests('CreateSession').at(-1).params.sessionOptions.workspacePaths,
      [f.home, join(f.home, 'sub')])
    const rows = Array.from({ length: 12 }, (_, i) => ({
      sessionId: 'u' + i, workspace: { workspacePaths: [f.home] }
    }))
    f.handlers.ListSessions = () => ({ sessions: rows })
    let active = 0
    let peak = 0
    f.handlers.ListSessionTurns = async () => {
      active++
      peak = Math.max(peak, active)
      await new Promise(resolve => setTimeout(resolve, 15))
      active--
      return { page: {} }
    }
    const list = await v2.call('session/list', { cwd: f.home + '/' })
    assert.equal(list.result.sessions.length, 12)
    assert.ok(peak > 1 && peak <= 8)
  })

test('auth ignores expired accounts alongside one valid login and defaults to workspace sandbox',
  async t => {
    const f = await fixture(t)
    const now = Date.now()
    const entry = (id, delta) => ({
      user_id: id, key: 'key-' + id, create_time: new Date(now),
      expires_at: new Date(now + delta)
    })
    fs.writeFileSync(f.auth, JSON.stringify({
      'cursor:expired': entry('old', -10000),
      'cursor:active': entry('new', 60000)
    }))
    fs.writeFileSync(f.config, '[ui]\npermission_mode = "auto"')
    const a = await f.open(2)
    const { sessionId } = a
    assert.equal(f.requests('UpdateDaemonAuth').at(-1).params.clientInstanceId, 'cursor-acp:new:')
    assert.ok((await a.call('session/prompt', prompt(sessionId, 'go'))).result)
    const perms = f.requests('PushAgentHostSessionPermissions').at(-1).params.permissions
    assert.equal(perms.userConfiguredPolicy.type, 2)
    assert.equal(perms.readBoundary, 2)
    f.settle()
    fs.writeFileSync(f.auth, JSON.stringify({
      'cursor:one': entry('one', 60000),
      'cursor:two': entry('two', 60000)
    }))
    assert.equal((await a.call('auth/status')).result.state, 'unauthenticated')
  })
