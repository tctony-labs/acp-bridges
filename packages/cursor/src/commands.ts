import { Host, HostError, type Wire } from './host'
import { login } from './mcp'

const builtins = [
  ['usage', 'Show context and account usage'], ['status', 'Show session status'],
  ['skills', 'Refresh and list skills'], ['compact', 'Compact conversation history'],
  ['plan', 'Toggle plan mode'], ['rename', 'Rename this session'],
  ['mcp', 'List MCP servers, /mcp login <name> or /mcp reconnect [id]']
]

export class Commands {
  private skills = new Map<string, { description: string; path?: string }>()

  constructor(private host: Host, private sessionId: string, private cwd: string,
    private v2: boolean, private extra: string[]) {}

  get available() {
    const skills = [...this.skills].map(([name, { description }]) => ['$' + name, description])
    return [...builtins, ...skills].map(([name, description]) => ({
      name, description, input: null, ...(this.v2 && { type: 'command' })
    }))
  }

  async refresh(clientInstanceId: string, refresh = false) {
    const sources: Wire[] = [{ sessionId: this.sessionId }]
    if (this.extra.length) sources.push({ workspacePaths: this.extra })
    this.skills.clear()
    for (const source of sources) {
      const result = await this.host.call('ListSkills', { ...source, clientInstanceId, refresh })
      for (const { skill, name, qualifiedName, isDefault } of result.skills ?? []) {
        if (!skill || skill.disableUserInvocation || skill.parseError) continue
        const id = isDefault ? name : qualifiedName || name
        if (!id || this.skills.has(id)) continue
        const path = source.workspacePaths ? skill.fullPath : undefined
        if (source.workspacePaths && !path) continue
        this.skills.set(id, { description: skill.description || id, path })
      }
    }
    return [...this.skills].map(([key, value]) => '/$' + key + ' — ' + value.description)
      .join('\n')
  }

  expand(message: Wire) {
    const extraContext = []
    if (this.extra.length) {
      extraContext.push('Additional working directories: ' + JSON.stringify(this.extra))
    }
    const name = message.text.match(/^\/\$(\S+)/)?.[1]
    const path = this.skills.get(name)?.path
    if (path) {
      // The host only expands slash mentions under the original session roots.
      extraContext.push('Use the skill at ' + JSON.stringify(path) + ' for this request.')
    } else if (this.skills.has(name)) {
      message.text = message.text.replace(/^\/\$/, '/')
    }
    if (extraContext.length) message.selectedContext.extraContext = extraContext
  }

  private login?: AbortController

  cancelLogin() {
    this.login?.abort()
  }

  async mcp(arg: string) {
    const name = /^login\s+(\S+)$/.exec(arg)?.[1]
    if (name) {
      const controller = this.login = new AbortController()
      try {
        await login(this.host, this.sessionId, this.cwd, name, controller.signal)
        return 'Signed in to ' + name
      } finally {
        this.login = undefined
      }
    }
    if (arg) {
      const match = /^reconnect(?:\s+(\S+))?$/.exec(arg)
      if (!match) throw new HostError('Usage: /mcp [login <name> | reconnect [id]]', -32602)
      await this.host.call('UpdateMcpServer', {
        action: 8, identifier: match[1] ?? '', workspacePath: this.cwd
      })
    }
    const result = await this.host.call('ListMcpServers', { workspacePaths: [this.cwd] })
    return result.servers?.map((s: Wire) => s.identifier + ' — ' + s.status).join('\n') ||
      'No MCP servers'
  }
}
