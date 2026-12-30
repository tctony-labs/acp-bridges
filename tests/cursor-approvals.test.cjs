const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { fixture, prompt } = require('./harness/cursor.cjs')

function withRules(f) {
  f.env.NODE_OPTIONS = '--require="' + require.resolve('./harness/cursor-rules.cjs') + '"'
}

const search = (id, extra = {}) => ({
  interactionId: 'search-' + id, turnId: 'turn',
  interactionQuery: { id, webSearchRequestQuery: {
    args: { searchTerm: 'private search', toolCallId: 's' + id }, ...extra
  } }
})
const fetchPage = (id, extra = {}) => ({
  interactionId: 'fetch-' + id, turnId: 'turn',
  interactionQuery: { id, webFetchRequestQuery: {
    args: { url: 'https://example.org/private', toolCallId: 'f' + id }, ...extra
  } }
})
const execute = (key, details) => ({
  interactionId: 'exec-' + key, turnId: 'turn',
  execApproval: { toolCallId: key, operation: { [key]: details } }
})
const answers = f => f.requests('RespondToInteraction').map(r => r.params)
const permissions = a => a.frames.filter(m => m.method === 'session/request_permission')
const forms = a => a.frames.filter(m => m.method === 'elicitation/create')
const choose = (a, request, optionId) => a.send({ id: request.id, result: {
  outcome: optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
} })

for (const version of [1, 2]) {
  test('v' + version + ' auto-approves web calls once and keeps steering live', async t => {
    const f = await fixture(t)
    withRules(f)
    const a = await f.open(version)
    const p = prompt(a.sessionId, 'go')
    const first = a.call('session/prompt', p)
    await a.wait(() => f.requests('SendAction').length)
    const items = [search(1), fetchPage(2), search(3, { xSearch: true })]
    f.interactions(items)
    f.interactions(items)
    await a.wait(() => answers(f).length === 3, 1500)
    assert.deepEqual(answers(f).map(r => r.interactionResponse), [
      { id: 1, webSearchRequestResponse: { approved: {} } },
      { id: 2, webFetchRequestResponse: { approved: {} } },
      { id: 3, webSearchRequestResponse: { approved: {} } }
    ])
    assert.equal(permissions(a).length + forms(a).length, 0)
    assert.equal((await a.call('_session/steering', p)).result.outcome, 'injected')
    assert.equal(f.requests('InterruptTurn').length, 0)
    assert.doesNotMatch(a.stderr(), /private/)
    f.interactions([])
    f.settle()
    await first
    await a.wait(() => version === 1 || a.updates().at(-1).state === 'idle')

    fs.writeFileSync(f.config, '[ui]\npermission_mode = "ask"')
    const next = a.call('session/prompt', p)
    await a.wait(() => f.requests('SendAction').length === 3)
    f.interactions(items)
    await a.wait(() => permissions(a).length === 3, 1500)
    const [s, page, x] = permissions(a)
    const call = req => version === 1 ? req.params.toolCall : req.params.subject.toolCall
    assert.match(call(s).title, /private search/)
    assert.match(call(page).title, /example.org/)
    assert.equal(call(x).toolCallId, 's3')
    assert.deepEqual(s.params.options.map(o => o.kind), ['allow_once', 'reject_once'])
    if (version === 2) assert.equal(a.updates().at(-1).state, 'requires_action')
    choose(a, s, 'allow_once')
    choose(a, page, 'reject_once')
    choose(a, x)
    await a.wait(() => answers(f).length === 6)
    assert.ok(answers(f)[3].interactionResponse.webSearchRequestResponse.approved)
    assert.ok(answers(f)[4].interactionResponse.webFetchRequestResponse.rejected)
    assert.ok(answers(f)[5].interactionResponse.webSearchRequestResponse.rejected)
    f.interactions([])
    f.settle()
    await next
  })
}

