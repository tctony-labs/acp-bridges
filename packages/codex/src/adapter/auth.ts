import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Connection, failure, type Response } from '@tctony/acp-core/acp'
import type { AppServer, Wire } from '../app-server/client'

export function authMethods(version: number, capabilities: Wire) {
  const methods: Wire[] = [{
    id: 'api-key', name: 'API Key', description: 'Use an API key to authenticate',
    _meta: { 'api-key': { provider: 'openai' } }
  }]
  if (!process.env.NO_BROWSER) {
    methods.push({ id: 'chat-gpt', name: 'ChatGPT', description: 'Use ChatGPT to authenticate' })
  }
  if (capabilities.elicitation?.url) {
    methods.push({
      id: 'chat-gpt-device-code', name: 'ChatGPT (device code)',
      description: 'Sign in to ChatGPT by opening a verification page and entering a one-time code'
    })
  }
  return version === 1 ? methods
    : methods.map(({ id, ...rest }) => ({ methodId: id, type: 'agent', ...rest }))
}

export class Auth {
  private pending?: { loginId: string; finish: (ok: boolean) => void }
  private last?: string

  constructor(private client: Connection, private server: AppServer) {}

  completed(params: Wire) {
    if (this.pending?.loginId === params.loginId) this.pending?.finish(!!params.success)
  }

  close() {
    this.pending?.finish(false)
    this.last = undefined
  }

  async status(notify = false) {
    const { account, requiresOpenaiAuth } = await this.server.call('account/read', {
      refreshToken: false
    })
    const plan = account?.planType
    const api = account?.type === 'apiKey'
    const label = api ? 'OpenAI API key'
      : plan && plan !== 'unknown' ? 'ChatGPT ' + plan[0].toUpperCase() + plan.slice(1) : 'ChatGPT'
    const result = account ? {
      state: 'authenticated', accounts: [{
        label, active: true, email: account.email, organization: account.workspaceName || undefined
      }]
    } : { state: requiresOpenaiAuth === false ? 'not_required' : 'unauthenticated' }
    const authStatus = api ? { kind: 'api_key', label } : account ? {
      kind: 'account', label, account: { email: account.email, plan }
    } : { kind: 'none', label: 'Not logged in' }
    if (notify && this.last !== JSON.stringify(result)) {
      this.last = JSON.stringify(result)
      await this.client.notify('_auth/status_update', { authStatus })
      await this.client.notify('auth/status_update', result)
    }
    const legacy = api ? { type: 'api-key' } : account
      ? { type: 'chat-gpt', email: account.email || '' } : { type: 'unauthenticated' }
    return { result, legacy }
  }

  async logout() {
    await this.server.call('account/logout')
    await this.status(true)
  }

  async login(request: Wire, capabilities: Wire): Promise<Response> {
    const { methodId } = request
    if (methodId === 'api-key') {
      const apiKey = request._meta?.['api-key']?.apiKey
        || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY
      if (!apiKey) return failure(-32002, 'Authentication required')
      await this.server.call('account/login/start', { type: 'apiKey', apiKey })
    } else if (methodId === 'chat-gpt' || methodId === 'chat-gpt-device-code') {
      if ((await this.status()).legacy.type === 'chat-gpt') return { result: {} }
      const device = methodId === 'chat-gpt-device-code'
      if (device ? !capabilities.elicitation?.url : process.env.NO_BROWSER) {
        return failure(-32002, 'Authentication required')
      }
      if (this.pending) return failure(-32000, 'Login in progress')
      const start = await this.server.call('account/login/start', {
        type: device ? 'chatgptDeviceCode' : 'chatgpt'
      })
      if (!await this.complete(start, device)) return failure(-32002, 'Sign-in did not complete')
    } else {
      return failure(-32602, 'Unsupported authentication method')
    }
    await this.status(true)
    return { result: {} }
  }

  private async complete(start: Wire, device: boolean) {
    const { loginId } = start
    if (!loginId) return false
    let finish!: (ok: boolean) => void
    const done = new Promise<boolean>(resolve => { finish = resolve })
    this.pending = { loginId, finish }
    let requestId
    const timer = setTimeout(() => finish(false), 600000)
    try {
      if (device) {
        requestId = this.client.request('elicitation/create', {
          mode: 'url', url: start.verificationUrl, elicitationId: loginId,
          message: 'Sign in to ChatGPT and enter this code: ' + start.userCode
        }, response => {
          if ('error' in response || (response.result as Wire)?.action !== 'accept') finish(false)
        })
      } else {
        const url = new URL(start.authUrl)
        if (url.protocol !== 'https:') return false
        await promisify(execFile)(process.platform === 'darwin' ? 'open' : 'xdg-open', [url.href])
      }
      const success = await done
      if (!success) await this.server.call('account/login/cancel', { loginId }).catch(() => {})
      return success
    } finally {
      if (requestId !== undefined) {
        this.client.withdraw(requestId)
        void this.client.notify('elicitation/complete', { elicitationId: loginId })
      }
      clearTimeout(timer)
      this.pending = undefined
    }
  }
}
