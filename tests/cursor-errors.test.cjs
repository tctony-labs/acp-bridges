const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, prompt } = require('./harness/cursor.cjs')

const outcome = 'AGENT_HOST_TURN_OUTCOME_FAILED'

test('v1 returns the upstream turn error once, falling back only without text', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const title = 'Model unavailable'
  const detail = 'Select another model.\nTry again later.'
  const cases = [
    [{ error: { title, detail, requestId: 'private-id' }, detail: 'raw' }, title + '\n' + detail],
    [{ error: { title } }, title],
    [{ error: { detail } }, detail],
    [{ error: { title, detail: title } }, title],
    [{ error: { message: 'Rejected' } }, 'Rejected'],
    [{ error: { title: '  ', detail: {} }, detail: 'Upstream timeout' }, 'Upstream timeout'],
    [{ detail: 'Denied for fake-secret' }, 'Denied for [redacted]'],
    [{ error: { kind: 'internal', detail: ' ' } }, 'agent-host turn failed: unknown error'],
    [{}, 'agent-host turn failed: unknown error']
  ]
  for (const [index, [data, message]] of cases.entries()) {
    const done = a.call('session/prompt', prompt(a.sessionId, 'go'))
    await a.wait(() => f.requests('SendAction').length === index + 1)
    f.settle('turn', { outcome, ...data })
    assert.deepEqual((await done).error, { code: -32000, message })
  }
  assert.ok(!a.updates().some(u => u.sessionUpdate === 'agent_message_chunk'))
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-id|fake-secret/)
  assert.doesNotMatch(a.stderr(), /Model unavailable|Upstream timeout/)
})

test('v2 and v1 observers receive the error before the turn ends', async t => {
  const f = await fixture(t)
  const a = await f.open(2)
  const b = f.client()
  await b.init()
  await b.call('session/resume', { sessionId: a.sessionId, cwd: f.home })
  assert.ok((await a.call('session/prompt', prompt(a.sessionId, 'go'))).result.messageId)
  const title = 'Your team has reached its usage limit'
  const detail = 'Contact your administrator.'
  f.settle('turn', { outcome, error: { title, detail } })
  for (const client of [a, b]) {
    const ended = u => client === a ? u.stopReason : u.sessionUpdate === 'session_push_end'
    await client.wait(() => client.updates().some(ended))
    const updates = client.updates()
      .filter(u => ended(u) || u.sessionUpdate === 'agent_message_chunk')
    assert.equal(updates.length, 2)
    assert.equal(updates[0].content.text, title + '\n' + detail)
    assert.ok(ended(updates[1]))
  }
})

test('RPC failures preserve the message but keep credentials and login errors private', async t => {
  const f = await fixture(t)
  const a = await f.open()
  const send = () => a.call('session/prompt', prompt(a.sessionId, 'go'))
  f.handlers.SendAction = () => ({ code: 'failed_precondition', message: 'Locked: fake-secret' })
  assert.deepEqual((await send()).error, { code: -32000, message: 'Locked: [redacted]' })
  f.handlers.SendAction = () => ({ code: 'unavailable', message: ' ' })
  assert.equal((await send()).error.message, 'agent-host SendAction unavailable')
  f.handlers.SendAction = () => ({ code: 'unauthenticated', message: 'private-login' })
  assert.equal((await send()).error.code, -32002)
  f.handlers.UpdateDaemonAuth = () => ({ code: 'internal', message: 'private-login' })
  const b = f.client()
  await b.init()
  const create = await b.call('session/new', { cwd: f.home })
  assert.equal(create.error.message, 'agent-host UpdateDaemonAuth internal')
  assert.doesNotMatch(JSON.stringify(b.frames) + b.stderr(), /private-login|fake-secret/)
  assert.doesNotMatch(JSON.stringify(a.frames) + a.stderr(), /private-login|fake-secret/)
})
