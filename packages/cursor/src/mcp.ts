import { openMcpUrl } from '@tctony/acp-core/mcp-auth'
import { Host, HostError, type Wire } from './host'

export async function login(host: Host, sessionId: string, cwd: string, name: string,
  cancel: AbortSignal) {
  const signal = AbortSignal.any([cancel, AbortSignal.timeout(300000)])
  const list = () => host.call('ListMcpServers', { workspacePaths: [cwd] })
  const { servers = [] } = await list()
  const matches = servers.filter((s: Wire) => s.identifier === name || s.name === name)
  const server = matches[0]
  if (matches.length !== 1 || !server.name ||
      servers.filter((s: Wire) => s.name === server.name).length !== 1) {
    throw new HostError('Expected a unique MCP server from /mcp', -32602)
  }
  if (server.approvalRequired || server.status?.endsWith('_NOT_APPROVED')) {
    throw new HostError('MCP server requires approval in Cursor')
  }
  const params = { sessionId, serverName: server.name }
  signal.throwIfAborted()
  try {
    for await (const event of host.watch('SignInMcpServer', params, signal)) {
      if (event.failed) break
      if (event.succeeded || event.success) return
      if (event.openUrl) {
        if (!await openMcpUrl(event.openUrl.url, signal)) break
        continue
      }
      // A different terminal event alone cannot confirm authentication.
      const current = (await list()).servers?.find((s: Wire) => s.identifier === server.identifier)
      if (!signal.aborted && current?.status === 'AGENT_HOST_MCP_SERVER_STATUS_CONNECTED') return
      break
    }
  } catch {
    // Host errors can include details of the authorization flow.
  }
  throw new HostError(signal.aborted ? 'MCP login cancelled or timed out' : 'MCP login failed')
}
