const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture } = require('./harness/client.cjs')

const running = { status: 'CASCADE_RUN_STATUS_RUNNING' }
const waiting = 'CORTEX_STEP_STATUS_WAITING'
const done = 'CORTEX_STEP_STATUS_DONE'
const permission = m => m.method === 'session/request_permission'
const interactions = server => server.calls
  .filter(c => c.method === 'HandleCascadeUserInteraction')
  .map(c => c.body.interaction)
const url = 'https://example.org/docs'
const fetchStep = {
  type: 'CORTEX_STEP_TYPE_READ_URL_CONTENT',
  metadata: { toolCall: { id: 'fetch' }, toolSummary: 'Read documentation' },
  readUrlContent: { url }
}
const searchStep = {
  type: 'CORTEX_STEP_TYPE_SEARCH_WEB',
  searchWeb: { query: 'api docs', domain: 'example.org' }
}

function answer(client, id, optionId) {
  const outcome = optionId ? { outcome: 'selected', optionId } : { outcome: 'cancelled' }
  client.send({ id, result: { outcome } })
}

test('web tools are display only until the server requests an interaction', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  conv.steps.push({ ...searchStep, status: waiting }, { ...fetchStep, status: done })
  server.sendStepsUpdate(conv, [0, 1], running)
  const display = await a.readUntil(m => m.params?.update?.toolCallId === 'fetch')
  assert.ok(!display.seen.some(permission))
  assert.equal(interactions(server).length, 0)

  conv.steps[0].requestedInteraction = {
    permission: {
      actionDescription: 'Use search',
      resource: { action: 'search_web', target: 'example.org' }
    }
  }
  conv.steps[1] = { ...fetchStep, status: waiting, requestedInteraction: { readUrlContent: {} } }
  server.sendStepsUpdate(conv, [0, 1], running)
  server.sendStepsUpdate(conv, [0, 1], running)
  const search = (await a.readUntil(permission)).msg
  const fetch = (await a.readUntil(permission)).msg
  for (const request of [search, fetch]) {
    assert.equal(request.params.toolCall.kind, 'fetch')
    assert.deepEqual(request.params.options.map(o => o.optionId), ['allow_once', 'reject_once'])
  }
  assert.match(search.params.toolCall.title, /Use search/)
  assert.equal(search.params.toolCall.rawInput.action, 'search_web')
  assert.match(search.params.toolCall.title, /example\.org/)
  assert.equal(search.params.toolCall.rawInput.query, 'api docs')
  assert.equal(fetch.params.toolCall.toolCallId, 'fetch')
  assert.ok(fetch.params.toolCall.title.includes(url))
  assert.equal(fetch.params.toolCall.rawInput.url, url)
  answer(a, fetch.id, 'reject_once')
  answer(a, search.id, 'allow_once')
  await until(() => interactions(server).length === 2)
  assert.deepEqual(interactions(server).sort((a, b) => a.stepIndex - b.stepIndex), [
    { trajectoryId: conv.trajectoryId, stepIndex: 0,
      permission: { allow: true, scope: 'PERMISSION_SCOPE_ONCE' } },
    { trajectoryId: conv.trajectoryId, stepIndex: 1, readUrlContent: { confirm: false } }
  ])
  const closed = await a.readUntil(m => m.params?.update?.status === 'completed')
  assert.ok(!closed.seen.some(permission))
})

test('restored network requests support cancel, reject and allow once', async t => {
  const { client, server, home, until } = await fixture(t)
  const a = client()
  await a.handshake()
  const generic = { permission: { resource: { action: 'read_url_content', target: url } } }
  const denied = { permission: { allow: false, scope: 'PERMISSION_SCOPE_ONCE' } }
  const cases = [
    [fetchStep, generic, undefined, denied],
    [fetchStep, generic, 'reject_once', denied],
    [fetchStep, { readUrlContent: {} }, 'allow_once', { readUrlContent: { confirm: true } }],
    [fetchStep, { readUrlContent: {} }, undefined, { readUrlContent: { confirm: false } }],
    [searchStep, { approvalInteraction: {} }, 'reject_once',
      { approvalInteraction: { confirm: false } }],
    [{ type: 'CORTEX_STEP_TYPE_GENERIC' }, generic, 'allow_always', null]
  ]
  const steps = cases.map(([step, requestedInteraction]) => ({
    ...step, status: waiting, requestedInteraction
  }))
  const conv = server.makeConv('saved', { steps, ...running })
  a.request(20, 'session/resume', { cwd: home, sessionId: conv.id })
  assert.ok((await a.readUntil(m => m.id === 20)).msg.result)
  for (const [index, [, , option, expected]] of cases.entries()) {
    const { msg } = await a.readUntil(permission)
    assert.ok(!msg.params.options.some(o => o.optionId === 'allow_always'))
    if (index === 4) assert.match(msg.params.toolCall.title, /api docs/)
    else assert.ok(msg.params.toolCall.title.includes(url))
    answer(a, msg.id, option)
    if (expected) {
      await until(() => interactions(server).length === index + 1)
      assert.deepEqual(interactions(server)[index], {
        trajectoryId: conv.trajectoryId, stepIndex: index, ...expected
      })
    }
  }
  await until(() => a.stderr.includes('invalid interaction reply'))
  assert.equal(interactions(server).length, cases.length - 1)
})

