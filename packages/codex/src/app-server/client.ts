import { version } from '../../package.json'
import { execFile } from 'node:child_process'
import { once } from 'node:events'
import { connect } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import WebSocket from 'ws'
import type { Id } from '@tctony/acp-core/acp'

export type Wire = Record<string, any>

export class AppServer {
  private socket?: WebSocket
  private seq = 0
  private pending = new Map<number, {
    resolve: (result: Wire) => void
    reject: (error: Error) => void
  }>()
  private closed = false
  private abort = new AbortController()

  constructor(
    private receive: (frame: Wire) => void,
    private disconnected: () => void
  ) {}

  async open(info: Wire, start = true): Promise<void> {
    const home = process.env.CODEX_HOME || join(homedir(), '.codex')
    const path = join(home, 'app-server-control', 'app-server-control.sock')
    const socket = new WebSocket('ws://localhost/', {
      createConnection: () => connect(path),
      handshakeTimeout: 5000
    })
    this.socket = socket
    socket.on('error', () => socket.terminate())
    try {
      await once(socket, 'open')
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (!start || this.closed || (code !== 'ENOENT' && code !== 'ECONNREFUSED')) throw error
      await promisify(execFile)(process.env.CODEX_PATH || 'codex',
        ['app-server', 'daemon', 'start'], { signal: this.abort.signal, timeout: 15000 })
      return this.open(info, false)
    }
    let initialized = false
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.rejectPending()
      if (initialized && !this.closed) this.disconnected()
    })
    socket.on('message', data => {
      let frame
      try {
        frame = JSON.parse(data.toString())
      } catch {
        console.error('codex-acp: invalid app-server frame')
        return
      }
      if (!frame || typeof frame !== 'object') return
      if (frame.method) return this.receive(frame)
      const request = this.pending.get(frame.id)
      if (!request) return
      this.pending.delete(frame.id)
      if (frame.error) request.reject(new Error(frame.error.message))
      else request.resolve(frame.result ?? {})
    })
    try {
      await this.call('initialize', {
        clientInfo: { name: info.name || 'codex-acp', version: info.version || version,
          title: info.title || 'Codex ACP' },
        capabilities: { experimentalApi: true, requestAttestation: false }
      })
      initialized = true
    } catch (error) {
      socket.terminate()
      throw error
    }
  }

  call(method: string, params: Wire = {}): Promise<Wire> {
    const socket = this.socket
    if (socket?.readyState !== WebSocket.OPEN) return Promise.reject(new Error('Disconnected'))
    return new Promise((resolve, reject) => {
      const id = ++this.seq
      this.pending.set(id, { resolve, reject })
      socket.send(JSON.stringify({ id, method, params }))
    })
  }

  reply(id: Id, result: Wire) {
    if (this.socket?.readyState === WebSocket.OPEN) {
      this.socket.send(JSON.stringify({ id, result }))
    }
  }

  private rejectPending() {
    for (const { reject } of this.pending.values()) reject(new Error('Disconnected'))
    this.pending.clear()
  }

  close() {
    this.closed = true
    this.abort.abort()
    this.rejectPending()
    this.socket?.terminate()
  }
}
