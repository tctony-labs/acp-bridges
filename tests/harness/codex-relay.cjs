// Only used to record the reference CLI against the local test socket.
const net = require('node:net')
const path = require('node:path')
const WebSocket = require('node:module')
  .createRequire(path.resolve(__dirname, '../../packages/codex/package.json'))('ws')

if (process.argv[2] !== 'app-server') process.exit(2)
const socket = new WebSocket('ws://localhost/', {
  createConnection: () => net.connect(path.join(process.cwd(),
    'app-server-control', 'app-server-control.sock'))
})
socket.on('open', () => {
  const lines = require('node:readline').createInterface({ input: process.stdin })
  lines.on('line', line => socket.send(line))
  lines.on('close', () => socket.close())
})
socket.on('message', data => process.stdout.write(data + '\n'))
socket.on('close', () => process.stdin.destroy())
