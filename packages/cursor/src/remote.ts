import { execFile } from 'node:child_process'
import { existsSync, lstatSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { directory, grokEnvironment, Host, HostError } from './host'

const helper = fileURLToPath(new URL('./remote.py', import.meta.url))
const active = join(directory, 'remote-control.json')
const paused = join(directory, 'remote-control-paused.json')
const owner = join(directory, 'cursor-acp-remote.pid')
const run = promisify(execFile)

export async function remote(action: string) {
  if (action === 'detach' && !existsSync(owner)) return
  const registered = existsSync(active) || existsSync(paused)
  if (!registered && !existsSync(owner)) {
    if (action === 'start' || action === 'restart') {
      throw new HostError('Open /remote in the TUI to enroll this computer first')
    }
    return 'not enrolled'
  }
  const dir = lstatSync(directory)
  if (!dir.isDirectory() || dir.uid !== process.getuid?.() || (dir.mode & 0o077)) {
    throw new HostError('Expected a private agent-host socket directory')
  }
  if (action === 'start' || action === 'restart') {
    const host = new Host(() => {})
    try {
      await host.ready()
    } finally {
      host.close()
    }
  }
  try {
    const { stdout } = await run('python3', ['-I', helper, directory, action], {
      env: grokEnvironment(), cwd: homedir(), timeout: 30000
    })
    return stdout.trim()
  } catch (error) {
    const { code, stderr } = error as { code?: string | number; stderr?: string }
    if (code === 'ENOENT') throw new HostError('Remote Control requires Python 3')
    const reason = stderr?.match(/^remote-error: (.+)$/m)?.[1]
    throw new HostError(code === 1 && reason || 'Remote Control helper failed')
  }
}

// Remote startup is optional. A local conversation must not wait for a tunnel.
export async function autoRemote() {
  if (!existsSync(active) || existsSync(paused)) {
    return existsSync(paused) ? 'paused' : 'not enrolled'
  }
  try {
    return await remote('auto')
  } catch (error) {
    console.error('cursor-acp: remote:', error instanceof HostError ? error.message : 'unavailable')
    return 'unavailable'
  }
}
