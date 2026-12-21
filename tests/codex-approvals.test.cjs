const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, initialize, threadId, turn } = require('./harness/codex.cjs')

const command = 'item/commandExecution/requestApproval'
const permissions = 'item/permissions/requestApproval'
const networkApprovalContext = { host: 'registry.example.org', protocol: 'https' }
const context = { threadId, turnId: turn.id, itemId: 'tool' }
const requests = a => a.frames.filter(f => f.method === 'session/request_permission')
const replies = a => a.backend.filter(f => !f.method)
const selected = optionId => ({ outcome: 'selected', optionId })
const cancel = { outcome: 'cancelled' }

async function open(t, version = 1, forms = true) {
  const a = await fixture(t)
  const init = forms ? initialize(version) : { protocolVersion: version }
  assert.equal((await a.request('initialize', init)).result.protocolVersion, version)
  const reply = await a.request('session/new', { cwd: a.home })
  assert.equal(reply.result.sessionId, threadId)
  return a
}

function send(a, id, method, extra) {
  a.rpc({ id, method, params: { ...context, ...extra } })
}

async function respond(a, request, outcome, id) {
  a.send({ id: request.id, result: { outcome } })
  return (await a.wait(() => replies(a).find(f => f.id === id))).result
}

for (const version of [1, 2]) {
  test('Codex v' + version + ' handles network command decisions per request', async t => {
    const a = await open(t, version)
    const params = { command: 'npm view example', networkApprovalContext,
      availableDecisions: ['accept', 'decline', 'cancel'] }
    a.notify('item/started', { item: { id: 'tool', type: 'commandExecution', ...params } })
    a.notify(command, params)
    await a.request('session/list')
    assert.equal(requests(a).length, 0)

    const cases = [
      [selected('allow_once'), 'accept'], [selected('decline'), 'decline'], [cancel, 'cancel']
    ]
    for (const [index, [outcome, decision]] of cases.entries()) {
      send(a, index, command, params)
      send(a, index, command, params)
      const req = await a.wait(() => requests(a)[index])
      assert.equal(req.params.toolCall.toolCallId, context.itemId)
      assert.match(req.params.toolCall.title, /https.*registry\.example\.org/i)
      assert.match(req.params.toolCall.title, /npm view example/)
      assert.ok(!req.params.options.some(o => o.kind === 'allow_always'))
      assert.deepEqual(await respond(a, req, outcome, index), { decision })
    }
    assert.equal(requests(a).length, cases.length)
    assert.equal(replies(a).length, cases.length)
    assert.ok(!a.backend.some(f => f.method === 'thread/settings/update'))
  })

  test('Codex v' + version + ' displays network permission scope and grants only on selection',
    async t => {
      const a = await open(t, version)
      const network = { enabled: true }
      const params = { permissions: { network, fileSystem: null }, reason: 'Fetch dependencies' }
      const cases = [
        [selected('allow_permissions_turn'), { permissions: { network }, scope: 'turn' }],
        [selected('allow_permissions_session'), { permissions: { network }, scope: 'session' }],
        [selected('reject_permissions'), { permissions: {}, scope: 'turn' }],
        [cancel, { permissions: {}, scope: 'turn' }]
      ]
      for (const [i, [outcome, expected]] of cases.entries()) {
        send(a, i, permissions, params)
        const req = await a.wait(() => requests(a)[i])
        assert.match(req.params.toolCall.title, /network/i)
        assert.match(req.params.toolCall.title, /Fetch dependencies/)
        assert.deepEqual(await respond(a, req, outcome, i), expected)
      }
    })
}

test('network actions stay within the offered scope and remote resolution wins', async t => {
  const a = await open(t)
  const network = { networkApprovalContext }
  send(a, 0, command, network)
  send(a, '0', command, { ...network, availableDecisions: ['acceptForSession', 'decline'] })
  send(a, 'extra', command, { additionalPermissions: { network: { enabled: true } },
    command: 'download' })
  await a.wait(() => requests(a).length === 3)
  const [first, second, extra] = requests(a)
  assert.ok(!first.params.options.some(o => o.kind === 'allow_always'))
  assert.ok(!second.params.options.some(o => o.kind === 'allow_once'))
  assert.match(extra.params.toolCall.title, /network/i)
  assert.match(extra.params.toolCall.title, /download/)
  a.notify('serverRequest/resolved', { requestId: 0 })
  const withdrawn = await a.wait(() => a.frames.find(f => f.method === '$/cancel_request'))
  assert.equal(withdrawn.params.requestId, first.id)
  a.send({ id: first.id, result: { outcome: selected('allow_once') } })
  assert.deepEqual(await respond(a, second, selected('allow_for_session'), '0'),
    { decision: 'acceptForSession' })
  assert.deepEqual(await respond(a, extra, selected('decline'), 'extra'), { decision: 'decline' })
  assert.ok(!replies(a).some(f => f.id === 0))
})

