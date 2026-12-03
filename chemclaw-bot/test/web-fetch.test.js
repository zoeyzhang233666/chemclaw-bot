import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { test } from 'node:test'
import { createBrowserClient, createFetchProvider } from '../web-fetch.js'
import { BODY_CHARS, FETCH_CANCEL, FETCH_REQUEST, FETCH_RESULT, publicAddresses } from '../src/shared/web-fetch-network.js'

const url = 'https://research.example/news'
const shell = '<html><div id="app"></div><script src="/news.js"></script></html>'
const report = 'A synthetic trade bulletin lists dates, grades, locations, and two market prices. '.repeat(8).trim()
const html = (body, status = 200) => new Response(body, { status, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
const read = provider => provider.fetch({ url })

test('public static, slow-to-render and blocked pages keep their distinct paths', async () => {
  let response = html(`<main>${report}</main>`)
  const calls = []
  const provider = createFetchProvider({
    request: async () => response,
    browser: async address => {
      calls.push(address)
      return { url: address, statusCode: 200, body: { kind: 'text', content: report }, truncated: false }
    },
  })
  assert.equal((await read(provider)).body.kind, 'html')
  response = html(shell)
  assert.deepEqual((await read(provider)).body, { kind: 'text', content: report })
  response = html(shell, 403)
  assert.equal((await read(provider)).statusCode, 403)
  assert.deepEqual(calls, [url])
})

test('auto fetch retains a short page if the browser returns less useful text or fails', async () => {
  const short = '<div id="app">Public information goes here</div><script src="/news.js"></script>'
  const makeProvider = browser => createFetchProvider({ request: async () => html(short), browser })
  const weakBrowser = async () => ({ url, statusCode: 200, body: { kind: 'text', content: 'Please wait' } })
  const brokenBrowser = async () => { throw new Error('no renderer') }
  assert.equal((await read(makeProvider(weakBrowser))).body.content, short)
  assert.equal((await read(makeProvider(brokenBrowser))).body.content, short)
})

test('direct reads cap bodies and recheck the target of every redirect', async () => {
  const calls = []
  const provider = createFetchProvider({ request: async address => {
    calls.push(address.href)
    if (calls.length === 1) return new Response(null, { status: 301, headers: { Location: 'https://public.example/final' } })
    return html('x'.repeat(BODY_CHARS + 80))
  } })
  const result = await read(provider)
  assert.deepEqual(calls, [url, 'https://public.example/final'])
  assert.equal(result.url, calls[1])
  assert.equal(result.body.content.length, BODY_CHARS)
  assert.equal(result.truncated, true)

  const refused = createFetchProvider({
    request: async () => new Response(null, { status: 302, headers: { Location: 'http://localhost/' } }),
  })
  await assert.rejects(read(refused), { code: 'WEB_REDIRECT_BLOCKED' })
  await assert.rejects(publicAddresses('public.example', async () => [
    { address: '8.8.8.8', family: 4 }, { address: '127.0.0.1', family: 4 },
  ]), /exclusively to public/u)
})

test('isolated browser IPC is request scoped and releases its listener on cancel', async () => {
  const channel = new EventEmitter()
  const sent = []
  channel.send = message => sent.push(message)
  const render = createBrowserClient(channel)
  const controller = new AbortController()
  const interrupted = assert.rejects(render(url, controller.signal), /stopped/u)
  assert.equal(sent[0].type, FETCH_REQUEST)
  const other = render(url)
  controller.abort()
  assert.equal(sent[2].type, FETCH_CANCEL)
  assert.equal(sent[2].id, sent[0].id)
  const result = { url, statusCode: 200, body: { kind: 'text', content: report } }
  channel.emit('message', { type: FETCH_RESULT, id: sent[1].id, result })
  await interrupted
  assert.deepEqual(await other, result)
  assert.equal(channel.listenerCount('message'), 0)
})
