// A bounded pool of ephemeral Electron sessions, adapted from DS Bot. See NOTICE.
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  BODY_CHARS, BROWSER_TIMEOUT_MS, FETCH_CANCEL, FETCH_REQUEST, FETCH_RESULT, publicUrl,
} from 'chemclaw-bot/web-fetch-network'
import { startFetchProxy } from './web-fetch-proxy.mjs'

const CAPTURE = `({ url: location.href, text: (document.body?.innerText ?? '').slice(0, ${BODY_CHARS + 1}) })`

function within(promise, signal) {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    if (signal.aborted) abort()
    else signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

function allowsRequest({ url, method, resourceType }) {
  if (!['GET', 'HEAD'].includes(method)) return false
  if (resourceType !== 'mainFrame' && /^(?:data:|blob:|about:blank$)/u.test(url)) return true
  try { return publicUrl(url).protocol === 'https:' } catch { return false }
}

export function createWebFetchBridge({ BrowserWindow, session, startProxy = startFetchProxy }) {
  const prefix = `chemclaw-fetch-${randomUUID()}`
  const free = [`${prefix}-0`, `${prefix}-1`]
  const active = new Map()
  let closed = false

  async function render(url, partition, signal) {
    let proxy
    let isolated
    let window
    let statusCode
    let documentOrigin
    const denyDownload = (_event, item) => item.cancel()
    try {
      proxy = await startProxy(signal)
      isolated = session.fromPartition(partition, { cache: false })
      await within(isolated.setProxy({
        mode: 'fixed_servers', proxyRules: proxy.url, proxyBypassRules: '<-loopback>',
      }), signal)
      isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false))
      isolated.setPermissionCheckHandler(() => false)
      isolated.on('will-download', denyDownload)
      isolated.webRequest.onBeforeRequest((details, callback) => callback({ cancel: !allowsRequest(details) }))
      isolated.webRequest.onHeadersReceived((details, callback) => {
        const main = details.resourceType === 'mainFrame'
        if (main) {
          statusCode = details.statusCode
          try { documentOrigin = publicUrl(details.url).origin } catch { documentOrigin = undefined }
        }
        const headers = Object.entries(details.responseHeaders ?? {})
        const attachment = headers.some(([key, values]) =>
          key.toLowerCase() === 'content-disposition' && values.some(value => /^\s*attachment\b/iu.test(value)))
        const readable = headers.some(([key, values]) =>
          key.toLowerCase() === 'content-type' && values.some(value => /^\s*(?:text\/html|application\/xhtml\+xml)\s*(?:;|$)/iu.test(value)))
        callback({ cancel: attachment || (main && details.statusCode >= 200 && details.statusCode < 300 && !readable) })
      })

      window = new BrowserWindow({
        show: false, focusable: false, skipTaskbar: true,
        webPreferences: {
          session: isolated, sandbox: true, contextIsolation: true, nodeIntegration: false, webviewTag: false,
          autoplayPolicy: 'document-user-activation-required',
        },
      })
      const contents = window.webContents
      contents.setAudioMuted(true)
      contents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp')
      contents.setWindowOpenHandler(() => ({ action: 'deny' }))
      contents.on('login', (event, _details, _auth, callback) => { event.preventDefault(); callback() })
      contents.on('select-client-certificate', (event, _url, _list, callback) => { event.preventDefault(); callback() })
      await within(contents.loadURL(url), signal)
      let captured
      let content = ''
      for (let i = 0; i < 4; i += 1) {
        captured = await within(contents.executeJavaScript(CAPTURE), signal)
        content = captured.text.trim()
        if (content.length >= 160 || i === 3) break
        await delay(250, undefined, { signal })
      }
      const final = publicUrl(captured.url)
      if (final.protocol !== 'https:' || final.origin !== documentOrigin || final.href !== publicUrl(contents.getURL()).href
        || !(statusCode >= 200 && statusCode < 300) || !content) return undefined
      return {
        url: final.href,
        statusCode,
        body: { kind: 'text', content: content.slice(0, BODY_CHARS) },
        truncated: content.length > BODY_CHARS,
      }
    } catch {
      return undefined
    } finally {
      proxy?.close()
      if (window && !window.isDestroyed()) window.destroy()
      if (isolated) {
        isolated.off('will-download', denyDownload)
        isolated.webRequest.onBeforeRequest(null)
        isolated.webRequest.onHeadersReceived(null)
        await isolated.closeAllConnections()
        await Promise.all([isolated.clearStorageData(), isolated.clearCache(), isolated.clearAuthCache()])
      }
    }
  }

  return {
    handle(message, send) {
      if (message?.type !== FETCH_REQUEST && message?.type !== FETCH_CANCEL) return false
      const { id } = message
      if (typeof id !== 'string' || id.length > 48) return true
      if (message.type === FETCH_CANCEL) { active.get(id)?.abort(); return true }
      if (active.has(id)) return true
      const reply = payload => { try { send({ type: FETCH_RESULT, id, ...payload }) } catch {} }
      let url
      try { url = publicUrl(message.url) } catch {}
      if (closed || free.length === 0 || url?.protocol !== 'https:') {
        reply({ error: 'No isolated browser is available for this page' })
        return true
      }
      const partition = free.pop()
      const controller = new AbortController()
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(BROWSER_TIMEOUT_MS)])
      active.set(id, controller)
      void render(url.href, partition, signal).then(result => {
        free.push(partition)
        reply(result && !signal.aborted ? { result } : { error: 'No readable content in the isolated browser' })
      }, () => {
        // A partition whose cleanup failed must never be handed to a later request.
        reply({ error: 'Isolated browser could not read this page' })
      }).finally(() => { active.delete(id) })
      return true
    },
    close() {
      closed = true
      for (const controller of active.values()) controller.abort()
    },
  }
}
