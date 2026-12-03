// HTTP-first page reads with a lazy, isolated desktop fallback. See NOTICE.
import { randomUUID } from 'node:crypto'
import { WebError } from '@deepseek-ai/dsh-web'
import { Agent, fetch } from 'undici'
import {
  BODY_CHARS, BROWSER_TIMEOUT_MS, FETCH_CANCEL, FETCH_REQUEST, FETCH_RESULT, publicAddresses, publicUrl,
} from './src/shared/web-fetch-network.js'

export const name = 'chemclaw-web-fetch'
export const inject = ['web']

const HTTP_TIMEOUT_MS = 12_000
const MAX_BODY_BYTES = 2_000_000
const REDIRECTS = new Set([301, 302, 303, 307, 308])
const error = (message, code = 'WEB_PROVIDER_ERROR') => new WebError(message, code)

function checkedUrl(value, code = 'WEB_BLOCKED_URL') {
  try { return publicUrl(value) } catch { throw error('Provide a public HTTP or HTTPS URL on its standard port', code) }
}

async function decode(response) {
  const type = response.headers.get('content-type') ?? ''
  const mime = type.split(';', 1)[0].trim().toLowerCase()
  const kind = mime === 'text/html' || mime === 'application/xhtml+xml' ? 'html' : 'text'
  if (mime && kind === 'text' && !/^(?:text\/|application\/(?:json|xml)$)/u.test(mime)) {
    await response.body?.cancel()
    throw error('The page returned an unsupported document type', 'WEB_UNSUPPORTED_CONTENT_TYPE')
  }
  const reader = response.body?.getReader()
  if (!reader) return { body: { kind, content: '' }, truncated: false }
  const chunks = []
  let bytes = 0
  let truncated = false
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = MAX_BODY_BYTES - bytes
      chunks.push(value.subarray(0, remaining))
      bytes += Math.min(remaining, value.byteLength)
      if (value.byteLength > remaining) { truncated = true; break }
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  const data = Buffer.concat(chunks, bytes)
  const charset = /charset\s*=\s*["']?([\w.-]+)/iu.exec(type)?.[1]
    ?? (kind === 'html' ? /<meta\b[^<>]*charset\s*=\s*["']?([\w.-]+)/iu.exec(data.subarray(0, 4096).toString('latin1'))?.[1] : undefined)
  let decoder
  try { decoder = new TextDecoder(charset) } catch { decoder = new TextDecoder() }
  const content = decoder.decode(data)
  return { body: { kind, content: content.slice(0, BODY_CHARS) }, truncated: truncated || content.length > BODY_CHARS }
}

async function fetchHttp(initial, signal, request, lookup) {
  const deadline = AbortSignal.timeout(HTTP_TIMEOUT_MS)
  const abort = signal ? AbortSignal.any([signal, deadline]) : deadline
  const dispatcher = new Agent({
    connect: {
      lookup(host, options, callback) {
        void publicAddresses(host, lookup).then(records => {
          abort.throwIfAborted()
          const matches = options.family ? records.filter(record => record.family === options.family) : records
          if (!matches.length) throw error('No public address in the requested address family')
          if (options.all) callback(null, matches)
          else callback(null, matches[0].address, matches[0].family)
        }).catch(callback)
      },
    },
  })
  try {
    let url = initial
    for (let hops = 0; ; hops += 1) {
      const response = await request(url, {
        dispatcher, signal: abort, redirect: 'manual', credentials: 'omit',
        headers: { 'user-agent': 'ChemClaw Web Fetch', accept: 'text/html, application/xhtml+xml, text/plain, application/json, application/xml' },
      })
      const location = response.headers.get('location')
      if (!REDIRECTS.has(response.status) || !location) {
        const result = await decode(response)
        return { url: url.href, statusCode: response.status, ...result }
      }
      await response.body?.cancel()
      if (hops >= 4) throw error('The webpage exceeded the redirect limit', 'WEB_REDIRECT_LIMIT')
      let target
      try { target = new URL(location, url) } catch { throw error('The webpage sent an invalid redirect') }
      url = checkedUrl(target.href, 'WEB_REDIRECT_BLOCKED')
    }
  } catch (cause) {
    if (signal?.aborted) throw error('Web fetch cancelled', 'WEB_ABORTED')
    if (deadline.aborted) throw error('HTTP fetch timed out', 'WEB_FETCH_TIMEOUT')
    if (cause instanceof WebError) throw cause
    if (cause?.cause?.code === 'WEB_BLOCKED_URL') throw error('The hostname did not resolve exclusively to public addresses', 'WEB_BLOCKED_URL')
    throw error('The public page could not be retrieved')
  } finally {
    await dispatcher.destroy()
  }
}

function visibleSample(html) {
  return html.slice(0, 16_384).replace(/<(script|style|template|noscript)\b[^<>]*>[\s\S]*?(?:<\/\1\s*>|$)/giu, ' ')
    .replace(/<[^<>]*>|&(?:nbsp|#160);/gu, ' ').replace(/\s+/gu, ' ').trim()
}

export function createFetchProvider({ request = fetch, lookup, browser } = {}) {
  return {
    id: name,
    available: () => true,
    async fetch({ url }, signal) {
      if (signal?.aborted) throw error('Web fetch cancelled', 'WEB_ABORTED')
      const result = await fetchHttp(checkedUrl(url), signal, request, lookup)
      const html = result.body.content
      if (!browser || result.statusCode < 200 || result.statusCode >= 300 || result.body.kind !== 'html'
        || !result.url.startsWith('https:') || !/<script[\s>]/iu.test(html)
        || !/(?:id=["'](?:app|root|__next|__nuxt)["']|data-reactroot\b)/iu.test(html)) return result
      const visible = visibleSample(html)
      if (visible.length >= 160) return result
      try {
        const rendered = await browser(result.url, signal)
        if (signal?.aborted) throw error('Web fetch cancelled', 'WEB_ABORTED')
        const finalUrl = checkedUrl(rendered?.url)
        if (finalUrl.protocol === 'https:' && rendered.statusCode >= 200 && rendered.statusCode < 300
          && rendered.body?.kind === 'text' && typeof rendered.body.content === 'string'
          && rendered.body.content.trim().length > visible.length + 80) return rendered
      } catch {
        if (signal?.aborted) throw error('Web fetch cancelled', 'WEB_ABORTED')
      }
      return result
    },
  }
}

export function createBrowserClient(channel = process) {
  if (typeof channel.send !== 'function') return undefined
  const pending = new Map()
  function receive(message) {
    if (message?.type !== FETCH_RESULT) return
    pending.get(message.id)?.(message.result, message.error)
  }
  return function render(url, signal) {
    if (signal?.aborted) return Promise.reject(error('Web fetch cancelled', 'WEB_ABORTED'))
    const id = randomUUID()
    return new Promise((resolve, reject) => {
      const finish = (result, reason) => {
        if (!pending.delete(id)) return
        if (!pending.size) channel.off('message', receive)
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        if (reason || !result) reject(error(reason || 'Isolated browser fetch failed'))
        else resolve(result)
      }
      const cancel = () => {
        try { channel.send({ type: FETCH_CANCEL, id }, () => {}) } catch {}
        finish(undefined, 'Isolated browser fetch stopped')
      }
      const timer = setTimeout(cancel, BROWSER_TIMEOUT_MS + 750)
      if (!pending.size) channel.on('message', receive)
      pending.set(id, finish)
      signal?.addEventListener('abort', cancel, { once: true })
      try {
        channel.send({ type: FETCH_REQUEST, id, url }, cause => {
          if (cause) finish(undefined, 'Isolated browser is unavailable')
        })
      } catch { finish(undefined, 'Isolated browser is unavailable') }
    })
  }
}

export function apply(ctx) {
  const browser = process.env.DS_BOT_APP === '1' && process.env.CHEMCLAW_BROWSER_SAFE_MODE !== '1'
    ? createBrowserClient()
    : undefined
  ctx.web.registerFetchProvider(createFetchProvider({ browser }))
}