test('unsupported interactions warn once per waiting step without approving or logging data',
  async t => {
    const { client, server, until } = await fixture(t)
    const a = client()
    const { sessionId } = await a.open()
    const conv = server.conversations.get(sessionId)
    const secret = 'private-credential'
    const unknown = { futureApproval: { secret } }
    const requests = [
      unknown, unknown, { searchWeb: {} }, { deploy: {} },
      { askQuestion: { questions: [null] } },
      { permission: { resource: { action: 7, target: secret } } },
      { elicitation: { mode: 'url', url: secret } },
      { [secret + '\nforged']: {} },
      { permission: {}, futureApproval: { secret } }
    ]
    for (const requestedInteraction of requests) {
      conv.steps.push({ ...searchStep, status: waiting, requestedInteraction })
    }
    const indices = requests.map((_, i) => i)
    server.sendStepsUpdate(conv, indices, running)
    server.sendStepsUpdate(conv, indices, running)
    const index = server.triggerApprovalStep(sessionId)
    const { msg } = await a.readUntil(permission)
    assert.equal(msg.params.toolCall.toolCallId, 'perm-tool-' + index)
    const warnings = kind => a.stderr.split('\n').filter(l => l.includes(kind)).length
    await until(() => warnings('futureApproval') >= 2)
    assert.equal(warnings('futureApproval'), 2)
    for (const kind of ['searchWeb', 'deploy', 'elicitation', 'askQuestion', 'permission']) {
      assert.equal(warnings(kind), 1)
    }
    assert.ok(!a.stderr.includes(secret) && !a.stderr.includes('forged'))

    conv.steps[0].status = done
    server.sendStepsUpdate(conv, [0], running)
    conv.steps[0].status = waiting
    server.sendStepsUpdate(conv, [0, 1], running)
    await until(() => warnings('futureApproval') === 3)
    assert.deepEqual(interactions(server), [])
  })

test('replacing one approval withdraws it and ignores its late answer', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  for (const requestedInteraction of [{ readUrlContent: {} }, { mcp: {} }]) {
    conv.steps.push({ ...fetchStep, status: waiting, requestedInteraction })
  }
  server.sendStepsUpdate(conv, [0, 1], running)
  const first = (await a.readUntil(permission)).msg
  const second = (await a.readUntil(permission)).msg
  conv.steps[0].requestedInteraction = { unsupportedNetwork: {} }
  server.sendStepsUpdate(conv, [0, 1], running)
  const cancel = await a.readUntil(m => m.method === '$/cancel_request')
  assert.equal(cancel.msg.params.requestId, first.id)
  answer(a, first.id, 'allow_once')
  answer(a, second.id, 'reject_once')
  await until(() => interactions(server).length > 0)
  assert.deepEqual(interactions(server), [
    { trajectoryId: conv.trajectoryId, stepIndex: 1, mcp: { confirm: false } }
  ])
  await until(() => a.stderr.includes('unsupportedNetwork'))
})

test('load warns for unhandled requests and keeps a valid approval usable', async t => {
  const { client, server, home, until } = await fixture(t)
  const a = client()
  await a.handshake({ protocolVersion: 1, clientCapabilities: {} })
  const steps = [
    {
      type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', status: waiting,
      requestedInteraction: { futureForm: { secret: 'private-value' } }
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC', status: waiting,
      requestedInteraction: { askQuestion: { questions: [{ question: 'private-value' }] } }
    },
    {
      type: 'CORTEX_STEP_TYPE_GENERIC', status: waiting,
      requestedInteraction: { elicitation: { requestedSchemaJson: 'private-value' } }
    },
    { ...fetchStep, status: waiting, requestedInteraction: { readUrlContent: {} } }
  ]
  const conv = server.makeConv('resume', { steps, ...running })
  a.request(30, 'session/load', { sessionId: conv.id, cwd: home })
  const { seen, msg } = await a.readUntil(permission)
  assert.ok(seen.some(m => m.id === 30 && m.result))
  assert.ok(!seen.some(m => m.method === 'elicitation/create'))
  assert.equal(msg.params.toolCall.toolCallId, 'fetch')
  server.sendStepsUpdate(conv, [0, 1, 2, 3], running)
  a.send({ id: msg.id, error: { code: -32601, message: 'private-value' } })
  await until(() => a.stderr.includes('readUrlContent'))
  for (const kind of ['futureForm', 'askQuestion', 'elicitation', 'readUrlContent']) {
    assert.equal(a.stderr.split(kind).length - 1, 1, kind)
  }
  assert.ok(!a.stderr.includes('private-value'))
  assert.deepEqual(interactions(server), [])
})

test('domain permissions include the exact target even without web tool metadata', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  for (const action of ['read_url', 'execute_url', 'download_url']) {
    const index = conv.steps.length
    const resource = { action, target: 'docs.example.org' }
    conv.steps.push({
      type: 'CORTEX_STEP_TYPE_GENERIC',
      status: waiting,
      requestedInteraction: { permission: { resource, actionDescription: 'Network request' } }
    })
    server.sendStepsUpdate(conv, [index], running)
    const { msg } = await a.readUntil(permission)
    assert.ok(msg.params.toolCall.title.includes(resource.target))
    assert.deepEqual(msg.params.toolCall.rawInput, resource)
    assert.deepEqual(msg.params.options.map(o => o.optionId), ['allow_once', 'reject_once'])
    answer(a, msg.id, 'reject_once')
    await until(() => interactions(server).length === index + 1)
    assert.deepEqual(interactions(server)[index].permission,
      { allow: false, scope: 'PERMISSION_SCOPE_ONCE' })
  }
})
