import { Connection } from '@tctony/acp-core/acp'
import { stdio } from '@tctony/acp-core/stdio'
import { Adapter } from './adapter/protocol'
import { readQuota } from './adapter/usage'
import { SharedServer } from './shared-server/discovery'
import { RpcError } from './shared-server/connect'

async function usage() {
  const server = new SharedServer({ quiet: true })
  // Include discovery and any official server startup in the CLI deadline.
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    server.close()
  }, 5000)
  try {
    const text = await readQuota(server)
    process.stdout.write(text)
  } catch (error) {
    let message = 'Unable to read quota'
    if (error instanceof RpcError) message = error.code
    else if (error instanceof Error && !(error instanceof SyntaxError)) message = error.message
    console.error('agy-acp usage:', timedOut ? 'timed out' : message)
    process.exitCode = 1
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

const args = process.argv.slice(2)
if (args.length === 1 && ['usage', 'status'].includes(args[0])) {
  await usage()
} else if (args.length) {
  console.error('Usage: agy-acp [usage | status]')
  process.exitCode = 1
} else {
  const { input, send } = stdio()
  const connection = new Connection(send)
  const adapter = new Adapter(connection)
  for await (const line of input) {
    // A pending prompt must not block replies, cancellation or other sessions.
    void connection.receive(line, (method, params) => adapter.call(method, params))
  }
  adapter.close()
}
