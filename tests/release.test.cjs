const { test } = require('node:test')
const assert = require('node:assert/strict')
const { release } = require('../scripts/release.cjs')

function manifest(adapter, version) {
  return {
    name: '@tctony/' + adapter + '-acp',
    version,
    repository: { directory: 'packages/' + adapter }
  }
}

test('a release tag selects exactly one adapter and npm channel', () => {
  for (const adapter of ['agy', 'codex', 'cursor']) {
    for (const version of ['0.1.0', '0.2.1-rc.2', '1.0.0-next.1']) {
      const pkg = manifest(adapter, version)
      const target = release(adapter + '-acp-v' + version, () => pkg)
      assert.equal(target.channel, version.includes('-') ? 'next' : 'latest')
      assert.equal(target.tarball, 'packages/' + adapter + '/dist/' + adapter + '-acp.tgz')
    }
  }
})

test('rejects wrong tags, mismatched manifests and wrong or stale tarballs', () => {
  const agy = manifest('agy', '0.1.0')
  const tag = 'agy-acp-v0.1.0'
  for (const invalid of ['v0.1.0', 'core-acp-v0.1.0', 'agy-acp-v0.1.1', 'codex-acp-v0.1.0']) {
    assert.throws(() => release(invalid, () => agy))
  }
  for (const invalid of [
    { ...agy, private: true },
    manifest('codex', '0.1.0'),
    manifest('agy', '0.1.0-rc.1'),
    { ...agy, repository: { directory: 'packages/core' } }
  ]) {
    assert.throws(() => release(tag, file => file.endsWith('.tgz') ? invalid : agy))
    assert.throws(() => release(tag, file => file.endsWith('.tgz') ? agy : invalid))
  }
})
