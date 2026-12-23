import { setTimeout as delay } from 'node:timers/promises'
import { Connection } from '@tctony/acp-core/acp'
import { stdio } from '@tctony/acp-core/stdio'
import { version } from '../package.json'
import { Account } from './account'
import { Host, HostError, leaderPid, socket } from './host'
import { Adapter } from './protocol'
import { autoRemote, remote } from './remote'

async function daemon(command: string) {
  const host = new Host(() => {})
  try {
    const info = await host.ready(command === 'start').catch(error => {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error
    })
    if (command === 'status' || command === 'start') {
      const pid = leaderPid()
      const state = info ? 'running (host ' + info.processPid +
        (pid ? ', leader ' + pid : '') + ')' : 'stopped'
      console.log(state + ' ' + socket)
      const tunnel = command === 'start' ? await autoRemote() : await remote('status')
      console.log('remote: ' + tunnel)
      return
    }
    const pid = leaderPid()
    if (!info) {
      if (pid) throw new HostError('Leader RPC unavailable. Could not verify shutdown')
      await remote('detach')
      return
    }
    const result = await host.call('ShutdownDaemon', {
      onlyIfNoRunningWork: true, reason: 'cursor-acp ' + command
    })
    if (!result.shutdownScheduled) throw new HostError('agent-host refused shutdown')
    await remote('detach')
    for (let i = 0; i < 100; i++) {
      await delay(100)
      // Grok exits its leader when the host shuts down. Never signal unrelated processes.
      if (pid && leaderPid() === pid) continue
      try {
        await host.ready(false)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === 'ENOENT' || code === 'ECONNREFUSED') return
        throw error
      }
    }
    throw new HostError('Timed out stopping agent-host')
  } finally {
    host.close()
  }
}

const [command, action, ...rest] = process.argv.slice(2)
try {
  if (command === undefined) {
    const { input, send } = stdio()
    const client = new Connection(send)
    const adapter = new Adapter(client)
    for await (const line of input) {
      void client.receive(line, (method, params) => adapter.call(method, params))
    }
    adapter.close()
  } else if (command === '--version' && !action) {
    console.log(version)
  } else if ((command === 'usage' || command === 'status') && !action) {
    const host = new Host(() => {})
    try {
      console.log(await new Account(host).usage())
    } finally {
      host.close()
    }
  } else if (command === 'remote' && !rest.length &&
      ['status', 'start', 'stop', 'restart'].includes(action)) {
    console.log('remote: ' + await remote(action))
  } else if (command === 'daemon' && !rest.length &&
      ['status', 'start', 'stop', 'restart'].includes(action)) {
    await daemon(action)
    if (action === 'restart') await daemon('start')
    if (action === 'stop') console.log('stopped ' + socket)
  } else {
    throw new HostError(
      'Usage: cursor-acp [--version | usage | status | (daemon|remote) status|start|stop|restart]'
    )
  }
} catch (error) {
  const reason = error instanceof HostError ? error.message : 'agent-host unavailable'
  console.error('cursor-acp:', reason)
  process.exitCode = 1
}
