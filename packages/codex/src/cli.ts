import { version } from '../package.json'
import { Connection } from '@tctony/acp-core/acp'
import { stdio } from '@tctony/acp-core/stdio'
import { Adapter } from './adapter/protocol'
import { readQuota } from './adapter/usage'
import { AppServer } from './app-server/client'

async function usage() {
  const server = new AppServer(() => {}, () => {})
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    server.close()
  }, 5000)
  try {
    await server.open({})
    const lines = await readQuota(server)
    if (!lines.length) throw new Error('No quota windows')
    console.log(lines.join('\n'))
  } catch {
    console.error('codex-acp usage:', timedOut ? 'timed out' : 'Unable to read account quota')
    process.exitCode = 1
  } finally {
    clearTimeout(timer)
    server.close()
  }
}

function config() {
  const raw = process.env.CODEX_CONFIG
  const options = raw ? JSON.parse(raw) : {}
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw new Error('Invalid CODEX_CONFIG')
  }
  for (const key of Object.keys(options)) {
    if (!['shell_environment_policy', 'model', 'model_reasoning_effort',
      'approval_policy', 'sandbox_mode'].includes(key)) {
      throw new Error('Unsupported CODEX_CONFIG key for shared app-server: ' + key)
    }
  }
  if (process.env.MODEL_PROVIDER) {
    throw new Error('Unsupported for shared app-server: MODEL_PROVIDER')
  }
  let auth
  if (process.env.DEFAULT_AUTH_REQUEST) {
    try {
      auth = JSON.parse(process.env.DEFAULT_AUTH_REQUEST)
    } catch {
      throw new Error('Invalid DEFAULT_AUTH_REQUEST')
    }
    if (!['api-key', 'chat-gpt', 'chat-gpt-device-code'].includes(auth?.methodId)) {
      throw new Error('Unsupported DEFAULT_AUTH_REQUEST for shared app-server')
    }
  }
  return { options, auth }
}

const args = process.argv.slice(2)
if (args.length === 1 && args[0] === '--version') {
  console.log(version)
} else if (args.length === 1 && ['usage', 'status'].includes(args[0])) {
  await usage()
} else if (args.length) {
  console.error('Usage: codex-acp [usage | status | --version]')
  process.exitCode = 1
} else {
  try {
    const { options, auth } = config()
    const { input, send } = stdio()
    const connection = new Connection(send)
    const adapter = new Adapter(connection, options, auth)
    for await (const line of input) {
      void connection.receive(line, (method, params) => adapter.call(method, params))
    }
    adapter.close()
  } catch (error) {
    const message = error instanceof SyntaxError ? 'Invalid CODEX_CONFIG' : (error as Error).message
    console.error('codex-acp:', message)
    process.exitCode = 1
  }
}
