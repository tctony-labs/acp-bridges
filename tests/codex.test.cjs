const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId, turn, ended, user, agent } = require('./harness/codex.cjs')

const sessionId = threadId
const updates = a => a.frames.filter(f => f.params?.update).map(f => f.params.update)
const next = (a, method) => a.frames.filter(f => f.method === method)
const text = (a, type) => updates(a).filter(u => u.sessionUpdate === type)
  .map(u => u.content.text)
const queries = a => text(a, 'user_message_chunk')
const prompt = { sessionId, prompt: [{ type: 'text', text: 'Question' }] }

async function open(t, version = 1, options) {
  const a = await fixture(t, options)
  const init = await a.request('initialize', initialize(version))
  assert.equal(init.result?.protocolVersion, version, JSON.stringify(init))
  await a.wait(() => a.frames.find(f => f.method === 'auth/status_update'))
  const reply = await a.request('session/new', { cwd: a.home, mcpServers: [] })
  assert.equal(reply.result?.sessionId, sessionId, JSON.stringify(reply))
  return a
}

for (const version of [1, 2]) {
  test('Codex v' + version + ' compares setup and external turn against 2.13.0', async t => {
    const a = await fixture(t)
    const { frames } = require('./fixtures/codex-v' + version + '.json')
    const result = id => frames.find(f => f.id === id).result
    const init = await a.request('initialize', initialize(version))
    assert.equal(init.result.protocolVersion, version)
    assert.deepEqual(init.result.authMethods, result(101).authMethods)
    assert.deepEqual(init.result._meta, { ...result(101)._meta,
      backgroundTasks: { supported: true } })
    await a.wait(() => a.frames.some(f => f.method === 'auth/status_update'))
    assert.deepEqual(a.frames.slice(1), frames.slice(1, 3))
    assert.deepEqual(await a.request('no/such'), frames.find(f => f.id === 102))
    assert.deepEqual((await a.request('auth/status')).result, result(103))
    const setup = await a.request('session/new', { cwd: a.home, mcpServers: [] })
    // Keep the recorded 2.13.0 transcript intact. Our menu adds /usage and MCP login.
    const withCommandExtensions = original => {
      const expected = structuredClone(original)
      const commands = expected.availableCommands
      if (commands) {
        const mcp = commands.find(c => c.name === 'mcp')
        mcp.description = 'List, sign in to or reconnect MCP servers.'
        mcp.input.hint = '[login <name> | reconnect]'
        const index = commands.findIndex(c => c.name === 'status')
        commands.splice(index + 1, 0, { ...commands[index], name: 'usage' })
      }
      return expected
    }
    assert.deepEqual(setup.result, withCommandExtensions(result(104)))
    if (version === 1) {
      const commands = await a.wait(() => updates(a).find(u => u.availableCommands))
      const expected = frames.find(f => f.params?.update?.availableCommands)
      assert.deepEqual(commands, withCommandExtensions(expected.params.update))
    }
    const list = await a.request('session/list', { cwd: a.home })
    const normalized = JSON.parse(JSON.stringify(list.result).replaceAll(a.home, '/work'))
    assert.deepEqual(normalized, result(105))
    assert.equal(frames.some(f => f.params?.update?.sessionUpdate === 'user_message_chunk'), false)

    const start = a.frames.length
    a.notify('turn/started', { turn })
    a.notify('item/started', { item: user })
    // Do not send completion or any assistant event until the user message has arrived.
    await a.wait(() => queries(a).length)
    assert.deepEqual(queries(a), ['Question'])
    if (version === 1) assert.equal(a.frames[start].method, 'session/push')
    else assert.equal(next(a, 'session/push').length, 0)
    a.notify('item/completed', { item: user })
    a.notify('item/agentMessage/delta', { itemId: agent.id, delta: 'Re' })
    a.notify('item/completed', { item: agent })
    a.notify('turn/completed', { turn: ended })
    await a.wait(() => updates(a).some(u => version === 1
      ? u.sessionUpdate === 'session_push_end' : u.state === 'idle'))
    assert.deepEqual(queries(a), ['Question'])
    assert.equal(text(a, 'agent_message_chunk').join(''), 'Reply')
    if (version === 1) {
      assert.deepEqual(updates(a).map(u => u.sessionUpdate), [
        'available_commands_update',
        'user_message_chunk', 'agent_message_chunk', 'agent_message_chunk', 'session_push_end'
      ])
      a.send({ id: a.frames[start].id, result: {} })
    } else {
      assert.deepEqual(updates(a).filter(u => u.state).map(u => u.state), ['running', 'idle'])
    }
  })
}

