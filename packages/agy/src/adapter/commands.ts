import type { Wire } from '../shared-server/connect'

const builtins = [
  { name: 'usage', description: 'Show session settings, context and account quota' },
  { name: 'status', description: 'Show session settings, context and account quota' },
  { name: 'rename', description: 'Rename the current session' },
  { name: 'skills', description: 'Refresh and list available skills' }
]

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
