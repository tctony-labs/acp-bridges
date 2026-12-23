const assert = require('node:assert/strict')
const { test } = require('node:test')
const { pathToFileURL } = require('node:url')
const { fixture, promptParams } = require('./harness/client.cjs')

const sent = server => server.calls.filter(c => c.method === 'SendUserCascadeMessage')
const commands = m => m.params?.update?.availableCommands?.map(c => c.name)
const response = frames => frames.map(m => m.params?.update?.content?.text).join('')

async function call(a, id, method, params) {
  a.request(id, method, params)
  return a.readUntil(m => m.id === id)
}

test('load and resume restore the last model and level, including CLI planModel', async t => {
  const { server, client, home } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  await call(a, 4, 'session/set_model', { sessionId, modelId: 'gemini-4-hydrogen-medium' })
  await call(a, 5, 'session/prompt', promptParams(sessionId, 'first'))
  const conv = server.conversations.get(sessionId)
  for (const method of ['session/load', 'session/resume']) {
    const b = client()
    await b.handshake()
    const { msg, seen } = await call(b, 6, method, { sessionId, cwd: '/another' })
    const values = msg.result.configOptions.map(o => o.currentValue)
    assert.deepEqual(values.slice(0, 2), ['gemini-4-hydrogen', 'medium'])
    if (method === 'session/resume') assert.equal(response(seen), '')
    const query = server.calls.filter(c => c.method === 'GetSlashCommands').at(-1).body
    assert.deepEqual(query.workspaceUris, [pathToFileURL(home).href])
    await call(b, 7, 'session/prompt', promptParams(sessionId, 'next'))
    const config = sent(server).at(-1).body.cascadeConfig.plannerConfig
    assert.equal(config.requestedModel.model, 'MODEL_PLACEHOLDER_M526')
    conv.steps.at(-2).userInput.userConfig.plannerConfig = { planModel: 'MODEL_PLACEHOLDER_M526' }
  }
  conv.steps.at(-2).userInput.userConfig.plannerConfig = { planModel: 'obsolete' }
  const { msg } = await call(a, 8, 'session/resume', { sessionId })
  assert.equal(msg.result.configOptions[0].currentValue, 'gemini-4-neon')
})

test('/skills refreshes completions and skill prompts preserve text and history', async t => {
  const opts = {}
  const { server, client } = await fixture(t, { server: opts })
  const a = client()
  const { sessionId } = await a.open()
  assert.ok(commands(await a.read()).includes('$triage'))
  opts.skills = ['review']
  const refresh = await call(a, 4, 'session/prompt', promptParams(sessionId, '/skills'))
  assert.deepEqual(commands(refresh.seen.find(commands)),
    ['usage', 'status', 'mcp', 'rename', 'skills', 'compact', '$review'])
  assert.match(response(refresh.seen), /\/\$review/)
  assert.equal(sent(server).length, 0)
  opts.failCommands = true
  const failed = await call(a, 9, 'session/prompt', promptParams(sessionId, '/skills'))
  assert.ok(failed.msg.error)
  assert.equal(failed.seen.find(commands), undefined)
  opts.failCommands = false
  const text = '/$review check this'
  const prompt = promptParams(sessionId, text)
  prompt.prompt.push({ type: 'text', text: ' carefully' })
  await call(a, 5, 'session/prompt', prompt)
  const items = sent(server)[0].body.items
  assert.deepEqual(items[0].item.slashCommand.info, {
    name: 'review', type: 'SLASH_COMMAND_TYPE_SKILL',
    definitionPath: '/skills/review/SKILL.md', modelFacingText: 'Read /skills/review/SKILL.md'
  })
  assert.deepEqual(items.slice(1), [{ text: ' check this' }, { text: ' carefully' }])
  const history = await call(a, 6, 'session/load', { sessionId })
  assert.ok(history.seen.some(m => m.params?.update?.content?.text === text + ' carefully'))
  for (const value of ['/review', '/$review/path', '/$triage', 'use /$review', '/compact/file']) {
    await call(a, 7, 'session/prompt', promptParams(sessionId, value))
    assert.deepEqual(sent(server).at(-1).body.items, [{ text: value }])
  }
  const block = { type: 'resource', resource: { text: '/$review' } }
  await call(a, 8, 'session/prompt', { sessionId, prompt: [block] })
  assert.deepEqual(sent(server).at(-1).body.items, [{ text: '/$review' }])
})

