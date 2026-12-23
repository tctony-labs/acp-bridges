const { spawn } = require('node:child_process')
const { once } = require('node:events')
const { createInterface } = require('node:readline')
const path = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')

function client(t, env, bin = path.resolve('packages/cursor/dist/cli.js')) {
  const child = spawn(bin, [], { env })
  const done = once(child, 'close')
  t.after(async () => {
    child.stdin.end()
    if (child.exitCode == null) child.kill()
    await done
  })
  const frames = []
  let stderr = ''
  child.stderr.on('data', chunk => { stderr += chunk })
  createInterface({ input: child.stdout }).on('line', line => frames.push(JSON.parse(line)))
  const send = msg => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n')
  const wait = async (condition, timeout = 15000) => {
    const start = Date.now()
    while (!condition()) {
      if (child.exitCode != null || Date.now() - start >= timeout) {
        throw new Error('Timed out waiting for cursor-acp')
      }
      await delay(4)
    }
    return condition()
  }
  let seq = 100
  function call(method, params = {}, timeout) {
    const id = ++seq
    send({ id, method, params })
    return wait(() => frames.find(m => !m.method && m.id === id), timeout)
  }
  function init(protocolVersion = 1) {
    const caps = { elicitation: { form: {} }, session: { push: {} } }
    return call('initialize', { protocolVersion, clientInfo: { name: 'agent-shell' },
      ...(protocolVersion === 1 ? { clientCapabilities: caps } : { capabilities: caps }) })
  }
  const updates = () => frames.filter(f => f.method === 'session/update').map(f => f.params.update)
  return { child, done, frames, send, call, wait, init, updates, stderr: () => stderr }
}

module.exports = { client }