test('Codex lists explicit names or the first nonempty line of the preview', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  const page = a.results['thread/list']
  const [thread] = page.data
  page.data = [
    { ...thread, name: null, preview: '\n  为什么没有分页？  \r\nMore details' },
    { ...thread, id: 'named', name: 'Custom', preview: 'Question' },
    { ...thread, id: 'blank', name: '   ', preview: '  \n' }
  ]
  const list = await a.request('session/list', { cwd: a.home })
  assert.deepEqual(list.result.sessions.map(s => s.title), ['为什么没有分页？', 'Custom', null])
})

for (const [version, method] of [[1, 'load'], [1, 'resume'], [2, 'resume']]) {
  test('Codex v' + version + ' restores the preview title on session/' + method, async t => {
    const a = await fixture(t)
    await a.request('initialize', initialize(version))
    const thread = a.results['thread/resume'].thread
    thread.name = null
    thread.preview = 'Question\nDetails'
    const reply = await a.request('session/' + method, { cwd: a.home, sessionId })
    assert.ok(reply.result, JSON.stringify(reply.error))
    const titles = updates(a).filter(u => u.sessionUpdate === 'session_info_update' && 'title' in u)
    assert.deepEqual(titles.map(u => u.title), ['Question'])
  })
}

test('Agent Shell loads history with an appended system prompt', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  const systemPrompt = { mode: 'append', content: [{ type: 'text', text: 'Editor context' }] }
  const resume = a.results['thread/resume']
  a.results['thread/resume'] = ({ id, params }, rpc) => {
    if (typeof params.developerInstructions !== 'string') {
      return rpc({ id, error: { code: -32600, message: 'invalid type: map, expected a string' } })
    }
    rpc({ id, result: resume })
  }
  const load = await a.request('session/load', { sessionId, cwd: a.home, mcpServers: [],
    systemPrompt })
  assert.ok(load.result, JSON.stringify(load.error))
  const request = a.backend.find(f => f.method === 'thread/resume')
  assert.equal(request.params.developerInstructions, 'Editor context')
  assert.deepEqual(queries(a), ['Question'])
  assert.deepEqual(text(a, 'agent_message_chunk'), ['Reply'])
  assert.ok(!a.backend.some(f => ['thread/start', 'turn/interrupt'].includes(f.method)))
})

test('Codex preserves configured instructions before appended ACP text blocks', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(2))
  a.results['config/read'].config.developer_instructions = 'Project'
  a.results['thread/fork'] = a.results['thread/start']
  const content = ['Editor', 'Context'].map(text => ({ type: 'text', text }))
  const systemPrompt = { mode: 'append', content }
  for (const method of ['new', 'resume', 'fork']) {
    const result = await a.request('session/' + method, { sessionId, cwd: a.home, systemPrompt })
    assert.ok(result.result)
    const rpc = method === 'new' ? 'thread/start' : 'thread/' + method
    const request = a.backend.find(f => f.method === rpc)
    assert.equal(request.params.developerInstructions, 'Project\n\nEditor\n\nContext')
  }
})

test('Codex rejects invalid system prompts before opening a thread', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  for (const systemPrompt of [
    'raw', { mode: 'replace', content: [{ type: 'text', text: 'a' }] },
    { mode: 'append', content: [] }, { mode: 'append', content: [null] },
    { mode: 'append', content: [{ type: 'image' }] },
    { mode: 'append', content: [{ type: 'text', text: 1 }] }
  ]) {
    const reply = await a.request('session/load', { sessionId, cwd: a.home, systemPrompt })
    assert.equal(reply.error?.code, -32602)
  }
  assert.ok(!a.backend.some(f => f.method === 'thread/resume'))
})

test('external completed-only user message survives Busy and remains distinct by ID', async t => {
  const a = await open(t)
  a.notify('turn/started', { turn })
  const push = await a.wait(() => next(a, 'session/push')[0])
  a.send({ id: push.id, error: { code: -32000, message: 'Busy' } })
  a.notify('item/completed', { item: user })
  a.notify('item/completed', { item: { ...user, id: 'input2' } })
  a.notify('turn/completed', { turn: ended })
  const retry = await a.wait(() => next(a, 'session/push')[1])
  assert.notEqual(push.id, retry.id)
  await a.wait(() => a.frames.at(-1)?.params?.update?.sessionUpdate === 'session_push_end')
  const retried = a.frames.slice(a.frames.indexOf(retry) + 1)
  assert.deepEqual(retried.map(f => f.params.update.content?.text),
    ['Question', 'Question', undefined])
})

