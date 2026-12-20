const { test } = require('node:test')
const { record } = require('./harness/record.cjs')
const { compare } = require('./harness/compare.cjs')

test('matches the shared agy bridge on both ACP and Connect streams', async t => {
  compare(await record(t))
})
