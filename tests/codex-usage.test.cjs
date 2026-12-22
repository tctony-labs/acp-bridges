const assert = require('node:assert/strict')
const { test } = require('node:test')
const { fixture, initialize, threadId } = require('./harness/codex.cjs')

const method = 'account/rateLimits/read'
const env = { TZ: 'Asia/Shanghai' }
const limits = {
  rateLimits: { primary: { usedPercent: 99 } },
  rateLimitsByLimitId: {
    codex: {
      limitName: 'Codex',
      primary: { usedPercent: 25, windowDurationMins: 300, resetsAt: 1797743580 },
      secondary: { usedPercent: 0, windowDurationMins: 10080, resetsAt: 1798331340 }
    },
    other: { primary: { usedPercent: 100, windowDurationMins: 30, resetsAt: null } }
  }
}
const expected = [
  'Codex (5h): 75% left (resets 2026-12-20 13:13 CST)',
  'Codex (7d): 100% left (resets 2026-12-27 08:29 CST)',
  'other (30 min): 0% left'
]

test('usage reads default provider limits without a session, ACP or stdin EOF', async t => {
  const a = await fixture(t, { args: ['usage'], env })
  a.results[method] = limits
  assert.equal((await a.done)[0], 0, a.stderr())
  assert.equal(a.stderr(), '')
  assert.equal(a.stdout(), expected.join('\n') + '\n')
  assert.deepEqual(a.backend.map(f => f.method), ['initialize', method])
  assert.equal(a.backend[1].params.threadId, undefined)
})

test('/status shows local resets for the session provider without a model turn', async t => {
  const a = await fixture(t, { env })
  await a.request('initialize', initialize(1))
  await a.request('session/new', { cwd: a.home })
  async function status(result) {
    a.results[method] = result
    const prompt = [{ type: 'text', text: '/status' }]
    const reply = await a.request('session/prompt', { sessionId: threadId, prompt })
    assert.equal(reply.result.stopReason, 'end_turn')
    return a.frames.findLast(f => f.params?.update?.content).params.update.content.text
  }
  assert.ok((await status(limits)).endsWith(expected.join('  \n')))
  const fallback = await status({ rateLimits: {
    primary: { usedPercent: 60, resetsAt: 'invalid' }, secondary: { usedPercent: null }
  } })
  assert.match(fallback, /Limit: 40% left$/)
  assert.doesNotMatch(fallback, /resets|100%|NaN/)
  assert.match(await status({}), /Model: gpt-5/)
  assert.equal(a.backend.find(f => f.method === method).params.threadId, threadId)
  assert.ok(!a.backend.some(f => f.method === 'turn/start'))
})

test('usage rejects extra arguments, empty limits and RPC errors without leaking data', async t => {
  for (const [args, result] of [
    [['usage', '--extra'], limits],
    [['usage'], {}],
    [['usage'], { rateLimits: { primary: { usedPercent: null } } }],
    [['usage'], ({ id }, rpc) => rpc({ id, error: { message: 'private-value' } })]
  ]) {
    const a = await fixture(t, { args })
    a.results[method] = result
    assert.equal((await a.done)[0], 1)
    assert.equal(a.stdout(), '')
    assert.match(a.stderr(), /usage/)
    assert.doesNotMatch(a.stderr(), /private-value/)
    if (args.length > 1) assert.deepEqual(a.backend, [])
  }
})

test('usage times out when the server does not respond', async t => {
  const a = await fixture(t, { args: ['usage'] })
  a.results[method] = () => {}
  assert.equal((await a.done)[0], 1)
  assert.equal(a.stdout(), '')
  assert.match(a.stderr(), /timed out/)
})