test('suppress only our submitted item and interrupt only on explicit cancellation', async t => {
  const a = await open(t)
  const response = a.request('session/prompt', prompt)
  const start = await a.wait(() => a.backend.find(f => f.method === 'turn/start'))
  const item = { ...user, clientId: start.params.clientUserMessageId }
  a.notify('turn/started', { turn })
  a.notify('item/started', { item })
  a.notify('item/completed', { item })
  a.send({ method: 'session/cancel', params: { sessionId } })
  a.send({ method: 'session/cancel', params: { sessionId } })
  await a.wait(() => a.backend.some(f => f.method === 'turn/interrupt'))
  a.notify('turn/completed', { turn: { ...ended, status: 'interrupted' } })
  assert.equal((await response).result.stopReason, 'cancelled')
  assert.deepEqual(queries(a), [])
  assert.equal(a.backend.filter(f => f.method === 'turn/interrupt').length, 1)
})

test('EOF detaches a running session without interrupting it', async t => {
  const a = await open(t)
  a.send({ id: 20, method: 'session/prompt', params: prompt })
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.child.stdin.end()
  assert.equal((await a.done)[0], 0)
  assert.ok(!a.backend.some(f => f.method === 'turn/interrupt'))
})

function question(id) {
  return { id, type: 'agentMessage', delivery: 'async', text: 'Pick', questions: [{ title: 'Q' }] }
}
function answer(id, value = 'A', title = 'Q') {
  const questionItemId = JSON.stringify(['request_user_input_async', id, 0])
  const body = JSON.stringify([{ questionItemId, answer: value, question: title }])
  const text = '<send_user_message_question_reply>\n' + body
    + '\n</send_user_message_question_reply>'
  return { type: 'userMessage', id: 'answer-' + id, content: [{ type: 'text', text }] }
}

test('Agent Shell can steer past an async question without ending the turn', async t => {
  const a = await open(t)
  const response = a.request('session/prompt', prompt)
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  a.notify('item/completed', { item: question('ask') })
  const form = await a.wait(() => next(a, 'elicitation/create')[0])

  const reply = await a.request('_session/steering', {
    sessionId, prompt: [{ type: 'text', text: 'Proceed' }],
    _meta: { steering: { idleBehavior: 'promptRequired' } }
  })
  assert.deepEqual(reply.result, { outcome: 'injected' })
  const steer = a.backend.find(f => f.method === 'turn/steer')
  assert.equal(steer.params.expectedTurnId, turn.id)
  assert.equal(steer.params.input[0].text, 'Proceed')
  const item = { ...user, clientId: steer.params.clientUserMessageId, content: steer.params.input }
  a.notify('item/completed', { item })
  a.notify('item/completed', { item: agent })
  await a.wait(() => text(a, 'agent_message_chunk').includes('Reply'))
  assert.deepEqual(queries(a), [])
  assert.equal(next(a, 'session/push').length, 0)
  assert.equal(next(a, '$/cancel_request').length, 0)

  a.notify('turn/completed', { turn: ended })
  assert.equal((await response).result.stopReason, 'end_turn')
  assert.deepEqual(next(a, '$/cancel_request').map(f => f.params.requestId), [form.id])
  assert.deepEqual(a.backend.filter(f => f.method?.startsWith('turn/')).map(f => f.method),
    ['turn/start', 'turn/steer'])
})

test('Agent Shell shows terminal answers immediately without echoing its own form', async t => {
  const a = await open(t)
  const response = a.request('session/prompt', prompt)
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  const values = ['Tea', 'C. Cinema', 'Anywhere']
  for (const [index, value] of values.entries()) {
    const id = 'ask-' + index
    const title = 'Question ' + index
    const item = { ...question(id), questions: [{ title }] }
    a.notify('item/completed', { item })
    const form = await a.wait(() => next(a, 'elicitation/create')[index])
    const reply = answer(id, value, title)
    if (!index) {
      a.send({ id: form.id, result: { action: 'accept', content: { question_0: value } } })
      const steer = await a.wait(() => a.backend.find(f => f.method === 'turn/steer'))
      reply.clientId = steer.params.clientUserMessageId
      reply.content = steer.params.input
    }
    a.notify('item/started', { item: reply })
    a.notify('item/completed', { item: reply })
    if (index) {
      const cancel = await a.wait(() => next(a, '$/cancel_request')[index - 1])
      assert.equal(cancel.params.requestId, form.id)
      await a.wait(() => queries(a).includes('> ' + title + '\n\n' + value))
    }
  }
  assert.deepEqual(queries(a), ['> Question 1\n\nC. Cinema', '> Question 2\n\nAnywhere'])
  assert.equal(next(a, 'session/push').length, 1)
  assert.ok(a.frames.indexOf(await response) < a.frames.indexOf(next(a, 'session/push')[0]))
  assert.doesNotMatch(JSON.stringify(a.frames), /send_user_message_question_reply|questionItemId/)
  a.notify('turn/completed', { turn: ended })
  await a.wait(() => updates(a).some(u => u.sessionUpdate === 'session_push_end'))
})

