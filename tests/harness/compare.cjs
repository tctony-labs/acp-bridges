const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const file = path.join(__dirname, '../fixtures/agy.jsonl')
const baseline = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))

function compare(actual) {
  // initialize issues these three requests concurrently. Compare the exact
  // requests within that window while keeping every other frame in order.
  const start = baseline.findIndex(f => f.rpc?.method === 'GetAvailableModels')
  const methods = baseline.slice(start, start + 3).map(f => f.rpc.method)
  const parallel = actual.slice(start, start + 3)
  parallel.sort((a, b) => methods.indexOf(a.rpc?.method) - methods.indexOf(b.rpc?.method))
  const ordered = actual.toSpliced(start, 3, ...parallel)
  for (const [i, expected] of baseline.entries()) {
    assert.deepEqual(ordered[i], expected, 'Protocol mismatch at frame ' + (i + 1))
  }
  assert.equal(actual.length, baseline.length)
}

module.exports = { baseline, compare }
