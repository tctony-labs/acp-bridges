const { execFileSync } = require('node:child_process')
const { readFileSync } = require('node:fs')

function readManifest(file) {
  const json = file.endsWith('.tgz')
    ? execFileSync('tar', ['-xOzf', file, 'package/package.json'], { encoding: 'utf8' })
    : readFileSync(file, 'utf8')
  return JSON.parse(json)
}

function release(tag, read = readManifest) {
  const match = /^(agy|codex|cursor)-acp-v(\d+\.\d+\.\d+)(-[a-zA-Z0-9.-]+)?$/.exec(tag)
  if (!match) throw new Error('Invalid ACP release tag: ' + tag)

  const adapter = match[1]
  const directory = 'packages/' + adapter
  const name = adapter + '-acp'
  const tarball = directory + '/dist/' + name + '.tgz'

  for (const file of [directory + '/package.json', tarball]) {
    const pkg = read(file)
    if (pkg.private || pkg.name !== '@tctony/' + name || pkg.repository?.directory !== directory ||
        tag !== name + '-v' + pkg.version) {
      throw new Error(file + ' does not match public release ' + tag)
    }
  }
  return { tarball, channel: match[3] ? 'next' : 'latest' }
}

if (require.main === module) {
  const { tarball, channel } = release(process.argv[2])
  console.log('tarball=' + tarball)
  console.log('channel=' + channel)
}

module.exports = { release }
