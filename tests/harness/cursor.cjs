const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const http2 = require('node:http2')
const path = require('node:path')
const readline = require('node:readline')
const { setTimeout: delay } = require('node:timers/promises')

function frame(value, flags = 0) {
  const bytes = Buffer.from(JSON.stringify(value))
  const header = Buffer.alloc(5)
  header[0] = flags
  header.writeUInt32BE(bytes.length, 1)
  return Buffer.concat([header, bytes])
}

async function fixture(t, { bin, offline, loginTimeout } = {}) {
  const home = fs.mkdtempSync('/tmp/acp-cursor-')
  const dir = path.join(home, '.grok/agent-host-daemon')
  fs.mkdirSync(dir, { recursive: true })
  const server = http2.createServer()
  const streams = new Map()
  const calls = []
  const results = {
    GetDaemonInfo: { processPid: process.pid, apiSchemaRevision: '1', localLoopEnabled: true },
    UpdateDaemonAuth: { accepted: true },
    ListModels: { models: [{ modelId: 'test', displayName: 'Test model' }] },
    OpenAgentHostSurfaceChannel: { heartbeat: {} },
    AttachSession: { eventId: '1', conversationState: {} },
    WatchSessionInteractions: { snapshot: {} }
  }
  const emit = (name, ...values) => {
    const stream = streams.get(name)
    for (const value of values) stream.write(frame(value))
  }
  server.on('stream', (stream, headers) => {
    const method = headers[':path'].split('/').at(-1)
    const streaming = headers['content-type'] === 'application/connect+json'
    stream.on('error', () => {})
    const data = []
    stream.on('data', chunk => data.push(chunk))
    stream.on('end', async () => {
      const body = JSON.parse(Buffer.concat(data).subarray(streaming ? 5 : 0))
      calls.push({ method, body })
      const result = results[method] ?? {}
      const reply = typeof result === 'function' ? await result(body) : result
      if (stream.destroyed) return
      stream.respond({ ':status': reply.code ? 400 : 200 })
      if (!streaming || reply.code) return stream.end(JSON.stringify(reply))
      streams.set(method, stream)
      const start = frame(reply)
      stream.write(start.subarray(0, 3))
      stream.write(start.subarray(3))
    })
  })
  async function listen() {
    server.listen(path.join(dir, 'daemon.sock'))
    await once(server, 'listening')
  }
  if (!offline) await listen()

  const log = path.join(home, 'launches')
  const launches = () => fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
  fs.writeFileSync(log, '')
  const auth = path.join(home, '.cursor/auth.json')
  fs.mkdirSync(path.dirname(auth))
  const login = accessToken => fs.writeFileSync(auth, JSON.stringify({
    accessToken, refreshToken: 'private-refresh'
  }), { mode: 0o600 })
  login('initial')
  const loginMode = mode => fs.writeFileSync(path.join(home, 'mode'), mode)
  fs.writeFileSync(path.join(home, 'cursor-agent'), `#!/bin/sh
echo "$AGENT_CLI_CREDENTIAL_STORE $*" >> "$HOME/launches"
mode=$(cat "$HOME/mode" 2>/dev/null)
if test "$1" = models; then
  if test "$mode" = offline; then echo private-detail >&2; exit 1; fi
  echo "Authentication required. private-detail" >&2
  test "$mode" != expired
  exit $?
fi
test "$1" = login && test -z "$NO_OPEN_BROWSER" || exit 1
echo $$ > "$HOME/login-pid"
echo 'https://cursor.com/loginDeepControl?challenge=private-detail&uuid=test&mode=login'
case "$mode" in
  cancel) echo private-detail >&2; exit 1;;
  no-token) exit 0;;
  hang) exec sleep 30;;
  wait) while ! test -f "$HOME/approved"; do sleep 0.02; done;;
esac
echo '{"accessToken":"fresh-login","refreshToken":"private-refresh"}' > "$HOME/.cursor/auth.json"
`, { mode: 0o700 })
  fs.writeFileSync(path.join(home, 'open'), `#!/bin/sh
echo unexpected-open >> "$HOME/launches"
exit 1
`, { mode: 0o700 })
  if (offline) {
    const daemon = path.join(home, 'Applications/Cursor.app/Contents/Resources/app',
      'extensions/cursor-agent-host/dist/agent-host-daemon/dist/bin/daemon.cjs')
    fs.mkdirSync(path.dirname(daemon), { recursive: true })
    fs.writeFileSync(daemon, `
      const fs = require('node:fs')
      fs.appendFileSync(process.env.HOME + '/launches', process.argv.slice(2).join(' ') + '\\n')
    `)
  }
  const env = { HOME: home, PATH: home + ':' + process.env.PATH }
  if (loginTimeout) {
    const preload = path.join(home, 'timeout.cjs')
    fs.writeFileSync(preload, `
      const timeout = AbortSignal.timeout.bind(AbortSignal)
      AbortSignal.timeout = ms => timeout(ms === 120000 ? 350 : ms)
    `)
    env.NODE_OPTIONS = '--require=' + preload
  }
  const child = spawn(bin || path.resolve('packages/cursor/dist/cli.js'), [], { cwd: home, env })
  const frames = []
  const done = once(child, 'close')
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  const lines = readline.createInterface({ input: child.stdout })
  lines.on('line', line => frames.push(JSON.parse(line)))
  t.after(async () => {
    child.stdin.end()
    if (child.exitCode === null) child.kill()
    await done
    server.close()
    fs.rmSync(home, { recursive: true, force: true })
  })
  async function wait(predicate) {
    const start = Date.now()
    while (!predicate()) {
      if (child.exitCode !== null || Date.now() - start > 3500) {
        assert.fail('Cursor timeout: ' + JSON.stringify(frames.at(-1)) + stderr)
      }
      await delay(5)
    }
    return predicate()
  }
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  let next = 100
  const request = (method, params = {}) => {
    const id = ++next
    send({ id, method, params })
    return wait(() => frames.find(f => f.id === id && !f.method))
  }
  async function initialize() {
    const reply = await request('initialize', {
      protocolVersion: 1, clientCapabilities: { elicitation: { form: {} } }
    })
    assert.equal(reply.result?.agentInfo.name, '@tctony/cursor-acp')
    return reply.result
  }
  async function open() {
    await initialize()
    const response = await request('session/new', { cwd: home, mcpServers: [] })
    assert.ok(response.result?.sessionId)
    await wait(() => streams.has('WatchSessionInteractions'))
    return { sessionId: response.result.sessionId }
  }
  return {
    home, calls, results, frames, emit, streams, send, request, wait, open, initialize,
    child, done, stderr: () => stderr, listen, launches, login, auth, loginMode
  }
}

module.exports = { fixture }
