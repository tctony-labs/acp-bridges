import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

// Ordinary permission requests can be auto-approved by the client.
export function mcpLoginForm(server: string, origin?: string) {
  return {
    mode: 'form',
    message: 'Sign in to MCP server ' + server + (origin ? ' at ' + origin : '') + '?',
    requestedSchema: {
      type: 'object', required: ['decision'],
      properties: { decision: { type: 'string', title: 'Open browser', oneOf: [
        { const: 'decline', title: 'Decline' }, { const: 'login', title: 'Sign in' }
      ] } }
    }
  }
}

export function loginDecision(result: Record<string, any>) {
  if (result.action === 'decline' || result.action === 'cancel') return result.action
  if (result.action !== 'accept') return
  if (result.content?.decision === 'login') return 'accept'
  if (result.content?.decision === 'decline') return 'decline'
}

export function loginUrl(value: unknown) {
  if (typeof value !== 'string' || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.protocol === 'https:' && !url.username && !url.password) return url
}

// Authentication URLs contain transient credentials. Never echo them into the transcript.
export async function openMcpUrl(value: unknown, signal?: AbortSignal) {
  const url = loginUrl(value)
  if (!url || process.env.NO_BROWSER) return false
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open'
  try {
    await promisify(execFile)(command, [url.href], { signal, timeout: 10000 })
    return true
  } catch {
    return false
  }
}