test('missing commands leave /usage usable and never send /compact as text', async t => {
  const opts = { failCommands: true }
  const { client, server } = await fixture(t, { server: opts })
  const a = client()
  const { sessionId } = await a.open()
  assert.deepEqual(commands(await a.read()), ['usage', 'status', 'mcp', 'rename', 'skills'])
  for (const text of ['/compact', '/skills']) {
    const { msg } = await call(a, 4, 'session/prompt', promptParams(sessionId, text))
    assert.ok(msg.error)
  }
  const usage = await call(a, 5, 'session/prompt', promptParams(sessionId, '/usage'))
  assert.equal(usage.msg.result.stopReason, 'end_turn')
  assert.equal(sent(server).length, 0)
})

test('/compact waits for a checkpoint and handles errors and cancellation', async t => {
  const opts = {}
  const { server, client, until } = await fixture(t, { server: opts })
  const a = client()
  const { sessionId } = await a.open()
  const params = promptParams(sessionId, '/compact')
  const mixed = [...params.prompt, { type: 'image', mimeType: 'image/png', data: 'YWJj' }]
  const invalid = await call(a, 7, 'session/prompt', { sessionId, prompt: mixed })
  assert.equal(invalid.msg.error.code, -32602)
  assert.equal(sent(server).length, 0)
  const { msg, seen } = await call(a, 4, 'session/prompt', params)
  assert.deepEqual(sent(server)[0].body.items, [{ item: { slashCommand: { info: {
    name: 'compact', type: 'SLASH_COMMAND_TYPE_SYSTEM', icon: 'collapse_all'
  } } } }])
  assert.equal(msg.result.stopReason, 'end_turn')
  assert.match(response(seen), /compacted/i)
  opts.compact = 'error'
  assert.match((await call(a, 5, 'session/prompt', params)).msg.error.message, /compact/i)
  opts.compact = 'hold'
  a.request(6, 'session/prompt', params)
  await until(() => sent(server).length === 3)
  a.send({ method: 'session/cancel', params: { sessionId } })
  const cancelled = await a.readUntil(m => m.id === 6)
  assert.equal(cancelled.msg.result.stopReason, 'cancelled')
  assert.doesNotMatch(response(cancelled.seen), /compacted/i)
})

test('/mcp queries only, reconnect refreshes and waits for state without exposing config', async t => {
  const opts = { mcpLoading: true }
  const { server, client } = await fixture(t, { server: opts })
  const a = client()
  const { sessionId } = await a.open()
  const run = (id, text) => call(a, id, 'session/prompt', promptParams(sessionId, text))
  assert.match(response((await run(4, '/mcp')).seen), /demo.*error/)
  assert.equal((await run(5, '/mcp other')).msg.error.code, -32602)
  assert.ok(!server.calls.some(c => c.method === 'RefreshMcpServers'))
  const refreshed = await run(6, '/mcp reconnect')
  assert.match(response(refreshed.seen), /demo.*ready/)
  assert.equal(server.calls.filter(c => c.method === 'GetMcpServerStates').length, 3)
  assert.equal(server.calls.filter(c => c.method === 'RefreshMcpServers').length, 1)
  opts.failMcp = true
  const failed = await run(7, '/mcp reconnect')
  assert.ok(failed.msg.error)
  assert.doesNotMatch(JSON.stringify([refreshed, failed]) + a.stderr, /private detail/)
  assert.equal(sent(server).length, 0)
})
