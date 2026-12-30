import { parse } from 'smol-toml'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatResetTime } from '@tctony/acp-core/reset-time'
import { home, Host, HostError, type Wire } from './host'

const loginRequired = 'Sign in with cursor-agent login and retry'

function login() {
  try {
    const accounts: Wire = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))
    const valid = Object.entries(accounts)
      .filter(([key, value]) => key.startsWith('cursor:') && value?.key &&
        Date.parse(value.expires_at) > Date.now())
      .map(([, value]) => value)
    if (valid.length === 1) return valid[0]
  } catch {
    // Never include a credential file or parser error in an ACP response.
  }
  throw new HostError(loginRequired, -32002)
}

export class Account {
  private installed?: { key: string; clientInstanceId: string }

  constructor(private host: Host) {}

  status() {
    try {
      login()
      return { state: 'authenticated', accounts: [{ label: 'Cursor', active: true }] }
    } catch {
      return { state: 'unauthenticated' }
    }
  }

  clear() {
    this.installed = undefined
  }

  redact(message: string) {
    const key = this.installed?.key
    return key ? message.replaceAll(key, '[redacted]') : message
  }

  async authenticate() {
    const account = login()
    await this.host.ready()
    const selectedTeamId = account.selected_cursor_team_id
    const clientInstanceId = 'cursor-acp:' + account.user_id + ':' + (selectedTeamId ?? '')
    if (this.installed?.key !== account.key ||
        this.installed?.clientInstanceId !== clientInstanceId) {
      const result = await this.host.call('UpdateDaemonAuth', {
        clientInstanceId, accessToken: account.key, selectedTeamId,
        issuedAtMs: Date.parse(account.create_time), expiresAtMs: Date.parse(account.expires_at)
      })
      if (!result.accepted) throw new HostError(loginRequired, -32002)
      this.installed = { key: account.key, clientInstanceId }
    }
    return clientInstanceId
  }

  async usage() {
    const clientInstanceId = await this.authenticate()
    const { summary } = await this.host.call('GetAccountUsage', { clientInstanceId })
    const plan = summary?.included
    const extra = summary?.onDemand
    const lines = []
    if (typeof plan?.usedPercent === 'number') {
      const remaining = Math.max(0, 100 - plan.usedPercent)
      const period = plan.period?.replace(/^PERIOD_/, '').toLowerCase() ?? 'included'
      const reset = plan.resetsAtMs && formatResetTime(Number(plan.resetsAtMs))
      lines.push(period + ': ' + Number(remaining.toFixed(2)) + '% remaining' +
        (reset ? ', resets ' + reset : ''))
    }
    if (extra?.usedCents != null && !/UNSPECIFIED|DISABLED|UNAVAILABLE/.test(extra.mode ?? '')) {
      const limit = extra.limitCents != null
        ? ' / $' + (Number(extra.limitCents) / 100).toFixed(2) : ''
      lines.push('On demand: $' + (Number(extra.usedCents) / 100).toFixed(2) + limit)
    }
    if (!lines.length) throw new HostError('Account usage unavailable')
    return lines.join('\n')
  }
}

function settings(file: string): Wire {
  try {
    return parse(readFileSync(file, 'utf8'))
  } catch (error) {
    if (file !== process.env.GROK_CONFIG_PATH &&
        (error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw new HostError('Could not read Grok permission settings')
  }
}

export async function configurePermissions(
  host: Host, sessionId: string, clientInstanceId: string, extra: string[]
) {
  const config: Wire = {}
  for (const file of [join(home, 'config.toml'), process.env.GROK_CONFIG_PATH]) {
    if (!file) continue
    const layer = settings(file)
    for (const key of ['ui', 'sandbox']) {
      config[key] = { ...config[key], ...layer[key] }
    }
  }
  const requirements = [join(home, 'requirements.toml'), '/etc/grok/requirements.toml']
  const locked = requirements.some(file => {
    const { ui } = settings(file)
    return ui?.disable_bypass_permissions_mode === true || ui?.yolo === false
  })
  const mode = config.ui?.permission_mode
  const full = !locked && (mode === 'always-approve' || mode === 'bypassPermissions')
  const profile = process.env.GROK_SANDBOX || config.sandbox?.profile ||
    (full ? 'off' : 'workspace')
  if (!['off', 'workspace', 'read-only'].includes(profile)) {
    throw new HostError('Unsupported Grok sandbox profile')
  }
  // The UI mode alone leaves the executor on its read-only pre-push policy.
  const type = profile === 'off' ? 1 : profile === 'workspace' ? 2 : 3
  const approvalMode = full ? 1 : 3
  await host.call('SetSessionPermissionMode', {
    sessionId, clientFrontEnd: 3, canPresentPermissionPrompt: true,
    configuredMode: full ? 3 : mode === 'auto' ? 2 : 1,
    hookPermissionMode: full ? 4 : mode === 'auto' ? 3 : 1
  })
  const userConfiguredPolicy: Wire = { type }
  if (extra.length && profile === 'workspace') userConfiguredPolicy.additionalReadwritePaths = extra
  if (extra.length && profile === 'read-only') userConfiguredPolicy.additionalReadPaths = extra
  const result = await host.call('PushAgentHostSessionPermissions', {
    sessionId, clientInstanceId, permissions: {
      approvalMode, autoMode: mode === 'auto', readBoundary: type === 1 ? 1 : 2,
      userConfiguredPolicy, promptWorkspaceWrites: !full
    }
  })
  if (!result.accepted) console.error('cursor-acp: another client may own this session policy')
  return { full, locked, accepted: result.accepted === true }
}
