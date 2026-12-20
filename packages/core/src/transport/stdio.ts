import { createInterface } from 'node:readline'
import { once } from 'node:events'

export function stdio() {
  const input = createInterface({ input: process.stdin, crlfDelay: Infinity })
  let closed = false
  let writing = Promise.resolve()
  const stop = () => {
    if (closed) return
    closed = true
    input.close()
    process.stdin.destroy()
  }
  process.stdout.on('error', stop)
  process.stdin.on('error', stop)
  process.once('SIGTERM', stop)
  process.once('SIGINT', stop)

  function send(frame: object) {
    const line = JSON.stringify({ jsonrpc: '2.0', ...frame }) + '\n'
    writing = writing
      .then(async () => {
        if (!closed && !process.stdout.write(line)) {
          input.pause()
          await once(process.stdout, 'drain')
          if (!closed) input.resume()
        }
      })
      .catch(stop)
    return writing
  }

  return { input, send }
}
