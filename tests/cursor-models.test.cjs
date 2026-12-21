const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { fixture } = require('./harness/cursor.cjs')

const neon = 'gemini-4-neon'
const effort = 'reasoning_effort'
const parameters = values => Object.entries(values).map(([id, value]) => ({ id, value }))
const field = (id, ...values) => ({ id, options: values.map(value => ({ value })) })
const context = field('context', '300k', '1m')
const models = [
  { modelId: neon, displayName: 'Gemini Neon', parameters: [
    context, field(effort, 'low', 'medium', 'high', 'xhigh')
  ] },
  { modelId: 'gpt', parameters: [context, field('reasoning', 'low', 'high')] },
  { modelId: 'grok', parameters: [field('effort', 'low', 'high')] },
  { modelId: 'plain' },
  { modelId: 'auto-smart', parameters: [field('optimize_for', 'balanced')] }
]
const option = (configId, value) => ({ configId, value })
const values = result => Object.fromEntries(result.configOptions.map(o => [o.id, o.currentValue]))
const cli = (modelId, values) => JSON.stringify({
  selectedModel: { modelId, parameters: parameters(values), ignored: 'not-for-the-daemon' }
})

async function setup(t, config) {
  const f = await fixture(t)
  const path = f.home + '/.cursor/cli-config.json'
  if (config !== undefined) fs.writeFileSync(path, config)
  f.results.ListModels = { models, defaultModelId: 'auto-smart' }
  f.results.ResolveModel = ({ modelId, currentParameters = [], changedParameters = [] }) => {
    const fields = models.find(m => m.modelId === modelId).parameters ?? []
    const selected = fields.map(({ id, options }) => {
      const entry = [...changedParameters, ...currentParameters].find(p => p.id === id)
      const match = options.find(o => o.value === entry?.value)
      return { id, value: match?.value ?? options[0].value }
    })
    const max = selected.some(p => p.id === 'context' && p.value === '1m')
    return { requestedModel: { modelId, parameters: selected, ...(max && { maxMode: true }) } }
  }
  f.results.SendMessage = () => {
    f.emit('AttachSession', { turnStarted: { turnId: 't' } }, {
      turnSettled: { turnId: 't', outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' }
    })
    return { turnId: 't' }
  }
  const init = await f.initialize()
  const args = { cwd: f.home, mcpServers: [] }
  const create = async configOptions => {
    const reply = await f.request('session/new', { ...args, configOptions })
    assert.ok(reply.result, JSON.stringify(reply.error))
    return reply.result
  }
  const change = (sessionId, configId, value) =>
    f.request('session/set_config_option', { sessionId, configId, value })
  async function sent(sessionId) {
    const prompt = [{ type: 'text', text: 'Hi' }]
    const reply = await f.request('session/prompt', { sessionId, prompt })
    assert.equal(reply.result?.stopReason, 'end_turn')
    return f.calls.filter(c => c.method === 'SendMessage').at(-1).body
  }
  return { ...f, create, change, sent, path, args, init }
}

test('model preview and first prompt use the CLI selection resolved by Agent Host', async t => {
  const params = { context: '300k', reasoning_effort: 'high' }
  const f = await setup(t, cli(neon, params))
  assert.ok(f.init.agentCapabilities.sessionCapabilities.options)
  const preview = await f.request('session/options', f.args)
  assert.deepEqual(values(preview.result), { model: neon, reasoning_effort: 'high' })
  assert.ok(!f.calls.some(c => ['CreateSession', 'AttachSession'].includes(c.method)))
  const opened = await f.create()
  assert.deepEqual(opened.configOptions, preview.result.configOptions)
  const level = opened.configOptions[1]
  assert.equal(level.category, 'thought_level')
  assert.deepEqual(level.options.map(o => o.value), ['low', 'medium', 'high', 'xhigh'])
  const message = await f.sent(opened.sessionId)
  assert.equal(message.modelId, neon)
  assert.deepEqual(message.requestedModel, { modelId: neon, parameters: parameters(params) })
})

test('explicit options win and effort changes retain compatible context', async t => {
  const f = await setup(t, cli(neon, { context: '1m', reasoning_effort: 'medium' }))
  const first = await f.create([option('model', 'gpt'), option(effort, 'high')])
  const id = first.sessionId
  assert.deepEqual(values(first), { model: 'gpt', reasoning_effort: 'high' })
  const selected = await f.change(id, effort, 'low')
  assert.equal(values(selected.result)[effort], 'low')
  assert.deepEqual((await f.sent(id)).requestedModel, {
    modelId: 'gpt', maxMode: true, parameters: parameters({ context: '1m', reasoning: 'low' })
  })
  const changed = await f.change(id, 'model', 'grok')
  assert.deepEqual(values(changed.result), { model: 'grok', reasoning_effort: 'low' })
  assert.deepEqual((await f.sent(id)).requestedModel.parameters, parameters({ effort: 'low' }))
  assert.deepEqual((await f.request('session/set_model', { sessionId: id, modelId: 'plain' }))
    .result, {})
  assert.deepEqual(values(f.frames.filter(m => m.method === 'session/update')
    .at(-1).params.update), { model: 'plain' })
  assert.equal((await f.change(id, effort, 'high')).error.code, -32602)
  assert.equal((await f.sent(id)).modelId, 'plain')
  const second = await f.create([option(effort, 'xhigh')])
  assert.deepEqual(values(second), { model: neon, reasoning_effort: 'xhigh' })
  assert.deepEqual((await f.sent(second.sessionId)).requestedModel.parameters,
    parameters({ context: '1m', reasoning_effort: 'xhigh' }))
})

test('unusable CLI settings select the daemon default and each new session rereads settings',
  async t => {
    const f = await setup(t)
    for (const data of [undefined, '{invalid', cli('removed', { context: '1m' })]) {
      if (data) fs.writeFileSync(f.path, data)
      const opened = await f.create([option('model', 'unknown')])
      assert.deepEqual(values(opened), { model: 'auto-smart' })
      assert.deepEqual((await f.sent(opened.sessionId)).requestedModel,
        { modelId: 'auto-smart', parameters: parameters({ optimize_for: 'balanced' }) })
    }
    fs.writeFileSync(f.path, cli(neon, { context: '300k', reasoning_effort: 'stale' }))
    const opened = await f.create()
    assert.deepEqual(values(opened), { model: neon, reasoning_effort: 'low' })
    const sent = await f.sent(opened.sessionId)
    assert.deepEqual(sent.requestedModel.parameters,
      parameters({ context: '300k', reasoning_effort: 'low' }))
  })

test('invalid settings preserve state and malformed options create no sessions', async t => {
  const f = await setup(t, cli(neon, { context: '300k', reasoning_effort: 'medium' }))
  for (const configOptions of [{}, [null], [option('model', 1)],
    [option(effort, 'high'), option(effort, 'low')]]) {
    const reply = await f.request('session/new', { ...f.args, configOptions })
    assert.equal(reply.error?.code, -32602)
  }
  assert.ok(!f.calls.some(c => c.method === 'CreateSession'))
  const { sessionId } = await f.create()
  assert.equal((await f.change(sessionId, effort, 'invalid')).error.code, -32602)
  f.results.ResolveModel = { requestedModel: { modelId: neon }, unappliedParameterIds: [effort] }
  assert.equal((await f.change(sessionId, effort, 'high')).error.code, -32602)
  assert.deepEqual((await f.sent(sessionId)).requestedModel.parameters,
    parameters({ context: '300k', reasoning_effort: 'medium' }))
})

test('preview, load and resume preserve saved parameters before client overrides', async t => {
  const f = await setup(t, cli('plain', {}))
  const args = { ...f.args, sessionId: 'saved' }
  assert.equal((await f.request('session/options', args)).error.code, -32002)
  f.results.ListSessions = { sessions: [{ sessionId: 'saved', requestedModel: {
    modelId: neon, parameters: parameters({ context: '1m', reasoning_effort: 'medium' })
  } }] }
  for (const method of ['session/options', 'session/load']) {
    assert.deepEqual(values((await f.request(method, args)).result),
      { model: neon, reasoning_effort: 'medium' })
  }
  const reply = await f.request('session/resume', {
    ...args, configOptions: [option(effort, 'high')]
  })
  assert.equal(values(reply.result)[effort], 'high')
  assert.deepEqual((await f.sent('saved')).requestedModel.parameters,
    parameters({ context: '1m', reasoning_effort: 'high' }))
})

test('a stale catalog entry falls back at setup and leaves runtime choices intact', async t => {
  const f = await setup(t, cli(neon, { context: '300k', reasoning_effort: 'high' }))
  const resolve = f.results.ResolveModel
  f.results.ResolveModel = body => body.modelId === neon ? { code: 'not_found' } : resolve(body)
  const opened = await f.create()
  assert.deepEqual(values(opened), { model: 'auto-smart' })
  assert.equal((await f.change(opened.sessionId, 'model', neon)).error.code, -32602)
  assert.equal((await f.sent(opened.sessionId)).requestedModel.modelId, 'auto-smart')
})

test('no advertised default leaves the choice to Cursor until an explicit selection', async t => {
  const f = await fixture(t)
  f.results.ListModels = { models: [{ modelId: 'plain' }] }
  const { sessionId } = await f.open()
  const preview = await f.request('session/options', { sessionId, cwd: f.home })
  assert.equal(values(preview.result).model, '')
  f.results.SendMessage = () => {
    f.emit('AttachSession', { turnStarted: { turnId: 't' } }, {
      turnSettled: { turnId: 't', outcome: 'AGENT_HOST_TURN_OUTCOME_COMPLETED' }
    })
    return { turnId: 't' }
  }
  await f.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: 'Hi' }] })
  const message = f.calls.find(c => c.method === 'SendMessage').body
  assert.ok(!('modelId' in message || 'requestedModel' in message))
  const choice = await f.request('session/set_config_option', {
    sessionId, configId: 'model', value: 'plain'
  })
  assert.equal(values(choice.result).model, 'plain')
})