test('three async forms withdraw individually and stale answers never steer', async t => {
  const a = await open(t)
  const complete = item => a.notify('item/completed', { item })
  a.notify('turn/started', { turn })
  for (const id of ['a', 'b', 'c']) complete(question(id))
  await a.wait(() => next(a, 'elicitation/create').length === 3)
  const forms = next(a, 'elicitation/create')
  a.notify('item/completed', { threadId: 'other', item: answer('a') })
  const order = ['b', 'a', 'c']
  for (const [i, id] of order.entries()) {
    complete(answer(id, id))
    const cancel = await a.wait(() => next(a, '$/cancel_request')[i])
    assert.equal(cancel.params.requestId, forms['abc'.indexOf(id)].id)
    a.send({ id: cancel.params.requestId, result: { action: 'accept', content: {} } })
  }
  complete({ ...user, content: [{ type: 'text', text: '<send_user_message_question_reply>' }] })
  await a.wait(() => queries(a).includes('<send_user_message_question_reply>'))
  assert.deepEqual(queries(a), ['> Q\n\nb', '> Q\n\na', '> Q\n\nc',
    '<send_user_message_question_reply>'])
  assert.ok(!a.backend.some(f => f.method === 'turn/steer'))
})

test('restore reopens only unanswered forms in the running turn', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  a.results['thread/resume'].thread.turns = [
    { ...ended, id: 'old', items: [user, question('old')] },
    { ...ended, id: 'stop', status: 'interrupted', items: [question('stop')] },
    { ...ended, id: 'fail', status: 'failed', items: [question('fail')] },
    { ...turn, items: [question('a'), question('b'), answer('a')] }
  ]
  for (const method of ['session/load', 'session/resume']) {
    a.frames.length = 0
    await a.request(method, { sessionId, cwd: a.home, mcpServers: [] })
    await a.wait(() => next(a, 'elicitation/create').length)
    assert.equal(next(a, 'elicitation/create').length, 1)
    assert.deepEqual(queries(a), method === 'session/load' ? ['Question', '> Q\n\nA'] : [])
    a.notify('item/completed', { item: answer('b') })
    await a.wait(() => next(a, '$/cancel_request').length)
  }
})

test('turn completion withdraws outstanding async forms and ignores late replies', async t => {
  const a = await open(t)
  a.notify('turn/started', { turn })
  a.notify('item/completed', { item: question('a') })
  const form = await a.wait(() => next(a, 'elicitation/create')[0])
  a.notify('turn/completed', { turn: ended })
  await a.wait(() => updates(a).some(u => u.sessionUpdate === 'session_push_end'))
  assert.deepEqual(next(a, '$/cancel_request').map(f => f.params.requestId), [form.id])
  a.send({ id: form.id, result: { action: 'accept', content: { question_0: 'late' } } })
  await a.request('session/list')
  assert.ok(!a.backend.some(f => ['turn/start', 'turn/steer'].includes(f.method)))
})

test('Emacs login defaults reuse the account and only override the thread environment', async t => {
  const config = { shell_environment_policy: { set: { INSIDE_EMACS: 'agent-shell' } } }
  const a = await open(t, 1, { env: {
    DEFAULT_AUTH_REQUEST: JSON.stringify({ methodId: 'chat-gpt' }),
    CODEX_CONFIG: JSON.stringify(config)
  } })
  await a.request('session/resume', { cwd: a.home, sessionId, mcpServers: [] })
  for (const method of ['thread/start', 'thread/resume']) {
    assert.deepEqual(a.backend.find(f => f.method === method).params.config, config)
  }
  assert.ok(!a.backend.some(f => f.method.startsWith('account/login')))
})

