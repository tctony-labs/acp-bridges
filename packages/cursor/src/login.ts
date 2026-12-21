import { execFile } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const authFile = join(homedir(), '.cursor', 'auth.json')
const env = { ...process.env, AGENT_CLI_CREDENTIAL_STORE: 'file', NO_COLOR: '1' }
const missingCli = 'Install cursor-agent and make it available on PATH'

function accessToken(): string | undefined {
  try {
    const data = JSON.parse(readFileSync(authFile, 'utf8'))
    if (typeof data?.accessToken === 'string' && data.accessToken.trim()) return data.accessToken
  } catch (error) {
    // Never forward parse errors, which may contain credentials.
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new Error('Cannot read the Cursor CLI login file')
    }
  }
}

export async function checkLogin(signal: AbortSignal) {
  if (!accessToken()) return
  try {
    // Give the CLI a chance to renew a supported session before opening a browser.
    await run('cursor-agent', ['models'], { env, cwd: homedir(), signal, timeout: 15000 })
  } catch (error) {
    signal.throwIfAborted()
    const { code, stdout, stderr } = error as NodeJS.ErrnoException & {
      stdout?: string, stderr?: string
    }
    if (code === 'ENOENT') throw new Error(missingCli)
    if (/authentication (required|failed)|not logged in/i.test(stdout + '\n' + stderr)) return
    throw new Error('Cursor CLI could not list models. Check your connection and retry.')
  }
  return accessToken()
}

export async function browserLogin(lifetime: AbortSignal) {
  const deadline = AbortSignal.timeout(120000)
  const signal = AbortSignal.any([lifetime, deadline])
  console.error('cursor-acp: waiting for Cursor CLI login (up to 2 minutes)')
  try {
    await run('cursor-agent', ['login'], { env, cwd: homedir(), signal })
  } catch (error) {
    // CLI output may contain the private login URL.
    lifetime.throwIfAborted()
    if (deadline.aborted) throw new Error('Cursor login timed out after 2 minutes. Please retry.')
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new Error(missingCli)
    throw new Error('Cursor login was cancelled or failed. Retry to sign in.')
  }
  const token = accessToken()
  if (!token) throw new Error('Cursor CLI completed login without saving an access token')
  return token
}
