import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { formatResetTime } from '@tctony/acp-core/reset-time'
import { home, Host, HostError, type Wire } from './host'

const loginRequired = 'Sign in with cursor-agent login and retry'

function login() {
  try {
    const accounts: Wire = JSON.parse(readFileSync(join(home, 'auth.json'), 'utf8'))
    const matches = Object.keys(accounts).filter(key => key.startsWith('cursor:'))
    const account = matches.length === 1 && accounts[matches[0]]
    if (account?.key && Date.parse(account.expires_at) > Date.now()) return account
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
    if (extra?.usedCents != null && !/DISABLED|UNAVAILABLE/.test(extra.mode ?? '')) {
      const limit = extra.limitCents != null
        ? ' / $' + (Number(extra.limitCents) / 100).toFixed(2) : ''
      lines.push('On demand: $' + (Number(extra.usedCents) / 100).toFixed(2) + limit)
    }
    if (!lines.length) throw new HostError('Account usage unavailable')
    return lines.join('\n')
  }
}
