const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const path = require('node:path')
const { test } = require('node:test')
const { fixture, promptParams } = require('./harness/client.cjs')

async function usage({ env, home }, ...extra) {
  const bin = path.resolve(__dirname, '../packages/agy/dist/cli.js')
  const child = spawn(bin, ['usage', ...extra], { env, cwd: home, timeout: 8000 })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk })
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk })
  const [status] = await once(child, 'close')
  return { status, stdout, stderr }
}

test('usage reads quota directly without a session, ACP handshake or stdin EOF', async t => {
  const f = await fixture(t)
  f.env.TZ = 'Asia/Shanghai'
  const { status, stdout, stderr } = await usage(f)
  assert.equal(status, 0, stderr)
  assert.equal(stderr, '')
  assert.ok(stdout.startsWith('### Quota\n\n- **Gemini Models**\n'))
  assert.ok(stdout.includes('Weekly Limit Remaining: 95% (resets 2026-12-27 08:29 CST)'))
  assert.ok(stdout.includes('Five Hour Limit Remaining: 78% (resets 2026-12-20 13:13 CST)'))
  assert.ok(!stdout.includes(f.server.token))
  assert.deepEqual(f.invocations(), [])
  assert.deepEqual(f.server.calls.map(c => c.method), [
    'GetServerConfiguration', 'RetrieveUserQuotaSummary'
  ])

  const a = f.client()
  const { sessionId } = await a.open()
  a.request(7, 'session/prompt', promptParams(sessionId, '/usage'))
  const { seen } = await a.readUntil(m => m.id === 7)
  const text = frames => frames.map(m => m.params?.update?.content?.text).join('')
  assert.ok(text(seen).endsWith(stdout))
  assert.match(text(seen), /gemini-4-neon/)
  assert.ok(text(seen).includes(f.home))
  a.request(8, 'session/prompt', promptParams(sessionId, '/status'))
  assert.equal(text((await a.readUntil(m => m.id === 8)).seen), text(seen))
  assert.ok(!f.server.calls.some(c => c.method === 'SendUserCascadeMessage'))
  const queries = f.server.calls.filter(c => c.method === 'RetrieveUserQuotaSummary')
  assert.equal(queries.length, 3)
  for (const query of queries) assert.deepEqual(query.body, { forceRefresh: true })
})

test('usage rejects extra arguments, failed RPCs and empty quota without output', async t => {
  const f = await fixture(t)
  const invalid = await usage(f, '--force')
  assert.equal(invalid.status, 1)
  assert.equal(invalid.stdout, '')
  assert.equal(f.server.calls.length, 0)
  for (const field of ['quotaFail', 'quotaEmpty']) {
    f.server[field] = true
    const { status, stdout, stderr } = await usage(f)
    assert.equal(status, 1)
    assert.equal(stdout, '')
    assert.match(stderr, /usage/)
    assert.ok(!stderr.includes(f.server.token))
    f.server[field] = false
  }
})

test('usage honors attach-only mode without starting the CLI', async t => {
  const f = await fixture(t, { startServer: false, settings: { sharedServer: 'attach' } })
  const { status, stdout, stderr } = await usage(f)
  assert.equal(status, 1)
  assert.equal(stdout, '')
  assert.match(stderr, /attach/)
  assert.deepEqual(f.invocations(), [])
})

test('usage bounds the entire cold start to five seconds', async t => {
  const f = await fixture(t, { writeDiscovery: false, fakeAgyMode: 'hang-start' })
  const { status, stdout, stderr } = await usage(f)
  assert.equal(status, 1)
  assert.equal(stdout, '')
  assert.match(stderr, /timed out/)
  assert.deepEqual(f.invocations().map(c => c.args), [['remote-control', 'start']])
})

test('turn usage replaces snapshots, deduplicates calls and excludes earlier turns', async t => {
  const { client, server, until } = await fixture(t)
  const a = client()
  const { sessionId } = await a.open()
  const conv = server.conversations.get(sessionId)
  const planner = modelUsage => ({
    type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE',
    plannerResponse: { response: 'ok' },
    metadata: { modelUsage }
  })
  const run = async (id, send) => {
    a.request(id, 'session/prompt', promptParams(sessionId, 'hold'))
    const start = conv.steps.length
    await until(() => conv.steps.length > start)
    send(start + 1)
    const { msg } = await a.readUntil(m => m.id === id)
    return msg.result.usage
  }
  const first = await run(5, i => {
    const call = { messageId: 'call', inputTokens: '10', outputTokens: '1' }
    conv.steps.push(planner(call))
    server.sendStepsUpdate(conv, [i])
    Object.assign(call, { outputTokens: '7', thinkingOutputTokens: '4', cacheReadTokens: '20' })
    conv.steps.push(planner(call), planner({
      responseId: 'b', inputTokens: 3, outputTokens: 5, cacheWriteTokens: 2
    }))
    server.sendStepsUpdate(conv, [i, i + 1, i + 2], { status: 'CASCADE_RUN_STATUS_IDLE' })
  })
  assert.deepEqual(first, { inputTokens: 13, outputTokens: 12, cachedReadTokens: 20,
    cachedWriteTokens: 2, thoughtTokens: 4, totalTokens: 47 })
  const second = await run(6, i => {
    conv.steps.push(planner({ inputTokens: 2, outputTokens: 3 }))
    server.sendStepsUpdate(conv, [1, i], { status: 'CASCADE_RUN_STATUS_IDLE' })
  })
  assert.equal(second.totalTokens, 5)
  assert.equal(second.thoughtTokens, undefined)
  const missing = await run(7, () => {
    server.sendStepsUpdate(conv, [], { status: 'CASCADE_RUN_STATUS_IDLE' })
  })
  assert.equal(missing, undefined)
})