test('explicit reviews and mode changes require a human even under always-approve', async t => {
  const f = await fixture(t)
  withRules(f)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  const items = [
    search(4, { hookApprovalRequirement: { reason: 'hook review' } }),
    fetchPage(5, { skipApproval: true, smartModeApproval: { reason: 'review' } }),
    execute('shell', { command: 'private shell', hookAsk: { reason: 'check' } }),
    { interactionId: 'mode', interactionQuery: { id: 6, switchModeRequestQuery: {
      args: { targetModeId: 'agent', toolCallId: 'switch' }
    } } }
  ]
  f.interactions(items)
  f.interactions(items)
  await a.wait(() => forms(a).length === 4, 1500)
  assert.equal(permissions(a).length + answers(f).length, 0)
  const message = id => forms(a).find(r => r.params.toolCallId === id).params.message
  assert.match(message('s4'), /hook review/)
  assert.match(message('shell'), /private shell/)
  for (const req of forms(a)) {
    a.send({ id: req.id, result: { action: 'accept', content: { decision: 'reject' } } })
  }
  await a.wait(() => answers(f).length === 4)
  const reply = id => answers(f).find(r => r.interactionId === id)
  assert.equal(reply('exec-shell').execApproval.approved, false)
  assert.ok(reply('mode').interactionResponse.switchModeRequestResponse.rejected)
  assert.doesNotMatch(a.stderr(), /private|hook review/)
})

test('exec approvals are scoped to one operation and withdrawn across clients', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const b = f.client()
  await b.init()
  await b.call('session/resume', { sessionId: a.sessionId, cwd: f.home })
  const items = [
    execute('shell', { command: 'private shell', workingDirectory: '/tmp' }),
    execute('read', { path: '/tmp/private' }), execute('write', { path: '/tmp/new' }),
    execute('delete', { path: '/tmp/old' }), execute('task', { description: 'delegate' }),
    execute('mcp', { name: 'server', toolName: 'tool' }),
    execute('tool', { toolName: 'other' })
  ]
  f.interactions(items)
  await a.wait(() => [a, b].every(c => permissions(c).length === items.length), 1500)
  const req = permissions(a)[0]
  assert.match(req.params.toolCall.title, /private shell/)
  choose(a, req, 'allow_always')
  await a.wait(() => permissions(a).length === items.length + 1)
  assert.equal(answers(f).length, 0)
  choose(a, permissions(a).at(-1), 'allow_once')
  await a.wait(() => answers(f).length === 1)
  assert.deepEqual(answers(f)[0].execApproval, { approved: true })
  f.interactions(items.slice(1))
  await b.wait(() => b.frames.some(m => m.method === '$/cancel_request' &&
    m.params.requestId === permissions(b)[0].id))
  choose(b, permissions(b)[0], 'allow_once')
  choose(b, permissions(b)[1], 'reject_once')
  await b.wait(() => answers(f).length === 2)
  assert.equal(answers(f)[1].execApproval.approved, false)
  assert.equal(answers(f)[1].interactionId, 'exec-read')
  assert.doesNotMatch(a.stderr() + b.stderr(), /private/)
})

test('failed automatic answer falls back once, cancellation stops pending approvals', async t => {
  const f = await fixture(t)
  withRules(f)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  f.handlers.RespondToInteraction = () => ({ code: 'unavailable' })
  f.interactions([search(1)])
  const req = await a.wait(() => forms(a)[0], 1500)
  assert.equal(answers(f).length, 1)
  await a.call('session/cancel', { sessionId: a.sessionId })
  f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
  await a.wait(() => a.frames.some(m => m.method === '$/cancel_request'))
  a.send({ id: req.id, result: { action: 'accept', content: { decision: 'allow' } } })
  assert.ok((await a.call('session/prompt', prompt(a.sessionId, 'again'))).result)
  assert.equal(answers(f).length, 1)
})

test('unknown interactions give one visible notice without exposing arguments', async t => {
  const f = await fixture(t)
  withRules(f)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  const items = [{ interactionId: 'held', interactionQuery: {
    id: 1, unknownRequestQuery: { args: { message: 'private' } }
  } }]
  f.interactions(items)
  f.interactions(items)
  const notices = () => a.updates().filter(u => u.content?.text?.includes('unknownRequestQuery'))
  await a.wait(() => notices().length, 1500)
  const blocked = await a.call('_session/steering', prompt(a.sessionId, 'steer'))
  assert.ok(blocked.error)
  assert.equal(notices().length, 1)
  assert.equal(answers(f).length, 0)
  assert.doesNotMatch(a.stderr() + JSON.stringify(a.frames), /private/)
})

test('deny and ask override automatic approval, including skipApproval', async t => {
  const f = await fixture(t)
  withRules(f)
  f.env.SEARCH_RULE = 'deny'
  f.env.FETCH_RULE = 'ask'
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  f.interactions([search(1), fetchPage(2, { skipApproval: true })])
  const review = await a.wait(() => forms(a)[0], 1500)
  await a.wait(() => answers(f).length === 1)
  assert.ok(answers(f)[0].interactionResponse.webSearchRequestResponse.rejected)
  assert.equal(permissions(a).length, 0)
  a.send({ id: review.id, result: { action: 'accept', content: { decision: 'allow' } } })
  await a.wait(() => answers(f).length === 2)
  assert.ok(answers(f)[1].interactionResponse.webFetchRequestResponse.approved)
})

