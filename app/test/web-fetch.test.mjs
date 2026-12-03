import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { connect } from 'node:net'
import { Duplex } from 'node:stream'
import { test } from 'node:test'
import { FETCH_CANCEL, FETCH_REQUEST } from 'chemclaw-bot/web-fetch-network'
import { createWebFetchBridge } from '../src/web-fetch.mjs'
import { startFetchProxy } from '../src/web-fetch-proxy.mjs'

const target = 'https://public.example/report'

test('temporary renderer has read-only policy and cleans its session after completion or cancellation', async () => {
  const partitions = []
  const proxyUrls = []
  const gates = {}
  const cleanup = []
  const windows = []
  const reading = Promise.withResolvers()
  const isolated = Object.assign(new EventEmitter(), {
    async setProxy(settings) { proxyUrls.push(settings) },
    webRequest: {
      onBeforeRequest(listener) { gates.request = listener },
      onHeadersReceived(listener) { gates.headers = listener },
    },
    setPermissionRequestHandler(listener) { gates.permission = listener },
    setPermissionCheckHandler(listener) { gates.check = listener },
    async closeAllConnections() { cleanup.push('connections') },
    async clearStorageData() { cleanup.push('storage') },
    async clearCache() { cleanup.push('cache') },
    async clearAuthCache() { cleanup.push('auth') },
  })
  class TestWindow {
    constructor(options) {
      this.options = options
      windows.push(this)
      this.webContents = Object.assign(new EventEmitter(), {
        setAudioMuted() {},
        setWebRTCIPHandlingPolicy(policy) { gates.rtc = policy },
        setWindowOpenHandler(handler) { gates.open = handler },
        async loadURL(url) {
          gates.headers({ url, resourceType: 'mainFrame', statusCode: 200, responseHeaders: { 'content-type': ['text/html'] } }, () => {})
          if (url.endsWith('/slow')) { reading.resolve(); return new Promise(() => {}) }
        },
        getURL: () => target,
        executeJavaScript: async () => ({ url: target, text: 'Synthetic market bulletin. '.repeat(12) }),
      })
    }
    isDestroyed() { return false }
    destroy() { cleanup.push('window') }
  }
  const bridge = createWebFetchBridge({
    BrowserWindow: TestWindow, session: { fromPartition(name) { partitions.push(name); return isolated } },
    startProxy: async () => ({ url: 'http://127.0.0.1:41000', close() { cleanup.push('proxy') } }),
  })
  const request = (id, url = target) => new Promise(resolve => bridge.handle({ type: FETCH_REQUEST, id, url }, resolve))
  const blocked = await request('bad', 'http://localhost/')
  assert.ok(blocked.error)
  assert.deepEqual(partitions, [])

  const response = await request('ok')
  assert.equal(response.result.body.kind, 'text')
  assert.equal(response.result.statusCode, 200)
  assert.equal(windows[0].options.webPreferences.sandbox, true)
  assert.equal(windows[0].options.webPreferences.nodeIntegration, false)
  assert.equal(windows[0].options.show, false)
  assert.equal(gates.rtc, 'disable_non_proxied_udp')
  assert.deepEqual(gates.open(), { action: 'deny' })
  assert.equal(gates.check(), false)
  assert.deepEqual(cleanup, ['proxy', 'window', 'connections', 'storage', 'cache', 'auth'])
  assert.equal(proxyUrls[0].proxyBypassRules, '<-loopback>')
  assert.ok(!partitions[0].startsWith('persist:'))

  const slow = request('slow', 'https://public.example/slow')
  await reading.promise
  const checked = details => new Promise(resolve => gates.request(details, resolve))
  assert.deepEqual(await checked({ url: target, method: 'GET', resourceType: 'mainFrame' }), { cancel: false })
  assert.deepEqual(await checked({ url: target, method: 'POST', resourceType: 'xhr' }), { cancel: true })
  bridge.handle({ type: FETCH_CANCEL, id: 'slow' }, () => {})
  assert.ok((await slow).error)
  assert.ok((await request('again')).result)
  assert.deepEqual(partitions, Array(3).fill(partitions[0]))
  bridge.close()
})

test('browser proxy dials the validated public address and refuses a nonpublic resolution', async t => {
  const controller = new AbortController()
  t.after(() => controller.abort())
  const dials = []
  const proxy = await startFetchProxy(controller.signal, {
    lookup: async host => [{ address: host === 'public.example' ? '8.8.8.8' : '127.0.0.1', family: 4 }],
    dial(options) {
      dials.push(options)
      const stream = new Duplex({ read() {}, write(_chunk, _encoding, callback) { callback() } })
      queueMicrotask(() => stream.emit('connect'))
      return stream
    },
  })
  const handshake = host => new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port: Number(new URL(proxy.url).port) })
    socket.on('error', reject)
    socket.setTimeout(3000, () => socket.destroy(new Error('proxy fixture timed out')))
    socket.once('connect', () => socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`))
    socket.once('data', bytes => { socket.destroy(); resolve(bytes.toString().split('\r\n')[0]) })
  })
  assert.match(await handshake('public.example'), /200 Connection Established/u)
  assert.match(await handshake('nonpublic.example'), /403 Forbidden/u)
  assert.deepEqual(dials, [{ host: '8.8.8.8', family: 4, port: 443 }])
})
