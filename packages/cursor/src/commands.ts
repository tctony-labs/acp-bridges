import { Host, HostError, type Wire } from './host'

const builtins = [
  ['usage', 'Show context and account usage'], ['status', 'Show session status'],
  ['skills', 'Refresh and list skills'], ['compact', 'Compact conversation history'],
  ['plan', 'Toggle plan mode'], ['rename', 'Rename this session'],
  ['mcp', 'List MCP servers or reconnect']
]

export class Commands {
  private skills = new Map<string, string>()

  constructor(private host: Host, private sessionId: string, private cwd: string,
    private v2: boolean) {}

  get available() {
    const skills = [...this.skills].map(([name, description]) => ['$' + name, description])
    return [...builtins, ...skills].map(([name, description]) => ({
      name, description, input: null, ...(this.v2 && { type: 'command' })
    }))
  }

  async refresh(clientInstanceId: string, refresh = false) {
    const result = await this.host.call('ListSkills', {
      sessionId: this.sessionId, clientInstanceId, refresh
    })
    this.skills.clear()
    for (const { skill, name, qualifiedName, isDefault } of result.skills ?? []) {
      if (!skill || skill.disableUserInvocation || skill.parseError) continue
      const id = isDefault ? name : qualifiedName || name
      if (id) this.skills.set(id, skill.description || id)
    }
    return [...this.skills].map(([key, value]) => '/$' + key + ' — ' + value).join('\n')
  }

  expand(text: string) {
    // The host resolves slash mentions against its own catalog and attaches the skill body.
    return text.replace(/^\/\$(\S+)/, (match, name) => this.skills.has(name) ? '/' + name : match)
  }

  async mcp(arg: string) {
    if (arg) {
      const match = /^reconnect(?:\s+(\S+))?$/.exec(arg)
      if (!match) throw new HostError('Expected /mcp reconnect [identifier]', -32602)
      await this.host.call('UpdateMcpServer', {
        action: 8, identifier: match[1] ?? '', workspacePath: this.cwd
      })
    }
    const result = await this.host.call('ListMcpServers', { workspacePaths: [this.cwd] })
    return result.servers?.map((s: Wire) => s.identifier + ' — ' + s.status).join('\n') ||
      'No MCP servers'
  }
}
