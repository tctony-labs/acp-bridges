import { version } from '../package.json'
import { Connection } from '@tctony/acp-core/acp'
import { stdio } from '@tctony/acp-core/stdio'
import { Adapter } from './adapter/protocol'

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
} else if (args.length) {
  console.error('codex-acp: shared app-server cannot accept startup overrides')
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
