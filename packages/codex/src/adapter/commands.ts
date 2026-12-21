import type { AppServer, Wire } from '../app-server/client'
import type { Auth } from './auth'
import type { Options } from './options'

const builtins = [
  ['plan', 'Turn plan mode on.'],
  ['mcp', 'Show the status of the MCP servers, or reconnect them.', '[reconnect]'],
  ['skills', 'List available skills.'],
  ['status', 'Display session configuration and token usage.'],
  ['review', 'Review uncommitted changes, or review with custom instructions.',
    'optional review instructions'],
  ['review-branch', 'Review changes relative to a base branch.', 'branch name'],
  ['review-commit', 'Review a specific commit.', 'commit sha'],
  ['compact', 'Summarize conversation to avoid hitting the context limit.'],
  ['goal', 'Set a goal to keep pursuing.', '[<objective>|clear|pause|resume]'],
  ['rename', 'Rename the current session.', 'new name'],
  ['logout', 'Sign out of Codex. This option is available when you are logged in via ChatGPT.']
]

export function builtinCommands(version: number): Wire[] {
  const v2 = version === 2
  return builtins.map(([name, description, hint]) => ({
    name, description, input: hint ? { hint, ...(v2 && { type: 'text' }) } : null,
    ...(v2 && { type: 'command' })
  }))
}

export function parseCommand(blocks: Wire[]) {
  if (blocks.length !== 1 || blocks[0].type !== 'text') return
  const match = /^\/([\w-]+)(?:\s+([\s\S]*))?$/.exec(blocks[0].text.trim())
  if (!match) return
  const builtin = builtins.find(([name]) => name === match[1].toLowerCase())
  if (!builtin) return
  const [name, , hint] = builtin
  const arg = match[2] ?? ''
  if ((!hint && arg) || (name === 'mcp' && arg && arg !== 'reconnect') ||
      (!arg && ['review-branch', 'review-commit', 'rename', 'goal'].includes(name))) {
    return { name, arg, usage: 'Usage: /' + name + (hint ? ' ' + hint : '') }
  }
  if (name === 'goal' && arg.length > 4000) {
    return { name, arg, usage: '/goal accepts up to 4000 characters.' }
  }
  if (name === 'compact') return { name, arg, method: 'thread/compact/start' }
  if (name.startsWith('review')) {
    const target = name === 'review-branch' ? { type: 'baseBranch', branch: arg }
      : name === 'review-commit' ? { type: 'commit', sha: arg, title: null }
      : arg ? { type: 'custom', instructions: arg } : { type: 'uncommittedChanges' }
    return { name, arg, method: 'review/start', params: { target, delivery: 'inline' } }
  }
  return { name, arg }
}

export class Commands {
  private skills = new Map<string, Wire>()
  usage?: Wire

  constructor(
    private server: AppServer,
    private auth: Auth,
    private threadId: string,
    private cwds: string[],
    private version: number
  ) {}

  private async loadSkills() {
    const { data } = await this.server.call('skills/list', { cwds: this.cwds })
    const skills = new Map<string, Wire>()
    for (const entry of data) {
      for (const skill of entry.skills) {
        if (!skill.name || skill.enabled === false || skills.has(skill.name)) continue
        const description = skill.interface?.shortDescription ?? skill.shortDescription
          ?? skill.description ?? skill.name
        skills.set(skill.name, { description, path: skill.path })
      }
    }
    this.skills = skills
  }

  async available() {
    const commands = builtinCommands(this.version)
    try {
      await this.loadSkills()
    } catch {
      console.error('codex-acp: skills/list failed, could not refresh skill completion')
    }
    for (const [name, { description }] of this.skills) {
      commands.push({ name: '$' + name, description, input: null,
        ...(this.version === 2 && { type: 'command' }) })
    }
    return commands
  }

  skill(block: Wire) {
    if (block.type !== 'text') return
    const name = /^\s*\/\$(\S+)/.exec(block.text)?.[1]
    const path = name && this.skills.get(name)?.path
    if (path) return { type: 'skill', name, path }
  }

  async run(name: string, arg: string, options: Options) {
    const threadId = this.threadId
    switch (name) {
      case 'plan': {
        const mode = options.collaboration === 'plan' ? 'default' : 'plan'
        await this.server.call('thread/settings/update', {
          threadId, collaborationMode: options.collaborationMode(mode)
        })
        options.set('collaboration_mode', mode)
        return mode === 'plan' ? 'Plan mode enabled.' : 'Plan mode disabled.'
      }
      case 'status': return this.status(options)
      case 'skills': {
        await this.loadSkills()
        const lines = Array.from(this.skills, ([name, skill]) =>
          '- $' + name + ' ' + skill.description)
        return lines.join('\n') || 'No skills configured.'
      }
      case 'rename':
        await this.server.call('thread/name/set', { threadId, name: arg })
        return 'Session renamed to ' + arg
      case 'logout':
        await this.auth.logout()
        return 'Logged out of Codex.'
      case 'mcp': return this.mcp(arg === 'reconnect')
      case 'goal': {
        const params = { threadId, origin: 'user' }
        if (arg === 'clear') {
          await this.server.call('thread/goal/clear', params)
          return 'Goal cleared.'
        }
        const status = arg === 'pause' ? 'paused' : 'active'
        const objective = arg === 'pause' || arg === 'resume' ? undefined : arg
        const { goal } = await this.server.call('thread/goal/set', { ...params, status, objective })
        return 'Goal ' + (goal?.status ?? status) + '.'
      }
      default: throw new Error('Unknown command')
    }
  }

  private async mcp(reconnect: boolean) {
    if (reconnect) await this.server.call('config/mcpServer/reload')
    const lines: string[] = []
    let cursor = null
    do {
      const page = await this.server.call('mcpServerStatus/list', {
        threadId: this.threadId, cursor, detail: 'toolsAndAuthOnly'
      })
      for (const server of page.data) {
        const status = server.runtimeStatus ?? server.authStatus ?? 'unknown'
        lines.push('- ' + server.name + ' (' + status + ')')
      }
      cursor = page.nextCursor
    } while (cursor)
    return lines.join('\n') || 'No MCP servers configured.'
  }

  private async status(options: Options) {
    const { result } = await this.auth.status()
    const lines = [
      'Model: ' + options.model + ' (' + options.effort + ')',
      'Directory: ' + this.cwds[0],
      'Mode: ' + options.mode + ', ' + options.collaboration,
      'Account: ' + (result.accounts?.[0]?.label ?? result.state),
      'Session: ' + this.threadId,
      'Token usage: ' + (this.usage?.total.totalTokens ?? 'unavailable')
    ]
    if (this.usage?.modelContextWindow) {
      lines.push('Context: ' + this.usage.last.totalTokens + ' / ' + this.usage.modelContextWindow)
    }
    try {
      const limits = await this.server.call('account/rateLimits/read', { threadId: this.threadId })
      const buckets: Wire[] = Object.values(limits.rateLimitsByLimitId ?? {})
      if (!buckets.length && limits.rateLimits) buckets.push(limits.rateLimits)
      for (const bucket of buckets) {
        for (const window of [bucket.primary, bucket.secondary]) {
          if (!window) continue
          const label = bucket.limitName || bucket.limitId || 'Limit'
          const period = window.windowDurationMins ? ' (' + window.windowDurationMins + ' min)' : ''
          lines.push(label + period + ': ' + Math.round(100 - window.usedPercent) + '% left')
        }
      }
    } catch {
      console.error('codex-acp: account rate limits unavailable')
    }
    return lines.join('  \n')
  }
}