test('unavailable rules and refused policy pushes never lead to automatic approval', async t => {
  for (const refused of [false, true]) {
    const f = await fixture(t)
    if (refused) {
      withRules(f)
      f.handlers.PushAgentHostSessionPermissions = () => ({ accepted: false })
    }
    const a = await f.open(2)
    await a.call('session/prompt', prompt(a.sessionId, 'go'))
    f.interactions([search(1)])
    await a.wait(() => forms(a).length === 1, 1500)
    assert.equal(permissions(a).length + answers(f).length, 0)
  }
})

test('a failed policy rejection never offers a manual override', async t => {
  const f = await fixture(t)
  withRules(f)
  f.env.SEARCH_RULE = 'deny'
  f.handlers.RespondToInteraction = () => ({ code: 'unavailable' })
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  f.interactions([search(1)])
  await a.wait(() => a.updates().some(u => u.content?.text?.includes('denied')), 1500)
  assert.equal(answers(f).length, 1)
  assert.equal(permissions(a).length + forms(a).length, 0)
})

test('restored web approval requires a decision and drops replies after another client wins',
  async t => {
    const f = await fixture(t)
    withRules(f)
    const a = await f.open(2)
    await a.call('session/prompt', prompt(a.sessionId, 'go'))
    f.handlers.WatchSessionInteractions = () => ({ snapshot: { interactions: [search(1)] } })
    f.disconnect()
    const req = await a.wait(() => forms(a)[0])
    assert.equal(answers(f).length, 0)
    f.interactions([])
    await a.wait(() => a.frames.some(m => m.method === '$/cancel_request' &&
      m.params.requestId === req.id))
    a.send({ id: req.id, result: { action: 'accept', content: { decision: 'allow' } } })
    await a.call('session/close', { sessionId: a.sessionId })
    assert.equal(answers(f).length, 0)
  })

test('anonymous exec calls, image approval and completed mode switches', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  const read = execute('read', { path: '/tmp/file' })
  delete read.execApproval.toolCallId
  read.execApproval.operation.type = 'AGENT_HOST_APPROVAL_OPERATION_TYPE_READ'
  const image = { interactionId: 'img', interactionQuery: { id: 5, generateImageRequestQuery: {
    toolCallId: 'i', args: { description: 'private image', filePath: '/tmp/test.png' }
  } } }
  f.interactions([read, image])
  const req = await a.wait(() => forms(a).find(m => m.params.toolCallId === 'i'))
  assert.match(req.params.message, /private image/)
  a.send({ id: req.id, result: { action: 'decline' } })
  await a.wait(() => answers(f).length === 1)
  assert.ok(answers(f)[0].interactionResponse.generateImageRequestResponse.rejected)
  const approval = await a.wait(() => permissions(a)[0], 1500)
  assert.equal(approval.params.subject.toolCall.toolCallId, read.interactionId)
  choose(a, approval)
  await a.wait(() => answers(f).length === 2)
  assert.equal(answers(f)[1].execApproval.approved, false)
  f.interactions([])
  f.delta({ toolCallCompleted: { callId: 'switch', toolCall: {
    switchModeToolCall: { result: { success: { toModeId: 'plan' } } }
  } } })
  await a.wait(() => a.updates().some(u => u.configOptions?.some(o =>
    o.configId === 'mode' && o.currentValue === 'plan')))
  assert.doesNotMatch(a.stderr(), /private image/)
})

test('requirements disable automatic approval for both full-access spellings', async t => {
  for (const [mode, lock] of [
    ['always-approve', 'disable_bypass_permissions_mode = true'],
    ['bypassPermissions', 'yolo = false']
  ]) {
    const f = await fixture(t)
    withRules(f)
    fs.writeFileSync(f.config, '[ui]\npermission_mode = "' + mode + '"')
    fs.writeFileSync(f.home + '/requirements.toml', '[ui]\n' + lock)
    const a = await f.open(2)
    await a.call('session/prompt', prompt(a.sessionId, 'go'))
    const policy = f.requests('PushAgentHostSessionPermissions')[0].params.permissions
    assert.notEqual(policy.approvalMode, 1)
    f.interactions([search(1), execute('shell', { command: 'test' })])
    await a.wait(() => forms(a).length === 2, 1500)
    assert.equal(answers(f).length + permissions(a).length, 0)
  }
})

