import { setTimeout as delay } from 'node:timers/promises'
import { openMcpUrl } from '@tctony/acp-core/mcp-auth'
import type { SharedServer } from '../shared-server/discovery'
import type { Wire } from '../shared-server/connect'

const builtins = [
  { name: 'usage', description: 'Show session settings, context and account quota' },
  { name: 'status', description: 'Show session settings, context and account quota' },
  { name: 'mcp', description: 'List MCP servers, /mcp login <name> or /mcp reconnect' },
  { name: 'rename', description: 'Rename the current session' },
  { name: 'skills', description: 'Refresh and list available skills' }
]

export async function mcpStatus(server: SharedServer, reconnect: boolean) {
  try {
    if (reconnect) await server.call('RefreshMcpServers', { shallow: false })
    let result = await server.call('GetMcpServerStates')
    for (let i = 0; reconnect && result.isLoading && i < 10; i++) {
      await delay(150)
      result = await server.call('GetMcpServerStates')
    }
    // Specs, tool definitions and upstream errors can contain private configuration.
    const lines = (result.states ?? []).map((state: Wire) => {
      const status = state.status?.replace(/^MCP_SERVER_STATUS_/, '').toLowerCase()
      const login = state.needsPluginSignIn || (state.authUrl && !state.hasAuthToken)
      const detail = (status || 'unknown') + (login ? ', login required' : '')
      return '- ' + (state.spec?.serverName || 'MCP') + ' (' + detail + ')'
    })
    if (result.isLoading) lines.push('MCP servers are still loading.')
    return lines.join('\n') || 'No MCP servers.'
  } catch {
    throw new Error('Could not ' + (reconnect ? 'refresh' : 'list') + ' MCP servers')
  }
}

export async function mcpLogin(server: SharedServer, serverName: string, cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300000)])
  const state = async () => {
    const { states = [] } = await server.call('GetMcpServerStates')
    signal.throwIfAborted()
    return states.find((s: Wire) => s.spec?.serverName === serverName)
  }
  try {
    const before = await state()
    if (!before || before.spec.disabled ||
        before.status === 'MCP_SERVER_STATUS_DISABLED_BY_ADMIN') {
      throw new Error()
    }
    if (before.status === 'MCP_SERVER_STATUS_READY' && !before.needsPluginSignIn) {
      return serverName + ' is already connected'
    }
    const mode = 'PLUGIN_AUTH_SIGN_IN_MODE_REDIRECT'
    const start = await server.call('StartMcpOAuthSignIn', { serverName, mode })
    signal.throwIfAborted()
    if (start.mode !== mode || !await openMcpUrl(start.authUrl, signal)) throw new Error()
    // The shared server owns the callback. Opening a page alone is not a login result.
    while (true) {
      await delay(1000, undefined, { signal })
      const current = await state()
      if (!current) throw new Error()
      if (!current.needsPluginSignIn && (current.status === 'MCP_SERVER_STATUS_READY' ||
          (current.hasAuthToken && !before.hasAuthToken))) return 'Signed in to ' + serverName
    }
  } catch {
    throw new Error(signal.aborted ? 'MCP login cancelled or timed out' : 'MCP login failed')
  }
}

export class Commands {
  private skills = new Map<string, Wire>()
  private compact?: Wire

  replace(commands: Wire[]) {
    this.skills.clear()
    this.compact = undefined
    for (const command of commands) {
      const info = command.info
      if (!info?.name) continue
      if (info.type === 'SLASH_COMMAND_TYPE_SYSTEM' && info.name === 'compact') {
        this.compact = info
      } else if (info.type === 'SLASH_COMMAND_TYPE_SKILL') {
        this.skills.set(info.name, command)
      }
    }
  }

  get available() {
    const commands = [...builtins]
    if (this.compact) commands.push({ name: 'compact', description: 'Compact the conversation' })
    for (const [name, command] of this.skills) {
      const description = (command.description || '').split('\n')[0].slice(0, 120)
      commands.push({ name: '$' + name, description })
    }
    return commands
  }

  get v2Commands() {
    return this.available.map(command => ({ ...command, type: 'command', input: null }))
  }

  listSkills() {
    const skills = this.available.filter(c => c.name.startsWith('$'))
    if (!skills.length) return 'No skills available.'
    return skills.map(c => '- /' + c.name + ' ' + c.description).join('\n')
  }

  prepare(items: { text: string }[], first: Wire) {
    if (first?.type !== 'text' || typeof first.text !== 'string') return { items }
    const match = /^\s*\/(compact|\$\S+)(?=\s|$)/.exec(first.text)
    if (!match) return { items }
    const name = match[1]
    const compact = name === 'compact'
    if (compact && !this.compact) return { error: 'Context compaction is unavailable' }
    const info = compact ? this.compact : this.skills.get(name.slice(1))?.info
    if (!info) return { items }

    const rest = items[0].text.slice(match[0].length)
    const parts: Wire[] = [{ item: { slashCommand: { info } } }]
    if (rest) parts.push({ text: rest })
    parts.push(...items.slice(1))
    return { items: parts, compact }
  }
}
