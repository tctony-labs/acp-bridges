const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const { execFileSync } = require('node:child_process')
const path = require('node:path')
const { fixture, initialize } = require('./harness/codex.cjs')
const { release } = require('../scripts/release.cjs')

test('standalone Codex tarball has its own bin and connects without the reference CLI', async t => {
  const prefix = fs.mkdtempSync('/tmp/codex-acp-pack-')
  t.after(() => fs.rmSync(prefix, { recursive: true, force: true }))
  const root = path.resolve('packages/codex')
  const tarball = path.join(root, 'dist/codex-acp.tgz')
  execFileSync('pnpm', ['pack', '--out', tarball], { cwd: root })
  const { version } = require('../packages/codex/package.json')
  assert.equal(release('codex-acp-v' + version).tarball, 'packages/codex/dist/codex-acp.tgz')
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund',
    tarball], { cwd: prefix, env: { HOME: prefix, PATH: process.env.PATH } })
  const bin = path.join(prefix, 'node_modules/.bin/codex-acp')
  assert.equal(execFileSync(bin, ['--version'], { encoding: 'utf8' }).trim(), version)
  for (const command of ['usage', 'status']) {
    const query = await fixture(t, { bin, args: [command] })
    query.results['account/rateLimits/read'] = { rateLimits: { primary: { usedPercent: 25 } } }
    assert.equal((await query.done)[0], 0, query.stderr())
    assert.equal(query.stdout(), 'Limit: 75% left\n')
  }
  const a = await fixture(t, { bin })
  const response = await a.request('initialize', initialize(1))
  assert.equal(response.result.agentInfo.name, '@tctony/codex-acp')
  assert.equal(response.result.agentInfo.version, version)
})