test('invalid overrides fail before connecting and redact values', async t => {
  for (const options of [
    { args: ['-c', 'model_provider=private-value'] },
    { env: { MODEL_PROVIDER: 'private-value' } },
    { env: { CODEX_CONFIG: '{"model_providers":{"private-value":{}}}' } },
    { env: { DEFAULT_AUTH_REQUEST: 'private-value' } }
  ]) {
    const a = await fixture(t, options)
    assert.equal((await a.done)[0], 1)
    assert.deepEqual(a.backend, [])
    assert.doesNotMatch(a.stderr(), /private-value/)
  }
})

test('blocking questions and permission IDs stay separate across remote resolution', async t => {
  const a = await open(t)
  const params = { threadId, turnId: turn.id, itemId: 'tool1', command: 'pwd' }
  a.rpc({ id: 0, method: 'item/commandExecution/requestApproval', params })
  const approval = await a.wait(() => next(a, 'session/request_permission')[0])
  const ask = { itemId: 'tool2', threadId, turnId: turn.id, isBlocking: true,
    autoResolutionMs: 10000, questions: [{ id: 'q', question: 'Pick' }] }
  a.rpc({ id: '0', method: 'item/tool/requestUserInput', params: ask })
  const form = await a.wait(() => next(a, 'elicitation/create')[0])
  a.notify('serverRequest/resolved', { threadId: 'other', requestId: '0' })
  a.notify('serverRequest/resolved', { requestId: 0 })
  const cancel = await a.wait(() => next(a, '$/cancel_request')[0])
  assert.equal(cancel.params.requestId, approval.id)
  a.send({ id: approval.id, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } })
  a.send({ id: form.id, result: { action: 'accept', content: { q: 'yes' } } })
  const reply = await a.wait(() => a.backend.find(f => f.id === '0' && !f.method))
  assert.deepEqual(reply.result, { answers: { q: { answers: ['yes'] } } })
  assert.ok(!a.backend.some(f => f.id === 0 && !f.method))
})

test('session/resume queues an approval received before the setup reply', async t => {
  const a = await fixture(t)
  await a.request('initialize', initialize(1))
  const result = a.results['thread/resume']
  const approval = {
    method: 'item/fileChange/requestApproval', id: 72, params: { threadId, itemId: 'edit' }
  }
  a.results['thread/resume'] = ({ id }, rpc) => {
    rpc(approval)
    rpc({ id, result })
  }
  const ready = await a.request('session/resume', { cwd: a.home, sessionId, mcpServers: [] })
  const request = await a.wait(() => next(a, 'session/request_permission')[0])
  assert.ok(a.frames.indexOf(ready) < a.frames.indexOf(request))
  a.rpc(approval)
  a.send({ id: request.id, result: { outcome: { outcome: 'selected', optionId: 'allow_once' } } })
  await a.wait(() => a.backend.some(f => f.id === 72 && f.result?.decision === 'accept'))
  assert.equal(next(a, 'session/request_permission').length, 1)
})

