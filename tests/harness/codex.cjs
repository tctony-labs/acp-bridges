const assert = require('node:assert/strict')
const { spawn } = require('node:child_process')
const { once } = require('node:events')
const fs = require('node:fs')
const http = require('node:http')
const path = require('node:path')
const readline = require('node:readline')
const { WebSocketServer } = require('node:module')
  .createRequire(path.resolve(__dirname, '../../packages/codex/package.json'))('ws')

const threadId = '01995555-3333-7111-a111-777777777777'
const turn = { id: 'turn1', status: 'inProgress', items: [], error: null }
const model = {
  id: 'gpt-5', model: 'gpt-5', displayName: 'GPT-5', isDefault: true,
  supportedReasoningEfforts: [], defaultReasoningEffort: 'medium', inputModalities: ['text']
}
const user = { type: 'userMessage', id: 'input1', content: [{ type: 'text', text: 'Question' }] }
const agent = { type: 'agentMessage', id: 'output1', text: 'Reply' }
const ended = { ...turn, items: [user, agent], status: 'completed' }

function responses(cwd) {
  const thread = {
    id: threadId, cwd, turns: [], status: { type: 'idle' }, modelProvider: 'openai',
    preview: '', createdAt: 1700000000, updatedAt: 1700000000
  }
  const setup = {
    thread, model: model.id, modelProvider: 'openai', cwd, approvalPolicy: 'on-request',
    sandbox: { type: 'workspaceWrite', writableRoots: [] }, reasoningEffort: 'medium'
  }
  const restore = { ...setup, thread: { ...thread, turns: [ended] } }
  return {
    initialize: { userAgent: 'codex/0.179.0', codexHome: cwd, platformOs: 'macos' },
    'account/read': { account: { type: 'chatgpt', planType: 'plus', email: 'a@example.invalid' } },
    'config/read': { config: { model: model.id, profiles: {}, features: {} }, origins: {} },
    'model/list': { data: [model], nextCursor: null },
    'thread/start': setup, 'thread/resume': restore, 'thread/read': restore,
    'thread/list': { data: [thread], nextCursor: null },
    'turn/start': { turn }, 'configRequirements/read': { requirements: null }
  }
}

async function fixture(t, { original, env, args = [], bin } = {}) {
  const home = fs.mkdtempSync('/tmp/acp codex-')
  const dir = path.join(home, 'app-server-control')
  fs.mkdirSync(dir)
  fs.symlinkSync(process.execPath, path.join(home, 'node'))
  const sock = path.join(dir, 'app-server-control.sock')
  const server = http.createServer()
  const ws = new WebSocketServer({ server })
  const results = responses(home)
  const backend = []
  let socket
  const rpc = msg => socket.send(JSON.stringify(msg))
  const notify = (method, data) => rpc({ method, params: { threadId, turnId: turn.id, ...data } })
  ws.on('connection', client => {
    socket = client
    client.on('message', bytes => {
      const frame = JSON.parse(bytes)
      backend.push(frame)
      const { id, method, params } = frame
      if (id === undefined || !method) return
      let result = results[method] ?? { data: [] }
      if (method === 'thread/start' && params.ephemeral) {
        result = { ...result, thread: { ...result.thread, id: 'title' } }
      }
      if (typeof result === 'function') return result(frame, rpc)
      rpc({ id, result })
    })
  })
  server.listen(sock)
  await once(server, 'listening')
  const stub = path.join(home, 'codex')
  fs.writeFileSync(stub, '#!' + process.execPath + '\n' +
    'require(' + JSON.stringify(require.resolve('./codex-relay.cjs')) + ')\n', { mode: 0o700 })
  const child = spawn(original || bin || path.resolve('packages/codex/dist/cli.js'), args, {
    cwd: home, timeout: 18000,
    env: { HOME: home, CODEX_HOME: home, PATH: home, CODEX_PATH: stub, NO_BROWSER: '1', ...env }
  })
  const frames = []
  let stderr = ''
  child.stderr.on('data', data => { stderr += data })
  let stdout = ''
  if (['usage', 'status'].includes(args[0])) {
    child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
  } else {
    const lines = readline.createInterface({ input: child.stdout })
    lines.on('line', line => frames.push(JSON.parse(line)))
  }
  const done = once(child, 'close')
  t.after(async () => {
    child.stdin.end()
    for (const client of ws.clients) client.terminate()
    ws.close()
    server.close()
    if (child.exitCode === null) child.kill()
    await done
    fs.rmSync(home, { recursive: true, force: true })
  })
  async function wait(predicate, timeout = 3500) {
    const start = Date.now()
    while (!predicate()) {
      if (child.exitCode !== null || Date.now() - start > timeout) {
        assert.fail('no expected message: ' + JSON.stringify(frames.at(-1)) + stderr.slice(-400))
      }
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    return predicate()
  }
  const send = frame => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n')
  let next = 100
  function request(method, params = {}) {
    const id = ++next
    send({ id, method, params })
    return wait(() => frames.find(f => f.id === id && !f.method))
  }
  return {
    home, backend, frames, results, rpc, notify, send, request, wait, child, done,
    stdout: () => stdout, stderr: () => stderr, disconnect: () => socket.terminate()
  }
}

function initialize(version) {
  const info = { name: 'agent-shell', version: '1' }
  const capabilities = { elicitation: { form: {} } }
  return version === 2
    ? { protocolVersion: 2, info, capabilities }
    : { protocolVersion: 1, clientInfo: info, clientCapabilities: capabilities }
}

module.exports = { fixture, initialize, threadId, turn, ended, user, agent }
