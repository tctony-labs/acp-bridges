// Stand in for the platform-specific Grok runtime in the isolated ACP subprocess.
const fs = require('node:fs')
const path = require('node:path')
const cp = require('node:child_process')
const root = path.join(fs.realpathSync(process.env.GROK_HOME), 'runtime', 'a'.repeat(64))
fs.mkdirSync(root, { recursive: true })
const executable = path.join(root, 'node/bin/node')
const addon = path.join(root, 'grok-host-server.node')
fs.closeSync(fs.openSync(addon, 'a'))
const readlink = fs.readlinkSync
const run = cp.execFileSync
fs.readlinkSync = (file, ...args) =>
  file === '/proc/' + process.ppid + '/exe' ? executable : readlink(file, ...args)
cp.execFileSync = (file, ...args) => file === '/bin/ps' ? executable : run(file, ...args)
require('node:module').syncBuiltinESMExports()
require.cache[addon] = { loaded: true, exports: {
  async loadPermissionRules() {
    return {
      checkWebSearch: () => ({ decision: process.env.SEARCH_RULE || 'unmatched' }),
      checkWebFetch: () => ({ decision: process.env.FETCH_RULE || 'unmatched' })
    }
  }
} }