test('remote input during a local prompt opens a push only after its prompt response', async t => {
  const a = await open(t)
  const response = a.request('session/prompt', prompt)
  const start = await a.wait(() => a.backend.find(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  a.notify('item/started', { item: { ...user, clientId: start.params.clientUserMessageId } })
  a.notify('item/started', { item: { ...user, id: 'other', clientId: 'other' } })
  a.notify('item/completed', { item: agent })
  a.notify('turn/completed', { turn: ended })
  const local = await response
  assert.equal(local.result.stopReason, 'end_turn')
  await a.wait(() => text(a, 'agent_message_chunk').length)
  const frames = a.frames.slice(a.frames.indexOf(local) + 1)
  assert.deepEqual(frames.map(f => f.params.update?.sessionUpdate ?? f.method),
    ['session/push', 'user_message_chunk', 'agent_message_chunk', 'session_push_end'])
  assert.deepEqual(queries(a), ['Question'])
})

test('v2 acknowledges insertion once, including simultaneous retries and history', async t => {
  const a = await open(t, 2)
  const params = { ...prompt, idempotencyKey: 'example' }
  const first = a.request('session/prompt', params)
  const retry = a.request('session/prompt', params)
  const frame = await a.wait(() => a.backend.find(f => f.method === 'turn/start'))
  const messageId = frame.params.clientUserMessageId
  assert.ok(messageId.startsWith('acp-prompt-v1:'))
  a.notify('turn/started', { turn })
  const item = { ...user, clientId: messageId }
  a.notify('item/started', { item })
  a.notify('item/completed', { item })
  for (const response of await Promise.all([first, retry])) {
    assert.deepEqual(response.result, { messageId })
  }
  assert.deepEqual(queries(a), ['Question'])
  a.notify('turn/completed', { turn: ended })
  a.results['thread/resume'].thread.turns = [{ ...ended, items: [item] }]
  await a.request('session/resume', { sessionId, cwd: a.home, mcpServers: [] })
  assert.deepEqual((await a.request('session/prompt', params)).result, { messageId })
  assert.equal(a.backend.filter(f => f.method === 'turn/start').length, 1)
})

for (const external of [false, true]) {
  const source = external ? 'pushed' : 'local'
  test('late command completion after interrupt keeps ' + source + ' turn idle', async t => {
    const a = await open(t)
    let pending
    if (!external) {
      pending = a.request('session/prompt', prompt)
      await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
    }
    a.notify('turn/started', { turn })
    const item = { type: 'commandExecution', id: 'slow', command: 'sleep 3' }
    a.notify('item/started', { item })
    await a.wait(() => updates(a).some(u => u.toolCallId === item.id))
    a.send({ method: 'session/cancel', params: { sessionId } })
    await a.wait(() => a.backend.some(f => f.method === 'turn/interrupt'))
    a.notify('turn/completed', { turn: { ...ended, status: 'interrupted' } })
    if (external) {
      await a.wait(() => updates(a).some(u => u.sessionUpdate === 'session_push_end'))
      a.send({ id: next(a, 'session/push')[0].id, result: {} })
    } else {
      assert.equal((await pending).result.stopReason, 'cancelled')
    }
    a.notify('item/completed', { item: { ...item, status: 'completed', exitCode: 0 } })
    await a.wait(() => updates(a).some(u => u.toolCallId === item.id && u.status === 'completed'))
    assert.equal(next(a, 'session/push').length, external ? 1 : 0)
    const again = a.request('session/prompt', prompt)
    const expectedStarts = external ? 1 : 2
    await a.wait(() => a.backend.filter(f => f.method === 'turn/start').length === expectedStarts)
    a.notify('turn/completed', { turn: ended })
    assert.equal((await again).result.stopReason, 'end_turn')
  })
}

const followUp = {
  sessionId, prompt: [{ type: 'text', text: 'Next question' }],
  _meta: { steering: { idleBehavior: 'promptRequired' } }
}

for (const external of [false, true]) {
  const source = external ? 'pushed' : 'local'
  test('Agent Shell can resend after a ' + source + ' turn finishes cancelling', async t => {
    const a = await open(t)
    if (!external) {
      a.send({ id: 900, method: 'session/prompt', params: prompt })
      await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
    }
    a.notify('turn/started', { turn })
    if (external) await a.wait(() => next(a, 'session/push')[0])
    a.send({ method: 'session/cancel', params: { sessionId } })
    a.send({ id: 901, method: '_session/steering', params: followUp })
    await a.request('auth/status')
    assert.ok(a.backend.some(f => f.method === 'turn/interrupt'))
    assert.ok(!a.backend.some(f => f.method === 'turn/steer'))
    assert.ok(!a.frames.some(f => f.id === 901))

    a.notify('turn/completed', { turn: { ...ended, status: 'interrupted' } })
    const reply = await a.wait(() => a.frames.find(f => f.id === 901))
    assert.equal(reply.result.outcome, 'promptRequired')
    const finished = a.frames.find(f => external
      ? f.params?.update?.sessionUpdate === 'session_push_end'
      : f.id === 900 && f.result?.stopReason === 'cancelled')
    assert.ok(finished && a.frames.indexOf(finished) < a.frames.indexOf(reply))
    if (external) a.send({ id: next(a, 'session/push')[0].id, result: {} })

    const again = a.request('session/prompt', followUp)
    const start = await a.wait(() => a.backend.find(f =>
      f.method === 'turn/start' && f.params.input[0].text === 'Next question'))
    assert.equal(start.params.input.length, 1)
    assert.equal(a.backend.filter(f => f.method === 'turn/start').length, external ? 1 : 2)
    a.notify('turn/completed', { turn: ended })
    assert.equal((await again).result.stopReason, 'end_turn')
  })
}

test('early cancellation holds the follow-up until startup settles', async t => {
  const a = await open(t)
  a.results['turn/start'] = () => {}
  const original = a.request('session/prompt', prompt)
  const start = await a.wait(() => a.backend.find(f => f.method === 'turn/start'))
  a.send({ method: 'session/cancel', params: { sessionId } })
  const pending = a.request('_session/steering', followUp)
  const duplicate = await a.request('_session/steering', followUp)
  assert.equal(duplicate.error?.message, 'Busy')
  a.rpc({ id: start.id, error: { message: 'failed to start' } })
  assert.ok((await original).error)
  assert.equal((await pending).result.outcome, 'promptRequired')
  assert.ok(!a.backend.some(f => f.method === 'turn/steer'))
})

test('failed cancellation releases the follow-up without claiming delivery', async t => {
  const a = await open(t)
  a.results['turn/interrupt'] = () => {}
  const original = a.request('session/prompt', prompt)
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  a.send({ method: 'session/cancel', params: { sessionId } })
  const interrupt = await a.wait(() => a.backend.find(f => f.method === 'turn/interrupt'))
  const pending = a.request('_session/steering', followUp)
  await a.request('auth/status')
  a.rpc({ id: interrupt.id, error: { message: 'failed to interrupt' } })
  assert.match((await pending).error.message, /not sent/)
  assert.ok(!a.backend.some(f => f.method === 'turn/steer'))
  const retry = await a.request('_session/steering', followUp)
  assert.equal(retry.result.outcome, 'injected')
  a.notify('turn/completed', { turn: ended })
  assert.equal((await original).result.stopReason, 'end_turn')
})

test('v2 blocks steering during cancellation and releases it on disconnect', async t => {
  const a = await open(t, 2)
  a.notify('turn/started', { turn })
  await a.wait(() => updates(a).some(u => u.state === 'running'))
  a.send({ method: 'session/cancel', params: { sessionId } })
  const pending = a.request('_session/steering', followUp)
  const blocked = await a.request('session/prompt', prompt)
  assert.equal(blocked.error?.message, 'Busy')
  assert.ok(!a.backend.some(f => f.method === 'turn/steer'))
  a.disconnect()
  assert.match((await pending).error.message, /disconnected/)
})

test('Agent Shell owns idle steering fallback after cancellation', async t => {
  const a = await open(t)
  a.send({ method: '_session/steering', id: 901, params: followUp })
  const frame = await a.wait(() => a.backend.find(f => f.method === 'turn/start')
    || a.frames.find(f => f.id === 901))
  assert.deepEqual(frame.result, { outcome: 'promptRequired', reason: 'noRunningTurn' })
  assert.ok(!a.backend.some(f => f.method === 'turn/start'))
})

test('declining a question reports it by ID and keeps the turn running', async t => {
  const a = await open(t)
  const pending = a.request('session/prompt', prompt)
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  a.notify('item/completed', { item: question('q') })
  a.notify('item/completed', { item: question('other') })
  await a.wait(() => next(a, 'elicitation/create').length === 2)
  const [first, other] = next(a, 'elicitation/create')
  a.send({ id: first.id, result: { action: 'decline' } })
  const steer = await a.wait(() => a.backend.find(f => f.method === 'turn/steer'))
  assert.equal(steer.params.expectedTurnId, turn.id)
  const declined = answer('q', 'The user declined to answer this question.')
  const [start, body, end] = steer.params.input[0].text.split('\n')
  assert.equal(start, '<send_user_message_question_reply>')
  assert.equal(end, '</send_user_message_question_reply>')
  assert.deepEqual(JSON.parse(body), JSON.parse(declined.content[0].text.split('\n')[1]))
  assert.equal(next(a, '$/cancel_request').length, 0)
  a.send({ id: other.id, result: { action: 'cancel' } })
  a.notify('item/completed', { item: agent })
  a.notify('turn/completed', { turn: ended })
  assert.equal((await pending).result.stopReason, 'end_turn')
  assert.deepEqual(text(a, 'agent_message_chunk'), ['Pick', 'Pick', 'Reply'])
  assert.equal(a.backend.filter(f => f.method === 'turn/steer').length, 1)
  assert.ok(!a.backend.some(f => f.method === 'turn/interrupt'))
})

test('async choices link a free-text answer without adding another choice', async t => {
  const a = await open(t)
  const pending = a.request('session/prompt', prompt)
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  const item = { ...question('q'), questions: [{ title: 'Q', options: ['A', 'B'] }] }
  a.notify('item/completed', { item })
  const form = await a.wait(() => next(a, 'elicitation/create')[0])
  const fields = form.params.requestedSchema.properties
  assert.deepEqual(fields.question_0.oneOf.map(o => o.const), ['A', 'B'])
  assert.deepEqual(fields.question_0_note._meta._askUserQuestionCustomAnswer,
    { questionId: 'question_0' })
  a.send({ id: form.id, result: { action: 'accept', content: { question_0_note: 'C' } } })
  const steer = await a.wait(() => a.backend.find(f => f.method === 'turn/steer'))
  const body = steer.params.input[0].text.split('\n')[1]
  assert.deepEqual(JSON.parse(body), JSON.parse(answer('q', 'C').content[0].text.split('\n')[1]))
  a.notify('turn/completed', { turn: ended })
  assert.equal((await pending).result.stopReason, 'end_turn')
})

test('required choices link the wire value and still accept legacy notes', async t => {
  const a = await open(t)
  const options = [{ label: 'A' }, { label: 'B' }]
  const params = { threadId, turnId: turn.id, itemId: 'tool', isBlocking: true,
    questions: [{ id: 'x', question: 'First?', options, isOther: true },
      { id: 'y', question: 'Second?', options, isOther: false },
      { id: 'z', question: 'Last?', options, isOther: true }] }
  a.rpc({ id: 79, method: 'item/tool/requestUserInput', params })
  const form = await a.wait(() => next(a, 'elicitation/create')[0])
  const { properties, required } = form.params.requestedSchema
  assert.deepEqual(required, ['x', 'y', 'z'])
  assert.equal(properties.y_note, undefined)
  const marker = properties.x_note._meta._askUserQuestionCustomAnswer
  assert.deepEqual(marker, { questionId: 'x', optionValue: 'None of the above' })
  assert.equal(properties.x.oneOf.at(-1).const, marker.optionValue)
  const content = { x: marker.optionValue, x_note: 'C', y: 'B', z: 'A', z_note: 'note' }
  a.send({ id: form.id, result: { action: 'accept', content } })
  const reply = await a.wait(() => a.backend.find(f => f.id === 79 && !f.method))
  assert.deepEqual(reply.result.answers, {
    x: { answers: ['None of the above', 'user_note: C'] },
    y: { answers: ['B'] },
    z: { answers: ['A', 'user_note: note'] }
  })
})

test('declining blocking input returns an explicit answer for each question', async t => {
  const a = await open(t)
  const params = { threadId, turnId: turn.id, itemId: 'tool', isBlocking: true,
    questions: [{ id: 'x', question: 'First?' }, { id: 'y', question: 'Second?' }] }
  a.rpc({ id: 78, method: 'item/tool/requestUserInput', params })
  const form = await a.wait(() => next(a, 'elicitation/create')[0])
  a.send({ id: form.id, result: { action: 'decline' } })
  const reply = await a.wait(() => a.backend.find(f => f.id === 78 && !f.method))
  const declined = { answers: ['The user declined to answer this question.'] }
  assert.deepEqual(reply.result.answers, { x: declined, y: declined })
  assert.ok(!a.backend.some(f => f.method === 'turn/interrupt'))
})

test('rejecting commands, edits and permissions declines only the operation', async t => {
  const a = await open(t)
  const pending = a.request('session/prompt', prompt)
  await a.wait(() => a.backend.some(f => f.method === 'turn/start'))
  a.notify('turn/started', { turn })
  const requests = [
    ['commandExecution', { command: 'ls' }],
    ['commandExecution', { command: 'ls', additionalPermissions: {} }],
    ['commandExecution', { command: 'ls', availableDecisions: ['accept', 'cancel'] }],
    ['fileChange', {}],
    ['permissions', { permissions: { network: { enabled: true } } }]
  ]
  for (const [i, [kind, extra]] of requests.entries()) {
    const id = 'req' + i
    const params = { threadId, turnId: turn.id, itemId: 'tool' + i, ...extra }
    a.rpc({ id, method: 'item/' + kind + '/requestApproval', params })
    const request = await a.wait(() => next(a, 'session/request_permission')[i])
    const reject = request.params.options.find(o => o.kind === 'reject_once')
    assert.ok(reject)
    const outcome = { outcome: 'selected', optionId: reject.optionId }
    a.send({ id: request.id, result: { outcome } })
    const reply = await a.wait(() => a.backend.find(f => f.id === id && !f.method))
    assert.deepEqual(reply.result, kind === 'permissions'
      ? { permissions: {}, scope: 'turn' } : { decision: 'decline' })
  }
  a.notify('item/completed', { item: agent })
  a.notify('turn/completed', { turn: ended })
  assert.equal((await pending).result.stopReason, 'end_turn')
  assert.deepEqual(text(a, 'agent_message_chunk'), ['Reply'])
  assert.ok(!a.backend.some(f => f.method === 'turn/interrupt'))
})
