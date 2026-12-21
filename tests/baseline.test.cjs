const { test } = require('node:test')
const assert = require('node:assert/strict')
const { baseline, compare } = require('./harness/compare.cjs')

test('rejects missing, reordered, changed and duplicated frames', () => {
  compare(structuredClone(baseline))
  const altered = structuredClone(baseline)
  altered[1].receive.error.code = -1
  assert.throws(() => compare(altered))
  assert.throws(() => compare(baseline.slice(1)))
  assert.throws(() => compare([...baseline].reverse()))
  assert.throws(() => compare([...baseline, baseline.at(-1)]))
})

test('only the three parallel metadata requests can arrive in any order', () => {
  const frames = structuredClone(baseline)
  const index = frames.findIndex(f => f.rpc?.method === 'GetAvailableModels')
  const group = frames.slice(index, index + 3)
  frames.splice(index, 3, group[2], group[0], group[1])
  compare(frames)
  frames[index] = group[1]
  assert.throws(() => compare(frames))
  frames.splice(index - 1, 4, ...group, baseline[index - 1])
  assert.throws(() => compare(frames))
})

test('native 1.6.1 negotiates v1 and advertises additional standalone capabilities', () => {
  const native = require('./fixtures/agy-native.json')
  const standalone = native.response.result
  const shared = baseline.find(f => f.receive?.result?.agentInfo).receive.result
  assert.deepEqual(native.versionsRequested, [1, 2])
  assert.equal(standalone.protocolVersion, shared.protocolVersion)
  assert.equal(standalone.agentInfo.version, shared.agentInfo.version)
  const caps = standalone.agentCapabilities
  assert.equal(caps.promptCapabilities.audio, true)
  assert.equal(caps.mcpCapabilities.http, true)
  assert.deepEqual(caps.sessionCapabilities.additionalDirectories, {})
  assert.deepEqual(standalone.authMethods.map(a => a.id), [
    'oauth-personal', 'gemini-api-key', 'agent-platform'
  ])
  assert.deepEqual(shared.authMethods.map(a => a.id), ['oauth-personal'])
})
