const assert = require('node:assert/strict')
const { test } = require('node:test')
const { record } = require('./harness/record.cjs')
const { compare } = require('./harness/compare.cjs')

test('matches the shared agy bridge on both ACP and Connect streams', async t => {
  const frames = await record(t)
  // Keep the recorded shared bridge transcript intact apart from the new login hint.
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