test('unhandled interactions warn once per request, reset on resolution and resume', async t => {
  const a = await open(t, 1, false)
  const method = 'item/custom/requestApproval'
  const secret = { token: 'private-content', reason: 'private-reason' }
  const count = type => a.stderr().split(type).length - 1
  a.notify('unknown/notice', secret)
  a.rpc({ method: 'unknown/global', params: secret })
  a.rpc({ method: 'unknown/unloaded', params: { threadId: 'elsewhere' } })
  for (const id of [0, 0, '0', '0']) send(a, id, method, secret)
  for (const type of ['item/tool/requestUserInput', 'mcpServer/elicitation/request']) {
    for (let i = 0; i < 2; i++) send(a, 'private-' + type, type, secret)
  }
  await a.request('session/list')
  assert.equal(count(method), 2)
  assert.equal(count('item/tool/requestUserInput'), 1)
  assert.equal(count('mcpServer/elicitation/request'), 1)
  assert.doesNotMatch(a.stderr(), /unknown\//)
  a.notify('serverRequest/resolved', { requestId: 0 })
  for (const id of ['0', 0]) send(a, id, method, secret)
  await a.request('session/list')
  assert.equal(count(method), 3)

  const result = a.results['thread/resume']
  a.results['thread/resume'] = ({ id }, rpc) => {
    send(a, 0, method, secret)
    send(a, 0, method, secret)
    rpc({ id, result })
  }
  const resumed = await a.request('session/resume', { sessionId: threadId, cwd: a.home })
  assert.ok(resumed.result)
  await a.wait(() => count(method) === 4)
  send(a, 1, 'item/bad\nprivate-injection', secret)
  await a.request('session/list')
  assert.doesNotMatch(a.stderr(), /private-/)
  assert.equal(requests(a).length, 0)
  assert.deepEqual(replies(a), [])
})

test('unsupported decisions and failed ACP interactions cannot silently approve', async t => {
  const a = await open(t)
  const unsupported = { networkApprovalContext, availableDecisions: [
    { applyNetworkPolicyAmendment: { network_policy_amendment: {
      host: 'private-host', action: 'allow'
    } } }
  ] }
  for (let i = 0; i < 2; i++) send(a, 'policy', command, unsupported)
  send(a, 'valid', command, { networkApprovalContext })
  await a.request('session/list')
  assert.equal(requests(a).length, 1)
  const [req] = requests(a)
  a.send({ id: req.id, error: { code: -1, message: 'private-error' } })
  send(a, 'valid', command, { networkApprovalContext })
  await a.request('session/list')
  assert.equal(requests(a).length, 1)
  assert.equal(a.stderr().split(command).length - 1, 2)
  assert.doesNotMatch(a.stderr(), /private-/)
  assert.deepEqual(replies(a), [])
})

test('unroutable server requests warn without treating ordinary notifications as requests',
  async t => {
    const a = await open(t)
    const method = 'account/chatgptAuthTokens/refresh'
    const params = { previousAccountId: 'private-account' }
    const count = () => a.stderr().split(method).length - 1
    a.rpc({ method, params })
    a.rpc({ id: null, method, params })
    a.rpc({ method: 'item/unknown/event', params: { threadId: 'unopened' } })
    await a.request('session/list')
    assert.equal(count(), 0)
    for (const id of [0, '0', 0, '0']) a.rpc({ id, method, params })
    await a.request('session/list')
    assert.equal(count(), 2)
    a.notify('serverRequest/resolved', { requestId: 0 })
    a.rpc({ id: 0, method, params })
    await a.request('session/list')
    assert.equal(count(), 3)
    assert.doesNotMatch(a.stderr(), /private-account|item\/unknown/)
    assert.deepEqual(replies(a), [])
    assert.deepEqual(requests(a), [])
  })

test('malformed network requests and unoffered choices do not grant permissions', async t => {
  const a = await open(t)
  send(a, 'bad', command, { networkApprovalContext: { protocol: 'https' } })
  send(a, 'unknown', permissions, { permissions: { other: true } })
  send(a, 'invalid', command, { networkApprovalContext, availableDecisions: ['decline'] })
  const req = await a.wait(() => requests(a)[0])
  assert.deepEqual(req.params.options.map(o => o.optionId), ['decline'])
  a.send({ id: req.id, result: { outcome: selected('allow_for_session') } })
  await a.request('session/list')
  assert.equal(requests(a).length, 1)
  assert.equal(a.stderr().split(command).length - 1, 2)
  assert.ok(a.stderr().includes(permissions))
  assert.deepEqual(replies(a), [])
})