test('permission RPC errors are visible, not interpreted as approval or retried', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  const item = execute('shell', { command: 'private command' })
  f.interactions([item])
  const req = await a.wait(() => permissions(a)[0])
  a.send({ id: req.id, error: { code: -32601, message: 'private error' } })
  f.interactions([item])
  await a.wait(() => a.updates().some(u => u.content?.text?.includes('execApproval')))
  assert.equal(permissions(a).length, 1)
  assert.equal(answers(f).length, 0)
  assert.doesNotMatch(a.stderr(), /private/)
})

test('plain exec approval reasons use request_permission, forced reviews stay forms', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))
  const items = [
    execute('delete', { path: '/tmp/outside', reason: 'Outside workspace' }),
    execute('shell', { command: 'rm /tmp/a', reasons: ['outside workspace'] }),
    execute('write', { path: '/tmp/blocked', blockReason: 'policy block' }),
    execute('mcp', { name: 'srv', toolName: 'op', teamControl: { enforced: true } })
  ]
  f.interactions(items)
  await a.wait(() => permissions(a).length === 2 && forms(a).length === 2, 1500)
  const del = permissions(a).find(r => r.params.subject.toolCall.toolCallId === 'delete')
  assert.match(del.params.subject.toolCall.title, /Outside workspace/)
  const sh = permissions(a).find(r => r.params.subject.toolCall.toolCallId === 'shell')
  assert.ok(sh)
  assert.deepEqual(forms(a).map(r => r.params.toolCallId).sort(), ['mcp', 'write'])
})

test('queued and background-woken turns retain session web auto-approval', async t => {
  const f = await fixture(t)
  withRules(f)
  const a = await f.open(2)
  await a.call('session/prompt', prompt(a.sessionId, 'go'))

  f.handlers.SendAction = () => ({
    turnId: 'queued', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'
  })
  const steered = await a.call('_session/steering', prompt(a.sessionId, 'next'))
  assert.equal(steered.result.outcome, 'startedNewTurn')
  assert.equal(f.requests('PushAgentHostSessionPermissions').length, 2)

  f.settle('turn')
  f.event({ turnStarted: { turnId: 'queued' } })
  f.interactions([{ ...search(1), turnId: 'queued' }])
  await a.wait(() => answers(f).length === 1, 1500)
  assert.ok(answers(f)[0].interactionResponse.webSearchRequestResponse.approved)
  f.interactions([])
  f.settle('queued')

  f.event({ turnStarted: { turnId: 'bg' } })
  f.interactions([{ ...fetchPage(2), turnId: 'bg' }])
  await a.wait(() => answers(f).length === 2, 1500)
  assert.ok(answers(f)[1].interactionResponse.webFetchRequestResponse.approved)
  assert.equal(permissions(a).length + forms(a).length, 0)
  f.interactions([])

  fs.writeFileSync(f.config, '[ui]\npermission_mode = "ask"')
  f.handlers.SendAction = () => ({
    turnId: 'queued-ask', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'
  })
  assert.equal((await a.call('_session/steering', prompt(a.sessionId, 'ask'))).result.outcome,
    'startedNewTurn')
  f.settle('bg')
  f.event({ turnStarted: { turnId: 'queued-ask' } })
  f.interactions([{ ...search(3), turnId: 'queued-ask' }])
  await a.wait(() => permissions(a).length === 1, 1500)
  assert.equal(answers(f).length, 2)
  assert.equal(forms(a).length, 0)
  f.interactions([])
  await a.wait(() => a.frames.some(m => m.method === '$/cancel_request'), 1500)

  f.handlers.PushAgentHostSessionPermissions = () => ({ code: 'unavailable' })
  f.handlers.SendAction = () => ({
    turnId: 'queued-err', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'
  })
  assert.equal((await a.call('_session/steering', prompt(a.sessionId, 'err'))).result.outcome,
    'startedNewTurn')
  f.settle('queued-ask')
  f.event({ turnStarted: { turnId: 'queued-err' } })
  f.interactions([{ ...search(4), turnId: 'queued-err' }])
  await a.wait(() => forms(a).length === 1, 1500)
  assert.equal(answers(f).length, 2)
})
