import { execFileSync } from 'node:child_process'
import { readlinkSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, relative } from 'node:path'
import { home, type Host } from './host'

type Verdict = { decision: 'allow' | 'deny' | 'ask' | 'unmatched' }
type Rules = {
  checkWebSearch(term: string): Verdict
  checkWebFetch(url: string): Verdict
}

// The daemon exposes no RPC for web decisions. Use its own rules engine, including
// project and managed rules. Never guess a runtime version or load code from the workspace.
export async function webRules(host: Host, cwd: string, extra: string[]): Promise<Rules> {
  const { processPid } = await host.ready(false)
  const pid = Number(processPid)
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Missing agent-host PID')
  const executable = process.platform === 'linux'
    ? readlinkSync('/proc/' + pid + '/exe')
    : execFileSync('/bin/ps', ['-p', String(pid), '-o', 'comm='], {
      encoding: 'utf8', timeout: 1000
    }).trim()
  const root = realpathSync(join(home, 'runtime'))
  const match = /^([a-f0-9]{64})\/node\/bin\/node$/.exec(relative(root, executable))
  if (!match) throw new Error('Unknown agent-host runtime')
  const path = join(root, match[1], 'grok-host-server.node')
  if (realpathSync(path) !== path) throw new Error('Unexpected agent-host rules path')
  const addon = createRequire(import.meta.url)(path)
  return addon.loadPermissionRules(cwd, extra)
}
