const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')

const file = path.join(__dirname, '../fixtures/agy.jsonl')
const baseline = fs.readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))

function compare(actual) {
  for (const [i, expected] of baseline.entries()) {
    assert.deepEqual(actual[i], expected, 'Protocol mismatch at frame ' + (i + 1))
  }
  assert.equal(actual.length, baseline.length)
}

module.exports = { baseline, compare }
