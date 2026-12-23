const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFile } = require('node:child_process')
const { promisify } = require('node:util')
const {
  existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync
} = require('node:fs')
const { fixture } = require('./harness/cursor.cjs')
const { join } = require('node:path')

const run = promisify(execFile)
const bin = 'packages/cursor/dist/cli.js'

test('status is passive, cold launch uses one explicit leader and fails safely', async t => {
  const home = mkdtempSync('/tmp/cursor-cold-')
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const env = {
    HOME: home, GROK_HOME: home, PATH: home + ':' + process.env.PATH,
    CMUX_SURFACE_ID: 's1', CMUXD_SOCKET: 's2', GHOSTTY_RESOURCES_DIR: 'g1',
    INSIDE_EMACS: 'agent-shell'
  }
  const marker = join(home, 'launch')
  const leader = join(home, 'agent-host', 'cursor-acp.sock')
  const lock = join(home, 'agent-host', 'cursor-acp.lock')
  const script = [
    '#!/bin/sh',
    'printf "%s\\n" "$@" > "$GROK_HOME/launch"',
    'echo "$GROK_AGENT_HOST_SESSION_TITLER" >> "$GROK_HOME/launch"',
    'printf "%s|%s|%s|%s\\n" "$CMUX_SURFACE_ID" "$CMUXD_SOCKET"' +
      ' "$GHOSTTY_RESOURCES_DIR" "$INSIDE_EMACS" >> "$GROK_HOME/launch"',
    'echo "private-error" >&2',
    'exit 1'
  ]
  writeFileSync(join(home, 'cursor-agent'), script.join('\n'), { mode: 0o700 })
  mkdirSync(join(home, 'agent-host'), { mode: 0o700 })
  writeFileSync(lock, '999999')
  assert.match((await run(bin, ['daemon', 'status'], { env })).stdout, /stopped/)
  assert.match((await run(bin, ['daemon', 'stop'], { env, timeout: 3000 })).stdout, /stopped/)
  assert.ok(!existsSync(marker))
  await assert.rejects(run(bin, ['deamon', 'status'], { env }), { code: 1 })
  await assert.rejects(run(bin, ['daemon', 'start'], { env, timeout: 4000 }), error => {
    assert.equal(error.code, 1)
    assert.doesNotMatch(error.stderr, /private-error/)
    return true
  })
  assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n'), [
    'agent', 'leader', '--no-exit-on-disconnect', '--relay-on-demand', '--leader-socket', leader,
    'daemon', '|||'
  ])
  rmSync(marker)
  mkdirSync(leader)
  await assert.rejects(run(bin, ['daemon', 'stop'], { env, timeout: 3000 }), /leader/)
  assert.ok(!existsSync(marker))
})

test('usage CLI, daemon status and refusal to stop live work', async t => {
  const { env, handlers, requests } = await fixture(t)
  const cli = (...args) => run(bin, args, { env })
  assert.match((await cli('daemon', 'status')).stdout, /running.*cursor-acp.sock.daemon/)
  assert.equal(requests('UpdateDaemonAuth').length, 0)
  handlers.ShutdownDaemon = () => ({ code: 'failed_precondition', message: 'fake-secret' })
  await assert.rejects(cli('daemon', 'restart'), e => e.stdout === '' && !/secret/.test(e.stderr))
  assert.equal(requests('ShutdownDaemon')[0].params.onlyIfNoRunningWork, true)
  const usage = await cli('usage')
  assert.match(usage.stdout, /75% remaining, resets .+/)
  assert.equal((await cli('status')).stdout, usage.stdout)
  handlers.GetAccountUsage = () => ({})
  await assert.rejects(cli('usage'), e => e.stdout === '' && e.code === 1)
  await assert.rejects(cli('status'), e => e.stdout === '' && e.code === 1)
  handlers.GetAccountUsage = () => 'bad-gateway'
  await assert.rejects(cli('usage'), e => e.stdout === '' &&
    /agent-host GetAccountUsage failed/.test(e.stderr))
  assert.equal(requests('CreateSession').length, 0)
})

test('usage only shows applicable on-demand charges', async t => {
  const { env, handlers } = await fixture(t)
  const onDemand = { mode: 'MODE_DISABLED', usedCents: '0' }
  handlers.GetAccountUsage = () => ({ summary: { included: { usedPercent: 0 }, onDemand } })
  const usage = async () => (await run(bin, ['usage'], { env })).stdout
  assert.equal(await usage(), 'included: 100% remaining\n')
  onDemand.mode = 'MODE_UNSPECIFIED'
  assert.equal(await usage(), 'included: 100% remaining\n')
  Object.assign(onDemand, { mode: 'MODE_FIXED', usedCents: '250', limitCents: '2000' })
  assert.match(await usage(), /On demand: \$2.50 \/ \$20.00/)
})
