const assert = require('node:assert/strict')
const { fixture, promptParams } = require('./client.cjs')

// Only the local simulator is used. Never accept an endpoint or a real transcript.
async function record(t, legacy) {
  const { client, home, server } = await fixture(t, { legacy })
  const a = client()
  const frames = []
  async function call(id, method, params = {}) {
    frames.push({ send: { id, method, params } })
    a.request(id, method, params)
    const { msg, seen } = await a.readUntil(m => m.id === id && !m.method)
    frames.push(...seen.map(receive => ({ receive })))
    return msg.result
  }

  await call(10, 'session/list')
  await call(11, 'initialize', {
    protocolVersion: 1, clientInfo: { name: 'agent-shell' },
    clientCapabilities: { elicitation: { form: {} } }
  })
  await call(12, 'authenticate', { methodId: 'invalid' })
  await call(13, 'authenticate', { methodId: 'oauth-personal' })
  await call(14, 'session/list', { cwd: 'relative' })
  await call(15, 'session/load', { sessionId: 'missing', cwd: home })
  const { sessionId } = await call(16, 'session/new', { cwd: home, mcpServers: [] })
  const commands = await a.read()
  assert.equal(commands.params.update.sessionUpdate, 'available_commands_update')
  frames.push({ receive: commands })
  await call(17, 'session/set_mode', { sessionId, modeId: 'plan' })
  await call(18, 'session/set_config_option', { sessionId, configId: 'unknown', value: 'x' })
  await call(19, 'session/prompt', { sessionId, prompt: [] })
  await call(20, 'session/prompt', promptParams(sessionId, 'test'))
  await call(21, 'session/close', { sessionId })
  await call(22, 'session/load', { sessionId, cwd: home })
  frames.push({ receive: await a.read() })
  await call(23, 'session/close', { sessionId })

  const ids = new Map()
  for (const { method, body } of server.calls) frames.push({ rpc: { method, body } })
  const json = JSON.stringify(frames, (key, value) => {
    if (key === 'clientMessageId' || key === 'subscriberId') {
      if (!ids.has(value)) ids.set(value, 'generated-' + ids.size)
      return ids.get(value)
    }
    return value
  }).replaceAll(home, '/workspace')
  assert.ok(!json.includes(server.token) && !json.includes('/Users/'))
  return JSON.parse(json)
}

module.exports = { record }
