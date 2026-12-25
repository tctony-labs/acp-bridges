// Inspect the actual client sockets after receiving the subscription headers.
require('node:diagnostics_channel').subscribe('http.client.response.finish', ({ request }) => {
  if (request.getHeader('content-type') !== 'application/connect+json') return
  const method = request.path.split('/').pop()
  console.error('subscription timeout', method, request.socket.timeout ?? 0)
})
