const { test } = require('node:test')
const assert = require('node:assert/strict')
const { fixture, prompt } = require('./harness/cursor.cjs')

async function running(t) {
  const f = await fixture(t)
  const a = await f.open()
  const { sessionId } = a
  const first = a.call('session/prompt', prompt(sessionId, 'first'))
  await a.wait(() => f.requests('SendAction').length === 1)
  f.delta({ textDelta: { text: 'reply' } })
  await a.wait(() => a.updates().some(u => u.content?.text === 'reply'))

  const ids = []
  f.handlers.SendAction = ({ action }) => {
    ids.push(action.injectContextAction.injectionId)
    return { turnId: 'turn', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_STEERED' }
  }
  const steer = text => a.call('_session/steering', {
    ...prompt(sessionId, text), _meta: { steering: { idleBehavior: 'promptRequired' } }
  })
  const receipt = (injectionId, state) => {
    f.delta({ contextInjectionState: { injectionId, state: { [state]: {} } } })
  }
  return { f, a, first, ids, steer, receipt }
}

test('a late steer requests ordinary submission only after the original prompt ends', async t => {
  const { f, a, first, ids, steer, receipt } = await running(t)
  const follow = steer('follow')
  await a.wait(() => ids.length === 1)
  receipt(ids[0], 'queuedForNextTurn')
  f.settle()
  const end = await first
  const reply = await follow
  assert.equal(end.result.stopReason, 'end_turn')
  assert.equal(reply.result.outcome, 'promptRequired')
  assert.ok(a.frames.indexOf(end) < a.frames.indexOf(reply))
  assert.equal(f.requests('SendAction').length, 2)
  assert.equal(f.requests('InterruptTurn').length, 0)

  // Agent Shell submits the original content when idle and asked for a prompt.
  f.handlers.SendAction = () => {
    f.event({ turnStarted: { turnId: 'next' } })
    return { turnId: 'next', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE' }
  }
  const resend = a.call('session/prompt', prompt(a.sessionId, 'follow'))
  await a.wait(() => f.requests('SendAction').length === 3)
  const { action } = f.requests('SendAction')[2].params
  assert.equal(action.userMessageAction.userMessage.text, 'follow')
  f.delta({ textDelta: { text: 'continued' } })
  f.settle('next')
  assert.equal((await resend).result.stopReason, 'end_turn')
  assert.equal(a.updates().filter(u => u.content?.text === 'continued').length, 1)
})

test('a turn already queued by Cursor needs no resubmission', async t => {
  const { f, first, steer } = await running(t)
  f.handlers.SendAction = () => ({
    turnId: 'next', deliveredAs: 'AGENT_HOST_SEND_DELIVERY_QUEUE'
  })
  assert.equal((await steer('follow')).result.outcome, 'startedNewTurn')
  f.settle()
  assert.equal((await first).result.stopReason, 'end_turn')
  assert.equal(f.requests('SendAction').length, 2)
})

test('steering ignores unrelated and provisional receipts', async t => {
  const { f, a, first, ids, steer, receipt } = await running(t)
  const one = steer('one')
  await a.wait(() => ids.length === 1)
  receipt(ids[0], 'queued')
  receipt('other', 'delivered')
  f.delta({ textDelta: { text: 'working' } })
  await a.wait(() => a.updates().some(u => u.content?.text === 'working'))
  const two = steer('two')
  await a.wait(() => ids.length === 2)
  receipt(ids[1], 'delivered')
  assert.equal((await two).result.outcome, 'injected')
  receipt(ids[0], 'rejected')
  assert.equal((await one).result.outcome, 'failed')
  f.settle()
  assert.equal((await first).result.stopReason, 'end_turn')
  assert.equal(f.requests('SendAction').length, 3)
})

test('interruption, missing receipts and disconnect never trigger a resend', async t => {
  for (const reason of ['interrupted', 'missing', 'failed', 'closed']) {
    const { f, a, first, ids, steer, receipt } = await running(t)
    const pending = steer('follow')
    await a.wait(() => ids.length === 1)
    if (reason !== 'missing') receipt(ids[0], 'queuedForNextTurn')
    if (reason === 'closed') await a.call('session/close', { sessionId: a.sessionId })
    else if (reason === 'interrupted') {
      await a.call('session/cancel', { sessionId: a.sessionId })
      f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_INTERRUPTED' })
    } else if (reason === 'failed') {
      f.settle('turn', { outcome: 'AGENT_HOST_TURN_OUTCOME_FAILED' })
    } else f.settle()
    await first
    const reply = await pending
    if (reason === 'closed') assert.ok(reply.error)
    else assert.equal(reply.result.outcome, 'failed')
    assert.equal(f.requests('SendAction').length, 2)
  }
})
