import { createServer } from 'node:http'
import { connect } from 'node:net'
import { publicAddresses, publicUrl } from 'chemclaw-bot/web-fetch-network'

const MAX_TUNNELS = 12
const MAX_REQUESTS = 48
const MAX_TRANSFER_BYTES = 12_000_000

// Chromium uses this loopback-only proxy for HTTPS. Dial the verified public IP
// directly so a separate browser DNS lookup cannot change the destination.
export async function startFetchProxy(signal, { lookup, dial = connect } = {}) {
  const sockets = new Set()
  let attempts = 0
  let transferred = 0
  let activeTunnels = 0
  const server = createServer((_req, res) => { res.writeHead(405, { connection: 'close' }).end() })
  const track = socket => {
    sockets.add(socket)
    socket.once('close', () => { sockets.delete(socket) })
    socket.on('error', () => { socket.destroy() })
  }
  const close = () => {
    signal.removeEventListener('abort', close)
    server.close()
    for (const socket of sockets) socket.destroy()
  }
  server.on('connection', track)
  server.on('connect', async (request, client, head) => {
    if (signal.aborted || ++attempts > MAX_REQUESTS || activeTunnels >= MAX_TUNNELS) {
      client.destroy()
      return
    }
    let remote
    activeTunnels += 1
    client.once('close', () => { activeTunnels -= 1; remote?.destroy() })
    try {
      const authority = request.url ?? ''
      if (!/^(?:[\w.-]+|\[[a-f\d:]+\]):443$/iu.test(authority)) throw new Error('HTTPS required')
      const url = publicUrl(`https://${authority}`)
      const records = await publicAddresses(url.hostname, lookup)
      if (signal.aborted || client.destroyed) return
      const { address, family } = records.find(record => record.family === 4) ?? records[0]
      remote = dial({ host: address, family, port: 443 })
      track(remote)
      remote.once('close', () => client.destroy())
      remote.on('data', chunk => {
        transferred += chunk.length
        if (transferred > MAX_TRANSFER_BYTES) close()
      })
      remote.once('connect', () => {
        if (client.destroyed || signal.aborted) { remote.destroy(); return }
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) remote.write(head)
        client.pipe(remote).pipe(client)
      })
    } catch {
      if (!client.destroyed) client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    }
  })
  signal.throwIfAborted()
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    signal.throwIfAborted()
    signal.addEventListener('abort', close, { once: true })
    return { url: `http://127.0.0.1:${server.address().port}`, close }
  } catch (error) {
    close()
    throw error
  }
}
