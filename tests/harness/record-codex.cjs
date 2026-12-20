const assert = require('node:assert/strict')
const { createHash } = require('node:crypto')
const fs = require('node:fs')
const { fixture, initialize, threadId, turn, ended, user, agent } = require('./codex.cjs')

// Explicit opt-in only. The reference executable sees a temporary HOME and a fake CLI.
async function record(t, original, version) {
  const sha256 = createHash('sha256').update(fs.readFileSync(original)).digest('hex')
  assert.equal(sha256, 'a1c465ed2667750c1edf30dd459889bb975f7e011a48ea5f64463687ffe4a23b')
  const a = await fixture(t, { original })
  await a.request('initialize', initialize(version))
  await a.wait(() => a.frames.some(f => f.method === 'auth/status_update'))
  await a.request('no/such')
  await a.request('auth/status')
  await a.request('session/new', { cwd: a.home, mcpServers: [] })
  if (version === 1) {
    await a.wait(() => a.frames.some(f => f.params?.update?.availableCommands))
  }
  await a.request('session/list', { cwd: a.home })
  a.notify('turn/started', { turn })
  for (const item of [user, agent]) {
    a.notify('item/started', { item })
    a.notify('item/completed', { item })
  }
  a.notify('turn/completed', { turn: ended })
  await a.wait(() => a.frames.some(f => f.params?.update?.content?.text === 'Reply'))
  if (version === 2) await a.wait(() => a.frames.some(f => f.params?.update?.state === 'idle'))
  const sample = JSON.stringify({ sha256, frames: a.frames }, null, 2).replaceAll(a.home, '/work')
  assert.doesNotMatch(sample, /\/Users\/|\/tmp\/|Bearer |sk-[a-zA-Z0-9]{10}/)
  fs.writeFileSync('tests/fixtures/codex-v' + version + '.json', sample + '\n')
}

if (require.main === module) {
  for (const version of [1, 2]) {
    require('node:test')('record v' + version, t => record(t, process.argv[2], version))
  }
}
