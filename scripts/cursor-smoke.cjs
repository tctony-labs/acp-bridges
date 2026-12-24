// Opt-in live check. Only the two sessions created here are changed.
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { client } = require('../tests/harness/cursor-client.cjs')

test('real cursor-agent leader is reused across ACP processes', async t => {
  const bin = 'packages/cursor/dist/cli.js'
  // The tunnel can finish connecting between opens. Compare only host and leader identity.
  const status = () => execFileSync(bin, ['daemon', 'status'], { encoding: 'utf8' }).split('\n')[0]
  const cwd = process.cwd()
  const open = async label => {
    const start = Date.now()
    const acp = client(t, process.env, bin)
    assert.equal((await acp.init()).result.protocolVersion, 1)
    const initialized = Date.now()
    const response = await acp.call('session/new', { cwd }, 60000)
    assert.ok(response.result, response.error?.message)
    const sessionId = response.result.sessionId
    t.diagnostic(label + ' initialize ' + (initialized - start) +
      ' ms, session/new ' + (Date.now() - initialized) + ' ms')
    await acp.call('session/set_title', { sessionId, title: 'cursor-acp smoke ' + label })
    return { acp, sessionId }
  }
  const cold = status().startsWith('stopped')
  const a = await open(cold ? 'cold' : 'first')
  const running = status()
  assert.match(running, /^running .*leader /)
  const b = await open('warm')
  assert.equal(status(), running)
  const start = Date.now()
  const { sessionId } = a
  const result = await b.acp.call('session/resume', { cwd, sessionId })
  assert.ok(result.result, result.error?.message)
  t.diagnostic('session/resume ' + (Date.now() - start) + ' ms')
  for (const { sessionId } of [a, b]) {
    const archived = await a.acp.call('session/delete', { sessionId })
    assert.ok(archived.result, archived.error?.message)
  }
  for (const { acp } of [a, b]) {
    assert.ok(!acp.stderr().includes('rule refresh failed'), 'workspace rule refresh failed')
  }
})
