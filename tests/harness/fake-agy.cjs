#!/usr/bin/env node
const fs = require('node:fs')
const path = require('node:path')

const home = process.env.HOME
const logFile = path.join(home, 'agy-invocations.log')
const args = process.argv.slice(2)
const mode = process.env.FAKE_AGY_MODE || ''

fs.appendFileSync(logFile, JSON.stringify({
  args,
  pid: process.pid,
  cmuxKeys: Object.keys(process.env).filter(k => /^CMUXD?_/.test(k)),
  hooksDisabled: process.env.CMUX_ANTIGRAVITY_HOOKS_DISABLED,
  proxy: process.env.HTTPS_PROXY,
  insideEmacs: process.env.INSIDE_EMACS
}) + '\n')

if (args[0] === 'remote-control' && args[1] === 'start') {
  if (mode === 'fail-start') {
    console.error('remote-control start simulated failure')
    process.exit(1)
  }
  if (mode === 'hang-start') {
    setTimeout(() => process.exit(0), 10000)
    return
  }
  if (mode === 'no-discovery') {
    process.exit(0)
  }
  const delayMs = mode === 'slow-start' ? 250 : 40
  setTimeout(() => {
    const src = path.join(home, 'staged-cli-server.json')
    const dst = path.join(home, '.gemini', 'antigravity-cli', 'daemon', 'cli-server.json')
    if (fs.existsSync(src)) {
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 })
      fs.copyFileSync(src, dst)
    }
    process.exit(0)
  }, delayMs)
  return
}

// Normal CLI / extra-arg passthrough check.
console.log(JSON.stringify(args))
