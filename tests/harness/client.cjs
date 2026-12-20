const assert = require('node:assert/strict')
const { spawn, spawnSync } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')
const { createFakeSharedServer } = require('./fake-shared-server.cjs')

const initParams = {
  protocolVersion: 1,
  clientCapabilities: { fs: { readTextFile: true }, elicitation: { form: {} } }
}
const promptParams = (sessionId, text) => ({ sessionId, prompt: [{ type: 'text', text }] })

async function fixture(t, opts = {}) {
  const home = fs.mkdtempSync('/tmp/agy-shared-test-')
  const fakeBin = path.join(home, 'agy')
  fs.copyFileSync(path.join(__dirname, 'fake-agy.cjs'), fakeBin)
  fs.chmodSync(fakeBin, 0o755)

  const server = createFakeSharedServer(home, opts.server)
  if (opts.startServer !== false) {
    await server.start({ writeFile: opts.writeDiscovery !== false })
  }
  if (opts.stageDiscovery && server.port) {
    fs.writeFileSync(path.join(home, 'staged-cli-server.json'), JSON.stringify({
      schemaVersion: 1,
      protocolVersion: 1,
      pid: server.pid,
      port: server.port,
      csrfToken: server.token,
      startedAt: Math.floor(Date.now() / 1000),
      version: '1.6.1',
      mode: 'remote-control'
    }))
  }
  if (opts.settings) {
    const dir = path.join(home, '.gemini', 'antigravity-cli')
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify(opts.settings))
  }

  const env = {
    HOME: home,
    PATH: home + ':' + process.env.PATH,
    FAKE_AGY_MODE: opts.fakeAgyMode || '',
    ...(opts.startTimeoutMs ? { AGY_BRIDGE_START_TIMEOUT_MS: String(opts.startTimeoutMs) } : {})
  }
  const clients = []

  const invocations = () => {
    const file = path.join(home, 'agy-invocations.log')
    if (!fs.existsSync(file)) return []
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map(JSON.parse)
  }

  t.after(async () => {
    for (const child of clients) {
      if (child.exitCode === null && !child.signalCode) child.kill('SIGKILL')
    }
    if (opts.legacy) spawnSync(opts.legacy, ['stop'], { env, timeout: 5000 })
    await server.stop({ removeFile: false })
    fs.rmSync(home, { recursive: true, force: true })
  })

  function client() {
    const bin = opts.bin || opts.legacy || path.resolve(__dirname, '../../packages/agy/dist/cli.js')
    const child = spawn(bin, [], { env, cwd: home })
    child.on('error', error => assert.fail(error.message))
    clients.push(child)
    let stderr = ''
    child.stderr.setEncoding('utf8').on('data', d => { stderr += d })
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]()
    const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
    const request = (id, method, params) => send({ id, method, params })
    const read = async (timeoutMs = 5000) => {
      const next = lines.next()
      const timer = delay(timeoutMs, null, { ref: false }).then(() => {
        throw new Error('Timed out reading ACP line: ' + stderr)
      })
      const { value, done } = await Promise.race([next, timer])
      if (done) throw new Error('ACP client stdout closed')
      return JSON.parse(value)
    }
    const readUntil = async (predicate, timeoutMs = 5000) => {
      const seen = []
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const msg = await read(Math.max(100, deadline - Date.now()))
        seen.push(msg)
        if (predicate(msg)) return { msg, seen }
      }
      assert.fail('Timeout waiting for message; saw: ' + JSON.stringify(seen))
    }
    async function handshake(params = initParams) {
      request(1, 'initialize', params)
      const init = await read()
      if (init.error) return { init }
      request(2, 'authenticate', { methodId: 'oauth-personal' })
      const auth = await read()
      return { init, auth }
    }
    async function open(cwd = home) {
      const { init, auth } = await handshake()
      assert.equal(init.result.protocolVersion, 1)
      assert.deepEqual(auth.result, {})
      request(3, 'session/new', { cwd, mcpServers: [] })
      const { msg } = await readUntil(m => m.id === 3)
      assert.ok(msg.result?.sessionId)
      return { sessionId: msg.result.sessionId, configOptions: msg.result.configOptions }
    }
    return {
      child, send, request, read, readUntil, handshake, open,
      get stderr() { return stderr }
    }
  }

  async function until(predicate, timeoutMs = 4000) {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await delay(20)
    }
    assert.fail('Timeout waiting for condition')
  }

  return { home, env, server, client, invocations, until }
}

module.exports = { fixture, promptParams }
