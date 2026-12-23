const { test } = require('node:test')
const assert = require('node:assert/strict')
const { execFile, spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const { promisify } = require('node:util')
const { fixture } = require('./harness/cursor.cjs')

const cli = path.resolve('packages/cursor/dist/cli.js')
const fake = `#!/usr/bin/env python3
import fcntl, os, sys, time
from pathlib import Path

root = Path(os.environ['GROK_HOME']) / 'agent-host'
if sys.argv[1:3] == ['agent', 'leader']:
    (root / 'offline').rename(root / 'cursor-acp.sock.daemon')
    time.sleep(1)
    sys.exit(0)
if 'external' not in sys.argv:
    assert os.isatty(0) and os.isatty(1)
    assert '--leader' in sys.argv and '--fullscreen' in sys.argv
    assert sys.argv[sys.argv.index('--leader-socket') + 1] == str(root / 'cursor-acp.sock')
    assert 'CMUX_SURFACE_ID' not in os.environ and 'INSIDE_EMACS' not in os.environ
    assert (root / 'cursor-acp.sock.daemon').is_socket()
    print('private terminal content', flush=True)
    if os.getenv('FAIL_REMOTE'):
        sys.exit(3)
lock = (root / 'remote-control-tunnel.lock').open('a')
fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
with (root / 'launches').open('a') as out:
    print(os.getpid(), file=out)
while True:
    time.sleep(0.2)
`

async function remoteFixture(t) {
  const f = await fixture(t)
  const dir = path.join(f.home, 'agent-host')
  const file = name => path.join(dir, name)
  const record = file('remote-control.json')
  const paused = file('remote-control-paused.json')
  const pid = file('cursor-acp-remote.pid')
  fs.writeFileSync(path.join(f.home, 'cursor-agent'), fake, { mode: 0o700 })
  Object.assign(f.env, { PATH: f.home + ':' + process.env.PATH,
    INSIDE_EMACS: 'agent-shell', CMUX_SURFACE_ID: 'test' })
  const run = (...args) => promisify(execFile)(cli, args, { env: f.env, timeout: 12000 })
  const enroll = () => fs.writeFileSync(record, 'private registration', { mode: 0o600 })
  const launches = () => fs.existsSync(file('launches'))
    ? fs.readFileSync(file('launches'), 'utf8').trim().split('\n').map(Number) : []
  return { ...f, file, record, paused, pid, run, enroll, launches }
}

test('remote status is passive and unpaired machines never register automatically', async t => {
  const { run, launches, record, paused, requests } = await remoteFixture(t)
  assert.match((await run('remote', 'status')).stdout, /not enrolled/)
  await assert.rejects(run('remote', 'start'), e => e.code === 1 && e.stderr.includes('/remote'))
  assert.equal(requests('GetDaemonInfo').length, 0)
  await run('daemon', 'start')
  assert.equal(fs.existsSync(record) || fs.existsSync(paused), false)
  assert.deepEqual(launches(), [])
  await assert.rejects(run('remote', 'status', 'extra'), { code: 1 })
})

test('concurrent starts share one PTY, manual pause survives daemon start, restart replaces it',
  async t => {
    const { run, enroll, file, launches, pid, record, paused, handlers } = await remoteFixture(t)
    enroll()
    const inode = fs.statSync(record).ino
    fs.writeFileSync(file('remote-control-name'), 'Test Mac\n')
    fs.writeFileSync(pid, String(process.pid))
    fs.writeFileSync(file('remote-control-tunnel.lock'), '')
    assert.match((await run('daemon', 'status')).stdout, /remote: stopped.*Test Mac/)
    assert.deepEqual(launches(), [])
    await Promise.all([run('daemon', 'start'), run('remote', 'start')])
    assert.equal(launches().length, 1)
    const [first] = launches()
    assert.match((await run('remote', 'status')).stdout, new RegExp('running.*' + first))
    handlers.ShutdownDaemon = () => ({ shutdownScheduled: false })
    await assert.rejects(run('daemon', 'stop'), { code: 1 })
    assert.equal(process.kill(first, 0), true)
    await run('remote', 'restart')
    assert.equal(launches().length, 2)
    assert.throws(() => process.kill(first, 0), { code: 'ESRCH' })
    await run('remote', 'stop')
    assert.equal(fs.statSync(paused).ino, inode)
    assert.equal(fs.existsSync(record), false)
    assert.match((await run('daemon', 'start')).stdout, /remote: paused/)
    assert.equal(launches().length, 2)
    await run('remote', 'start')
    assert.equal(fs.statSync(record).ino, inode)
    assert.equal(launches().length, 3)
    await run('remote', 'stop')
    assert.ok(!fs.existsSync(pid))
  })

test('ACP opens restore remote, disconnect leaves it up, daemon stop keeps enrollment', async t => {
  const { open, run, enroll, launches, handlers, record, file, pid, disconnect } =
    await remoteFixture(t)
  enroll()
  const a = await open()
  assert.ok(a.sessionId)
  await a.wait(() => launches().length === 1)
  a.child.stdin.end()
  await a.done
  assert.match((await run('remote', 'status')).stdout, /running/)
  handlers.ShutdownDaemon = () => {
    fs.unlinkSync(file('cursor-acp.sock.daemon'))
    setTimeout(disconnect, 40)
    return { shutdownScheduled: true }
  }
  await run('daemon', 'stop')
  assert.ok(fs.existsSync(record))
  assert.ok(!fs.existsSync(pid))
  assert.throws(() => process.kill(launches()[0], 0), { code: 'ESRCH' })
})

test('daemon restart restores the managed tunnel with the same enrollment', async t => {
  const { run, enroll, file, record, handlers, disconnect, launches } = await remoteFixture(t)
  enroll()
  const inode = fs.statSync(record).ino
  await run('daemon', 'start')
  handlers.ShutdownDaemon = () => {
    // Simulate downtime until the replacement leader publishes the RPC socket.
    fs.renameSync(file('cursor-acp.sock.daemon'), file('offline'))
    setTimeout(disconnect, 40)
    return { shutdownScheduled: true }
  }
  assert.match((await run('daemon', 'restart')).stdout, /remote: running .*managed/)
  assert.equal(launches().length, 2)
  assert.throws(() => process.kill(launches()[0], 0), { code: 'ESRCH' })
  assert.equal(fs.statSync(record).ino, inode)
  await run('remote', 'stop')
})

test('external owner is reused and never paused or killed', async t => {
  const { home, env, run, enroll, launches, record } = await remoteFixture(t)
  enroll()
  const external = spawn(path.join(home, 'cursor-agent'), ['external'], { env })
  t.after(() => external.kill())
  for (let i = 0; !launches().length && i < 100; i++) await delay(20)
  assert.equal(launches()[0], external.pid)
  assert.match((await run('remote', 'start')).stdout, /external/)
  await run('daemon', 'start')
  for (const action of ['stop', 'restart']) {
    await assert.rejects(run('remote', action), e => /external/.test(e.stderr))
  }
  assert.equal(launches().length, 1)
  assert.ok(fs.existsSync(record))
  const done = once(external, 'close')
  external.kill()
  await done
})

test('failed remote start does not leak output or block local sessions', async t => {
  const { run, enroll, env, open } = await remoteFixture(t)
  enroll()
  env.FAIL_REMOTE = '1'
  const result = await run('daemon', 'start')
  assert.match(result.stderr, /remote/i)
  assert.doesNotMatch(JSON.stringify(result), /private/)
  await assert.rejects(run('remote', 'start'), e => e.code === 1 && !/private/.test(e.stderr))
  assert.ok((await open()).sessionId)
})
