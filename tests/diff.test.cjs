const assert = require('node:assert/strict')
const { test } = require('node:test')
const { record } = require('./harness/record.cjs')
const { compare } = require('./harness/compare.cjs')

test('matches the shared agy bridge on both ACP and Connect streams', async t => {
  const frames = await record(t)
  // Check the extensions separately to preserve the recorded transcript.
  const meta = frames.find(frame => frame.receive?.result?.agentInfo).receive.result._meta
  assert.deepEqual(meta.backgroundTasks, { supported: true })
  delete meta.backgroundTasks
  for (const frame of frames) {
    const commands = frame.receive?.params?.update?.availableCommands
    const mcp = commands?.find(command => command.name === 'mcp')
    if (mcp) {
      assert.equal(mcp.description, 'List MCP servers, /mcp login <name> or /mcp reconnect')
      mcp.description = 'List MCP servers or reconnect with /mcp reconnect'
    }
  }
  compare(frames)
})
