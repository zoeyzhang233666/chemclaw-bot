// Electron main process: one window for the Bot team, served by the app's own DSH Host.
// The window loads the Host's loopback address as DSH Web does: DSH's sign-in sends the page's
// origin as the address the browser comes back to, and accepts only a loopback one.
import { app, BrowserWindow, WebContentsView, dialog, ipcMain, Menu, nativeImage, nativeTheme, powerMonitor, screen, session, shell as electronShell, Tray } from 'electron'
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { release } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { getDshRuntimeVersion } from '@deepseek-ai/dsh-app-boot'
import electronUpdater from 'electron-updater'
import { BotBrowserGuests, partitionOf } from './bot-browser.mjs'
import { browserFrameAssertion, browserRecoveryArgs, browserSafeMode } from './browser-recovery.mjs'
import { createCdpDiagnosticWriter } from './cdp-diagnostics.mjs'
import { BotViews, isBotId } from './bot-views.mjs'
import { importFromBrowser, listSources } from './browser-sources.mjs'
import { applyCookies, CookieImports } from './cookie-import.mjs'
import { parseCookieFile } from './cookie-parse.mjs'
import { downloadSaver } from './downloads.mjs'
import { canonicalExecPath } from './canonical-path.mjs'
import { watchAppPath } from './app-path.mjs'
import { MAC_INSTALL_TEXT, prepareMacInstall } from './mac-install.mjs'
import { chooseLocations, localeText, programFolder, saveLocations, text } from './first-run.mjs'
import { hostPort } from './host-port.mjs'
import { HostProcess } from './host-process.mjs'
import { watchRenderer } from './renderer-recovery.mjs'
import { copySessions, findTeam, importTeam, teamInUse, userDshHome } from './import.mjs'
import { copyData, moveProblem } from './move-data.mjs'
import { editLocations } from './locations-dialog.mjs'
import { CHECK_PROFILE, PROFILE } from './profile.mjs'
import { createShell, SHELL_TEXT } from './shell.mjs'
import { createComputerIndicator, indicatorHtml } from './computer-indicator.mjs'
import { createComputerCursor } from './computer-cursor.mjs'
import { preparePreviewSandboxAcl } from './preview-sandbox-acl.mjs'
import { ensureOfficePreviewRuntime } from './office-preview-runtime.mjs'
import { createDeferredPrompt } from './update-prompt.mjs'
import { UPDATE_TEXT, updatesEnabled, watchReleases, watchUpdates } from './updates.mjs'
import { CAPTION_HEIGHT, cssColor, micaAvailable, nativeThemeSource } from './window-frame.mjs'

const IPC = {
  caption: 'chemclaw:caption-colors', nativeTheme: 'chemclaw:native-theme', fullscreen: 'chemclaw:fullscreen',
  dataLocation: 'chemclaw:data-location', moveData: 'chemclaw:move-data', teamWorkspace: 'chemclaw:team-workspace',
  browserAcquire: 'chemclaw:browser-acquire', browserRelease: 'chemclaw:browser-release', browserForget: 'chemclaw:browser-forget',
  browserViewChanged: 'chemclaw:browser-view-changed', browserViewCreate: 'chemclaw:browser-view-create',
  browserViewSync: 'chemclaw:browser-view-sync', browserViewPlace: 'chemclaw:browser-view-place',
  browserViewNavigate: 'chemclaw:browser-view-navigate', browserViewCommand: 'chemclaw:browser-view-command',
  browserViewFocus: 'chemclaw:browser-view-focus', browserViewRead: 'chemclaw:browser-view-read',
  browserViewClose: 'chemclaw:browser-view-close', browserViewHold: 'chemclaw:browser-view-hold',
  browserImportSources: 'chemclaw:browser-import-sources', browserImportPick: 'chemclaw:browser-import-pick',
  browserImportLive: 'chemclaw:browser-import-live', browserImportApply: 'chemclaw:browser-import-apply', browserImportCancel: 'chemclaw:browser-import-cancel',
  idleSeconds: 'chemclaw:idle-seconds', computer: 'chemclaw:computer', computerAction: 'chemclaw:computer-action', computerCursor: 'chemclaw:computer-cursor',
  updateStatus: 'chemclaw:update-status', updateCheck: 'chemclaw:update-check', updateInstall: 'chemclaw:update-install',
}
const MOVE_PROBLEMS = { drive: 'moveDrive', nested: 'moveNested', workspace: 'moveWorkspace', program: 'inProgram', notEmpty: 'moveNotEmpty' }
const UPDATE_CHECK_WAIT_MS = 15_000
const UPDATE_DOWNLOAD_WAIT_MS = 15 * 60_000

const here = dirname(fileURLToPath(import.meta.url))
const assets = join(here, '..', 'assets')
// Drawn by scripts/icon.mjs. Windows takes the .ico for its several sizes.
const iconFile = join(assets, process.platform === 'win32' ? 'icon.ico' : 'icon.png')
// The tray icon of this platform: Windows takes the .ico, macOS the template and its @2x,
// Linux the plain png.
// Windows 11 draws Mica behind the page; mica.css lets it through the sidebar.
const mica = micaAvailable(process.platform, release())
if (process.env.DS_BOT_SHELL_DATA) app.setPath('userData', process.env.DS_BOT_SHELL_DATA)

let mainWindow
let host
let pageFetch
// The Host's loopback origin, which the window loads.
let origin
let hostStop
let updates
let stopping = false
let stopped = false
let failed = false
let browserRecoveryPending = false
let appPath
let appPathRecoveryPending = false
let places
// The Host answered and the window may talk to it without the launch URL.
let hostReady = false
// The Host's launch URL: the first window trades it for the Host's cookie.
let launchUrl
// The first load of the Host, which mints that cookie. It ends when the first load came
// through (true) or when it never did (false).
let bootstrap
// The launch URL is good for one use only: once a browser has carried it, no browser
// carries it again.
let tokenSpent = false
// The download handler of the app's session is bound once, not once per window.
let downloadsBound = false
const rendererRecovery = new WeakMap()
// Quitting while a first-run dialog is open stops the first run, and during the copy (of the
// first run or of a data move) it waits for the copy to stop at a safe point, so that it leaves
// no half team and no temporary copy.
let choosing
let copying
const copyAbort = new AbortController()
const browserGuests = new BotBrowserGuests({ session, origin: () => origin, devTools: !app.isPackaged })
let botViews
const cookieImports = new CookieImports()
const IMPORT_FILE_MAX = 32 * 1024 * 1024
// The window and the tray: closing the window hides it, the tray is the way back to it and
// the tray's Quit is the one ordinary way out.
const shell = createShell({
  electron: { app, Menu, Tray, powerMonitor },
  platform: process.platform,
  messages: () => localeText(SHELL_TEXT),
  trayImage: () => trayImage(),
  window: () => mainWindow,
  build: () => rebuildWindow(),
  reveal: (target) => {
    if (failed) return
    // macOS: the application menu's Hide hides the app itself, so it comes back first.
    if (process.platform === 'darwin') app.show()
    target.show()
    target.focus()
    void rendererRecovery.get(target)?.recover()
  },
  quit: () => { app.quit() },
  computer: (kind, botId) => { mainWindow?.webContents.send(IPC.computerAction, { kind, botId }) },
  busy: () => choosing !== undefined || copying !== undefined,
  // Before the first run has chosen its places there is no window to show, and before the
  // first load of the Host there is no address to load.
  ready: () => !appPathRecoveryPending && appPath?.check() !== false && places !== undefined && origin !== undefined && bootstrap !== undefined,
  notice: { marker: () => join(app.getPath('userData'), 'tray-close-acknowledged'), show: (options) => dialog.showMessageBox(options) },
  // Without a tray the close asks whether the app should end.
  fallback: { show: (options) => dialog.showMessageBox(options) },
})
// The tray icon goes away with the app, and a late answer to the close notice hides nothing.
const computerIndicator = createComputerIndicator({
  BrowserWindow, screen, html: indicatorHtml, ipcMain,
  preload: join(here, 'computer-indicator-preload.cjs'),
  onAction: (kind, botId) => { mainWindow?.webContents.send(IPC.computerAction, { kind, botId }) },
})
const computerCursor = createComputerCursor({ BrowserWindow, screen, platform: process.platform })
ipcMain.on(IPC.computer, (event, entries) => {
  if (event.sender !== mainWindow?.webContents) return
  const rows = Array.isArray(entries?.rows) ? entries.rows : []
  const labels = entries?.labels ?? {}
  computerIndicator.update({ rows, labels })
  shell.setComputer(rows)
})
ipcMain.handle(IPC.idleSeconds, event => event.sender === mainWindow?.webContents ? powerMonitor.getSystemIdleTime() : 0)
ipcMain.on(IPC.computerCursor, (event, cursor) => {
  if (event.sender !== mainWindow?.webContents) return
  void computerCursor.update(cursor)
})
app.once('will-quit', () => { computerIndicator.dispose(); computerCursor.dispose(); appPath?.dispose(); shell.dispose(); botViews?.dispose(); updates?.stop() })


if (!app.isPackaged && process.send) process.on('message', message => {
  if (message?.type === 'chemclaw-dev-quit') app.quit()
  if (message?.type === 'chemclaw-dev-reload') void stopHost().then(() => app.exit(75))
})

// A packaged app started through an 8.3 short path or a junction restarts once on the
// canonical path: the lock below and every path the Host sees then agree with the long
// form, and the profile patch layer stops mixing the two.
const canonical = app.isPackaged ? canonicalExecPath(process.execPath) : undefined
if (canonical !== undefined) {
  app.relaunch({ execPath: canonical, args: process.argv.slice(1) })
  app.exit(0)
} else if (!app.requestSingleInstanceLock()) {
  app.exit(0)
} else {
  app.on('second-instance', () => { if (appPath?.check() !== false) shell.open() })
  app.on('before-quit', (event) => {
    if (choosing !== undefined) {
      // A first-run dialog is open: the quit waits for it, and the app goes on meanwhile.
      event.preventDefault()
      shell.cancelQuit()
      choosing.abort()
      return
    }
    if (copying !== undefined) {
      // A copy is under way: it stops at a safe point, and the app goes on meanwhile.
      event.preventDefault()
      shell.cancelQuit()
      if (copyAbort.signal.aborted) return
      copyAbort.abort()
      void copying.finally(() => { copying = undefined; app.quit() })
      return
    }
    // The app is on its way out: the window may close for good.
    shell.beginQuit()
    if (stopped || host === undefined) return
    event.preventDefault()
    // The Host is already stopping: the quit follows it.
    if (stopping) { void (hostStop ?? Promise.resolve()).then(() => { app.quit() }); return }
    void stopHost().then(() => { app.quit() })
  })
  app.whenReady().then(async () => {
    if (!await prepareMacInstall({ app, dialog, messages: localeText(MAC_INSTALL_TEXT) })) return
    appPath = watchAppPath({ app, onInvalid: handleAppPathChange })
    if (!appPath.check()) return
    shell.install()
    await start()
  }).catch(fail)
}

async function handleAppPathChange() {
  if (appPathRecoveryPending) return
  appPathRecoveryPending = true
  shell.beginQuit()
  mainWindow?.hide()
  choosing?.abort()
  copyAbort.abort()
  try {
    await copying?.catch(error => { console.error(error) })
    copying = undefined
    await stopHost()
    const t = localeText({
      en: { message: 'ChemClaw was moved or replaced while running.', detail: 'ChemClaw has stopped its team to avoid a crash. Quit and reopen ChemClaw from Applications. Saved conversations stay in their data folder. Check interrupted work before asking a Bot to repeat it.', quit: 'Quit' },
      zh: { message: 'ChemClaw 在运行期间被移动或替换。', detail: 'ChemClaw 已停止团队以避免闪退。请退出，再从“应用程序”打开 ChemClaw。已保存的对话仍在原数据目录；让 Bot 重试前，请先核对中断的工作。', quit: '退出' },
    })
    await dialog.showMessageBox({ type: 'warning', title: 'ChemClaw', message: t.message, detail: t.detail, buttons: [t.quit], defaultId: 0, cancelId: 0, noLink: true })
  } catch (error) {
    console.error(error)
  } finally {
    app.quit()
  }
}

function handleHostFailure(error) {
  // The Playwright event assertion can escape its browser tool and kill the DSH
  // child. Relaunch this one run with the browser plugin isolated; do not swallow
  // other Host errors or loop if the fallback also fails.
  if (!appPathRecoveryPending && !browserRecoveryPending && !browserSafeMode() && !stopping && !choosing && !copying && browserFrameAssertion(error)) {
    browserRecoveryPending = true
    console.warn('ChemClaw: DSH browser frame assertion; restarting once without browser automation.')
    try {
      app.relaunch({ args: browserRecoveryArgs(process.argv.slice(1)) })
      app.quit()
      return
    } catch (relaunchError) {
      browserRecoveryPending = false
      console.error('ChemClaw: browser recovery relaunch failed:', relaunchError)
    }
  }
  void fail(error)
}

function stopHost() {
  stopping = true
  void pageFetch?.then(bridge => bridge.close()).catch(() => {})
  pageFetch = undefined
  hostStop ??= (host?.stop() ?? Promise.resolve()).catch((error) => { console.error(error) }).finally(() => { stopped = true })
  return hostStop
}

async function start() {
  appPath?.assertAvailable()
  choosing = new AbortController()
  const where = await chooseLocations(choosing.signal).finally(() => { choosing = undefined })
  if (where.quit) { app.exit(0); return }
  appPath?.assertAvailable()
  places = { dataDir: where.dataDir, workspace: where.workspace }
  // This MUST happen in the Electron parent before booting the DSH Host:
  // later Bot plugin initialization is too late for the first sandbox setup.
  if (!app.isPackaged) {
    const sandboxAcl = preparePreviewSandboxAcl({ workspace: where.workspace })
    if (sandboxAcl.status === 'granted') console.info('ChemClaw: prepared Windows preview workspace ACL for DSH workspace-write.')
    if (sandboxAcl.status === 'error') console.warn('ChemClaw: preview workspace ACL check failed:', sandboxAcl.message)
  }
  // The entry CMD picker may be an older revision; only the selected Electron
  // app knows whether this PR needs a pinned Office payload. Prepare before Host.
  await ensureOfficePreviewRuntime({ packaged: app.isPackaged, appDir: join(here, '..') })
  const port = await hostPort(join(app.getPath('userData'), 'host-port.json'))
  appPath?.assertAvailable()
  origin = `http://127.0.0.1:${String(port)}`
  botViews = new BotViews({ window: () => mainWindow, WebContentsView, guests: browserGuests,
    assertAvailable: () => appPath?.assertAvailable(),
    origin: () => origin, devTools: !app.isPackaged, statePath: join(app.getPath('userData'), 'bot-views.json'),
    onChange: state => mainWindow?.webContents.send(IPC.browserViewChanged, state),
    onDiagnostic: createCdpDiagnosticWriter(join(app.getPath('userData'), 'cdp-frame-diagnostics.log'), {
      onError: error => console.warn('ChemClaw: CDP diagnostics could not be written:', error?.code ?? error?.name),
    }),
  })
  const pnpm = join(app.getAppPath(), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
  const profileDir = join(where.dataDir, 'profiles', PROFILE)
  mkdirSync(profileDir, { recursive: true })
  const newHost = () => {
    appPath?.assertAvailable()
    const runtimeDir = app.isPackaged ? process.resourcesPath : join(here, '..', 'build', 'runtime')
    return new HostProcess({
      entry: join(here, 'host.mjs'),
      cwd: profileDir,
      env: {
        ...process.env, DSH_HOME: where.dataDir, DS_BOT_PORT: String(port), DS_BOT_APP: '1',
        CHEMCLAW_BROWSER_SAFE_MODE: browserSafeMode() ? '1' : '0', DS_BOT_USER_DSH_HOME: userDshHome(),
        DS_BOT_RUNTIME_DIR: runtimeDir, CHEMCLAW_OFFICE_RUNTIME_DIR: runtimeDir,
        ...(app.isPackaged && process.platform === 'darwin'
          ? { DS_BOT_COMPUTER_HELPER_HOME: join(app.getPath('userData'), 'computer-use') }
          : {}),
        ...(where.workspace ? { DS_BOT_WORKSPACE: where.workspace } : {}),
      },
      pnpm,
      onFailure: handleHostFailure,
    })
  }
  // A failed check is not a failed start: start() rejects, and the copy goes on unchecked.
  const newCheck = (home, list) => {
    appPath?.assertAvailable()
    const cwd = join(home, 'profiles', CHECK_PROFILE)
    mkdirSync(cwd, { recursive: true })
    return new HostProcess({ entry: join(here, 'host.mjs'), cwd, env: { ...process.env, DSH_HOME: home, DS_BOT_CHECK: list }, pnpm, onFailure: () => {} })
  }
  const ready = (async () => {
    let copied
    if (where.import) {
      copying = copyTeam(where, newHost, newCheck, copyAbort.signal)
      copied = await copying
      copying = undefined
    }
    if (copied === 'quit') app.exit(0)
    // The window may be waiting for the Host; it goes away with the app.
    if (copied !== undefined) return new Promise(() => {})
    // Not during the import, which a restart would cut short; before the Host, so that an
    // update can still come when this version's Host does not start.
    updates = startUpdates()
    host = newHost()
    const activeHost = host
    host.onMessage(message => {
      if (message?.type === 'chemclaw:web-fetch' || message?.type === 'chemclaw:web-fetch-cancel') {
        if (stopping || browserSafeMode() || host !== activeHost) return
        pageFetch ??= import('./web-fetch.mjs').then(({ createWebFetchBridge }) => createWebFetchBridge({ BrowserWindow, session }))
          .catch(error => { pageFetch = undefined; throw error })
        void pageFetch.then(bridge => {
          if (!stopping && host === activeHost) bridge.handle(message, payload => activeHost.send(payload))
        }).catch(() => activeHost.send({
          type: 'chemclaw:web-fetch-result', id: message.id, error: 'Isolated browser is unavailable',
        }))
        return
      }
      if (message?.type === 'chemclaw:github-proxies' && typeof message.id === 'string') {
        const resolve = async url => {
          try { return await session.defaultSession.resolveProxy(url) } catch { return undefined }
        }
        void Promise.all([
          resolve('https://api.github.com/'),
          resolve('https://raw.githubusercontent.com/'),
        ]).then(([api, raw]) => activeHost.send({
          type: 'chemclaw:github-proxies-response', id: message.id, routes: { api, raw },
        }))
        return
      }
      if (message?.type !== 'chemclaw:browser-endpoint' || typeof message.id !== 'string' || !isBotId(message.botId)) return
      const downloadRoots = message.downloadRoots
      if (!Array.isArray(downloadRoots) || downloadRoots.length > 4 || !Array.from(downloadRoots).every(root => typeof root === 'string' && isAbsolute(root))) {
        host?.send({ type: 'chemclaw:browser-endpoint-response', id: message.id, error: 'Could not create the browser endpoint.' })
        return
      }
      void botViews.endpoint(message.botId, { downloadRoots }).then(url => {
        host?.send({ type: 'chemclaw:browser-endpoint-response', id: message.id, url })
      }).catch(() => host?.send({ type: 'chemclaw:browser-endpoint-response', id: message.id, error: 'Could not create the browser endpoint.' }))
    })
    return host.start()
  })()
  ready.catch(fail)
  // A throwaway run (DS_BOT_HOME) keeps its folders where it was told.
  const fixed = Boolean(process.env.DS_BOT_HOME)
  const updateStatus = () => ({ current: app.getVersion(), enabled: false, phase: 'idle', ...updates?.status(),
    ...(!app.isPackaged && process.env.CHEMCLAW_SOURCE_REVISION ? { preview: { branch: process.env.CHEMCLAW_SOURCE_BRANCH || 'source', revision: process.env.CHEMCLAW_SOURCE_REVISION } } : {}),
  })
  // Cookie imports: a file or an installed browser's profile is parsed or harvested into a
  // pending set first; only apply (the user's confirm) writes into the Bot's partition.
  ipcMain.handle(IPC.browserImportSources, (event) => {
    assertWindow(event)
    return listSources()
  })
  ipcMain.handle(IPC.browserImportPick, async (event) => {
    assertWindow(event)
    const picked = await dialog.showOpenDialog(mainWindow, {
      properties: ['openFile'],
      filters: [{ name: 'Cookie files', extensions: ['txt', 'json', 'cookies'] }, { name: 'All files', extensions: ['*'] }],
    })
    if (picked.canceled || !picked.filePaths[0]) return { canceled: true }
    const buffer = await readFile(picked.filePaths[0])
    if (buffer.length > IMPORT_FILE_MAX) return { error: 'too-large' }
    const parsed = parseCookieFile(buffer)
    if (!parsed.ok) return { error: parsed.error ?? 'unreadable', format: parsed.format }
    return cookieImports.store(parsed, { kind: 'file', label: basename(picked.filePaths[0]) })
  })
  ipcMain.handle(IPC.browserImportLive, async (event, sourceId, close) => {
    assertWindow(event)
    const source = (await listSources()).find((item) => item.id === sourceId)
    if (!source) throw new Error('ChemClaw: an unknown browser profile')
    let outcome
    try {
      outcome = await importFromBrowser(source, { close: close === true })
    } catch (error) {
      if (error?.code === 'app-bound') return { error: 'app-bound' }
      throw error
    }
    if (outcome.running) return { running: true, label: source.label, kind: source.kind }
    const result = {
      format: 'live', entries: outcome.result.cookies.length + outcome.result.skipped.length,
      cookies: outcome.result.cookies, skipped: outcome.result.skipped, warnings: [], info: {},
    }
    return { ...cookieImports.store(result, { kind: source.kind, label: source.label }), restarted: outcome.restarted }
  })
  ipcMain.handle(IPC.browserImportApply, async (event, key, id) => {
    assertWindow(event)
    if (typeof key !== 'string' || !key.startsWith('bot:') || !isBotId(key.slice(4))) throw new Error('ChemClaw: a Bot storage key is required')
    const pending = cookieImports.take(typeof id === 'string' ? id : '')
    if (!pending) throw new Error('ChemClaw: this import is no longer pending')
    const storage = session.fromPartition(partitionOf(key))
    return applyCookies(storage, pending.cookies)
  })
  ipcMain.handle(IPC.browserImportCancel, (event, id) => {
    assertWindow(event)
    if (typeof id === 'string') cookieImports.drop(id)
  })
  ipcMain.handle(IPC.updateStatus, event => { assertWindow(event); return updateStatus() })
  ipcMain.handle(IPC.updateCheck, async event => {
    assertWindow(event)
    await updates?.check()
    return updateStatus()
  })
  ipcMain.handle(IPC.updateInstall, async event => {
    assertWindow(event)
    if (updates?.status().phase === 'ready') await updates.install()
    else if (process.platform === 'darwin') {
      const found = await updates?.latest()
      if (found) await electronShell.openExternal(found.page)
    }
  })
  // ds-bot's Bot browsers: one webview per lease, in the storage of the Bot's key.
  ipcMain.handle(IPC.browserAcquire, (event, key) => {
    assertWindow(event)
    return browserGuests.acquire(event.sender, key)
  })
  ipcMain.handle(IPC.browserRelease, (event, lease) => {
    assertWindow(event)
    return browserGuests.release(event.sender, lease)
  })
  ipcMain.handle(IPC.browserForget, (event, key) => {
    assertWindow(event)
    const botId = typeof key === 'string' && key.startsWith('bot:') ? key.slice(4) : ''
    return Promise.resolve(botId === '' ? undefined : botViews.forget(botId)).then(() => browserGuests.forget(event.sender, key))
  })
  ipcMain.handle(IPC.browserViewCreate, (event, botId, tabId, url) => {
    assertWindow(event)
    return botViews.create(String(botId), { tabId: String(tabId), ...(typeof url === 'string' && url !== '' ? { url } : {}) }).tabId
  })
  ipcMain.handle(IPC.browserViewSync, (event, botId) => {
    assertWindow(event)
    return botViews.sync(String(botId))
  })
  ipcMain.handle(IPC.browserViewPlace, (event, tabId, rect, visible) => { assertWindow(event); return botViews.place(String(tabId), rect, visible === true) })
  ipcMain.handle(IPC.browserViewNavigate, (event, botId, tabId, url) => { assertWindow(event); return botViews.operate(String(botId), 'navigate', { tabId: String(tabId), url }) })
  ipcMain.handle(IPC.browserViewCommand, (event, botId, tabId, command) => { assertWindow(event); return botViews.operate(String(botId), 'command', { tabId: String(tabId), command }) })
  ipcMain.handle(IPC.browserViewFocus, (event, botId, tabId) => { assertWindow(event); return botViews.operate(String(botId), 'focus', { tabId: String(tabId) }) })
  ipcMain.handle(IPC.browserViewRead, (event, botId, tabId, script) => { assertWindow(event); return botViews.operate(String(botId), 'read', { tabId: String(tabId), script }) })
  ipcMain.handle(IPC.browserViewClose, (event, botId, tabId) => { assertWindow(event); return botViews.operate(String(botId), 'close', { tabId: String(tabId) }) })
  ipcMain.handle(IPC.browserViewHold, (event, botId, held) => { assertWindow(event); return botViews.hold(String(botId), held === true) })
  ipcMain.handle(IPC.dataLocation, (event) => {
    assertWindow(event)
    return { path: places.dataDir, fixed }
  })
  ipcMain.handle(IPC.moveData, (event, workspace) => {
    assertWindow(event)
    return fixed ? false : moveData(typeof workspace === 'string' && isAbsolute(workspace) ? workspace : places.workspace)
  })
  // The plugin keeps the team workspace; the app remembers it for its own checks.
  ipcMain.on(IPC.teamWorkspace, (event, path) => {
    if (fixed || !fromWindow(event) || typeof path !== 'string' || !isAbsolute(path)) return
    places = { ...places, workspace: path }
    saveLocations(places)
  })
  if (process.platform === 'win32') {
    // Windows ignores the alpha of the caption buttons' color, so they take the opaque color
    // of the surface under them, which the page measures.
    ipcMain.on(IPC.caption, (event, color, symbolColor) => {
      if (fromWindow(event) && cssColor(color) && cssColor(symbolColor)) mainWindow.setTitleBarOverlay({ color, symbolColor })
    })
    // Mica and the caption buttons follow the app's theme, not only the system's.
    ipcMain.on(IPC.nativeTheme, (event, source) => {
      const value = nativeThemeSource(source)
      if (fromWindow(event) && value !== undefined) nativeTheme.themeSource = value
    })
  }

  setMenu()
  // A packaged app has the icon in its bundle; Electron's own run shows Electron's.
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(iconFile)
  createWindow()
  // The launch URL trades its token for the Host's cookie and goes on to the page. The cookie
  // is there once that load came through. The token is good for one browser only: it is spent
  // as soon as a window carries it.
  bootstrap = (async () => {
    const { url } = await ready
    launchUrl = url
    const win = mainWindow
    if (win === undefined) return false
    appPath?.assertAvailable()
    tokenSpent = true
    await win.loadURL(url)
    hostReady = true
    return true
  })().catch(() => false)
}

// The Host starts once on the new data location first: DSH then sets up its project list
// without the copied Sessions' folders, so the old team's folders are not offered as projects.
// Before that, the app's own DSH reads every chat of the team once: a newer DSH can write
// records that this one refuses while the log format stays the same. Such a chat stops the
// copy, as a newer log format does; 'quit' means the user updates ChemClaw first, and
// 'stopped' that the app quit during the copy.
async function copyTeam(where, newHost, newCheck, signal) {
  const unreadable = await checkTeam(where, newCheck, signal)
  if (signal.aborted) return 'stopped'
  if (unreadable > 0) {
    const t = text()
    const { response } = await dialog.showMessageBox({ type: 'warning', title: 'ChemClaw', noLink: true, message: t.newer(unreadable), buttons: [t.quit, t.startEmpty], defaultId: 0, cancelId: 0, signal })
    if (signal.aborted) return 'stopped'
    if (response === 0) return 'quit'
    saveLocations(where)
    return undefined
  }
  const warm = newHost()
  host = warm
  const stopWarm = () => { void warm.stop() }
  signal.addEventListener('abort', stopWarm, { once: true })
  try {
    await warm.start()
    if (signal.aborted) return 'stopped'
    mainWindow?.setProgressBar(2)
    await warm.stop()
    host = undefined
    const summary = await importTeam({ ...where.import, to: where.dataDir, workspace: where.workspace, dsh: getDshRuntimeVersion(), signal })
    console.log(`ChemClaw: copied ${String(summary.bots)} Bots and ${String(summary.sessions)} Sessions from ${summary.from}`)
  } catch (error) {
    if (signal.aborted) return 'stopped'
    console.error(error)
    await dialog.showMessageBox({ type: 'warning', title: 'ChemClaw', message: text().failed(error instanceof Error ? error.message : String(error)), signal })
    if (signal.aborted) return 'stopped'
  } finally {
    signal.removeEventListener('abort', stopWarm)
    mainWindow?.setProgressBar(-1)
  }
  saveLocations(where)
  return undefined
}

// A copy of the chats in a DSH home of its own, so that nothing of the check stays in the data.
async function checkTeam(where, newCheck, signal) {
  // A run that was killed can leave its temporary check home behind.
  for (const name of readdirSync(where.dataDir).filter(entry => /^\.import-check-\d+$/u.test(entry))) {
    await rm(join(where.dataDir, name), { recursive: true, force: true }).catch((error) => { console.error(error) })
  }
  const home = join(where.dataDir, `.import-check-${String(Date.now())}`)
  try {
    const found = findTeam(where.import.from)
    const ids = found === undefined ? [] : await copySessions(where.import.from, found.team, home, signal)
    if (ids.length === 0) return 0
    mainWindow?.setProgressBar(2)
    const list = join(home, 'check.json')
    writeFileSync(list, JSON.stringify(ids))
    const check = newCheck(home, list)
    const stop = () => { void check.stop() }
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const { unreadable } = await check.start()
      if (unreadable.length > 0) console.warn(`ChemClaw: this DSH cannot read ${unreadable.join(', ')}`)
      return unreadable.length
    } finally {
      signal.removeEventListener('abort', stop)
      await check.stop()
    }
  } catch (error) {
    if (!signal.aborted) console.error('ChemClaw: the chats were not checked before the copy:', error)
    return 0
  } finally {
    mainWindow?.setProgressBar(-1)
    await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch((error) => { console.error(error) })
  }
}

// The data moves as a copy while the Host is stopped, and the app starts again on the new
// folder; after a failed copy it starts again on the old one. The old folder stays.
async function moveData(workspace) {
  if (copying !== undefined || stopping || mainWindow === undefined) return false
  const t = text()
  const owner = mainWindow
  const dshHome = userDshHome()
  const initial = { dataDir: places.dataDir, workspace: workspace ?? places.workspace ?? '' }
  const chosen = await editLocations(initial, value => {
    if (value.dataDir === places.dataDir) return undefined
    if (!isAbsolute(value.dataDir)) return '请输入完整的文件夹路径。'
    const problem = moveProblem({ from: places.dataDir, to: value.dataDir, workspace: initial.workspace || undefined, dshHome, program: app.isPackaged ? programFolder() : undefined })
    return problem === 'dsh' ? t.inDsh(dshHome) : problem ? t[MOVE_PROBLEMS[problem]] : undefined
  }, copyAbort.signal, { workspaceReadOnly: true })
  if (chosen.dataDir === places.dataDir || stopping) return false
  const to = resolve(chosen.dataDir)
  // The team workspace can move while a dialog is open; the window tells the latest one.
  const refused = async () => {
    for (const current of new Set([workspace, places.workspace])) {
      const problem = moveProblem({ from: places.dataDir, to, workspace: current, dshHome, program: app.isPackaged ? programFolder() : undefined })
      if (problem === undefined) continue
      await dialog.showMessageBox(owner, { type: 'warning', title: 'ChemClaw', message: problem === 'dsh' ? t.inDsh(dshHome) : t[MOVE_PROBLEMS[problem]], buttons: ['OK'] })
      return true
    }
    return false
  }
  if (await refused()) return false
  const { response } = await dialog.showMessageBox(owner, { type: 'question', title: 'ChemClaw', noLink: true, message: t.moveConfirm(to), detail: t.moveDetail(places.dataDir), buttons: [t.move, t.cancel], defaultId: 0, cancelId: 1 })
  if (response !== 0 || stopping || await refused()) return false
  const signal = copyAbort.signal
  copying = (async () => {
    // The settings go away first, so that nothing moves the team workspace from here on.
    void mainWindow?.loadURL(notePage(t.moving)).catch(() => {})
    await stopHost()
    // The app may have heard of a team workspace change while the Host stopped.
    if (await refused()) {
      app.relaunch()
      return
    }
    // Another DSH on the same data would go on writing while the copy is made.
    if (teamInUse(places.dataDir)) {
      await dialog.showMessageBox({ type: 'warning', title: 'ChemClaw', message: t.moveInUse })
      app.relaunch()
      return
    }
    mainWindow?.setProgressBar(2)
    try {
      await copyData(places.dataDir, to, signal)
      try {
        saveLocations({ dataDir: to, workspace: places.workspace ?? workspace })
      } catch (error) {
        // Unused, the copy would only keep the folder from being chosen again.
        await rm(to, { recursive: true, force: true, maxRetries: 5 }).catch((failure) => { console.error(failure) })
        throw error
      }
    } catch (error) {
      if (signal.aborted) return
      console.error(error)
      await dialog.showMessageBox({ type: 'warning', title: 'ChemClaw', message: t.moveFailed(error instanceof Error ? error.message : String(error)) })
    } finally {
      mainWindow?.setProgressBar(-1)
    }
    app.relaunch()
  })()
  await copying
  copying = undefined
  app.quit()
  return true
}

const notePage = message => `data:text/html;charset=utf-8,${encodeURIComponent(`<!doctype html><meta charset="utf-8"><meta name="color-scheme" content="light dark">
<body style="margin:0;height:100vh;display:grid;place-items:center;font:14px system-ui,sans-serif;background:Canvas;color:CanvasText">${message.replace(/[&<>]/gu, char => `&#${String(char.charCodeAt(0))};`)}</body>`)}`

// Windows updates itself; macOS asks to download the new version. Throwaway runs check only a
// given feed and never ask.
function startUpdates() {
  const feed = process.env.CHEMCLAW_UPDATE_URL || undefined
  const throwaway = Boolean(process.env.DS_BOT_HOME)
  if (!updatesEnabled({ packaged: app.isPackaged, isolated: throwaway, feed })) return undefined
  if (process.platform === 'darwin') {
    return watchReleases({
      current: app.getVersion(), arch: process.arch, feed, ask: throwaway ? undefined : version => downloadPrompt.prompt(version), open: url => electronShell.openExternal(url),
    })
  }
  if (process.platform === 'linux' && process.env.APPIMAGE === undefined) {
    const arch = { x64: 'amd64', arm64: 'arm64' }[process.arch] ?? process.arch
    return watchReleases({ current: app.getVersion(), arch: process.arch, feed, ask: throwaway ? undefined : version => downloadPrompt.prompt(version), open: url => electronShell.openExternal(url), asset: version => `ChemClaw-${version}-linux-${arch}.deb` })
  }
  if (process.platform === 'win32' || process.platform === 'linux') {
    return watchUpdates({ updater: electronUpdater.autoUpdater, current: app.getVersion(), feed, ask: throwaway ? undefined : version => restartPrompt.prompt(version), beforeInstall: () => { shell.beginQuit(); return stopHost() } })
  }
  return undefined
}

function windowShown() {
  return mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()
}

async function askRestartNow(version) {
  // After a failed start, fail() installs the update itself.
  if (failed) return false
  const t = localeText(UPDATE_TEXT)
  const options = { type: 'info', title: 'ChemClaw', message: t.ready(version), detail: t.readyDetail, buttons: [t.restart, t.later], defaultId: 0, cancelId: 1, noLink: true }
  const { response } = await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options))
  return response === 0
}

async function askDownloadNow(version) {
  if (failed) return false
  const t = localeText(UPDATE_TEXT)
  const options = { type: 'info', title: 'ChemClaw', message: t.available(version), detail: t.availableDetail, buttons: [t.download, t.later], defaultId: 0, cancelId: 1, noLink: true }
  const { response } = await (mainWindow ? dialog.showMessageBox(mainWindow, options) : dialog.showMessageBox(options))
  return response === 0
}

async function installUpdate() { await updates?.install() }

async function openUpdatePage() {
  const state = await updates?.latest()
  if (typeof state?.page === 'string' && state.page.startsWith('https://')) {
    await electronShell.openExternal(state.page)
  }
}

const restartPrompt = createDeferredPrompt({ ask: askRestartNow, shown: windowShown, onYes: installUpdate })
const downloadPrompt = createDeferredPrompt({ ask: askDownloadNow, shown: windowShown, onYes: openUpdatePage })

async function flushDeferredUpdate() {
  await restartPrompt.flush()
  await downloadPrompt.flush()
}

function createWindow() {
  appPath?.assertAvailable()
  const dark = nativeTheme.shouldUseDarkColors
  const win32 = process.platform === 'win32'
  const win = new BrowserWindow({
    width: 1320, height: 860, minWidth: 720, minHeight: 480,
    title: 'ChemClaw', show: false, icon: iconFile,
    backgroundColor: '#faf9f5',
    // Frameless as in DSH Desktop: the caption buttons overlay the page's band. They keep the
    // sidebar's colors until the page sends the colors of the surface under them.
    ...(win32 ? {
      titleBarStyle: 'hidden',
      titleBarOverlay: { height: CAPTION_HEIGHT, color: dark ? '#1b1b1c' : '#f9fafb', symbolColor: dark ? '#f9fafb' : '#0f1115' },
      ...(mica ? { backgroundMaterial: 'mica' } : {}),
    } : {}),
    webPreferences: {
      preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true,
      additionalArguments: [`--chemclaw-origin=${origin}`, ...(win32 ? [`--chemclaw-caption=${String(CAPTION_HEIGHT)}`, ...(mica ? ['--chemclaw-mica'] : [])] : [])],
    },
  })
  mainWindow = win
  // A window that the shell has hidden, or that the app is leaving, stays out of sight.
  win.once('ready-to-show', () => {
    if (win.isDestroyed() || shell.isQuitting() || shell.isHidden(win)) return
    win.show()
  })
  win.on('page-title-updated', (event) => { event.preventDefault() })
  win.on('closed', () => {
    if (mainWindow !== win) return
    mainWindow = undefined
    // The Bot browsers' tabs belonged to this window; they wait for the next one.
    botViews?.release()
  })
  // The window hides instead of closing; the shell decides when it really goes.
  shell.watch(win)
  browserGuests.bind(win)
  // The tabs that outlived the last window join this one.
  botViews?.attach(win)
  const contents = win.webContents
  appPath?.bind(contents)
  rendererRecovery.set(win, watchRenderer({
    contents,
    available: () => !appPathRecoveryPending && mainWindow === win && !win.isDestroyed() && !shell.isQuitting() && !stopping && !failed,
    reload: () => connectHost(win),
    ask: async () => {
      const t = localeText({
        en: { message: 'The ChemClaw window has stopped repeatedly.', detail: 'The DSH Host is still running. Reload the window to reconnect to your saved conversations. Text that was not sent may need to be entered again.', reload: 'Reload window', later: 'Later' },
        zh: { message: 'ChemClaw 窗口连续发生异常。', detail: 'DSH 进程仍在运行。重新加载窗口可连接已保存的对话；尚未发送的输入可能需要重新填写。', reload: '重新加载窗口', later: '稍后' },
      })
      const result = await dialog.showMessageBox(win, { type: 'warning', title: 'ChemClaw', message: t.message, detail: t.detail, buttons: [t.reload, t.later], defaultId: 0, cancelId: 1, noLink: true })
      return result.response === 0
    },
  }))
  // The session is the same for every window of the app, so the handler is bound once.
  if (!downloadsBound) {
    downloadsBound = true
    contents.session.on('will-download', downloadSaver({ window: () => mainWindow, dialog, downloads: app.getPath('downloads') }))
  }
  if (win32) {
    // Fullscreen hides the caption buttons, and the page drops its band meanwhile. A reload
    // registers the page's listener again, so the state goes out after every load too.
    const sendFullscreen = () => { if (mainWindow !== undefined) contents.send(IPC.fullscreen, win.isFullScreen()) }
    win.on('enter-full-screen', sendFullscreen)
    win.on('leave-full-screen', sendFullscreen)
    contents.on('did-finish-load', sendFullscreen)
  }
  // System UI font stack for CJK fallback; ChemClaw theme/skill CSS still wins
  // for branded surfaces that set their own families.
  const fonts = readFileSync(join(here, 'fonts.css'), 'utf8')
  contents.on('dom-ready', () => { void contents.insertCSS(fonts) })
  if (mica) {
    const css = readFileSync(join(here, 'mica.css'), 'utf8')
    contents.on('dom-ready', () => { void contents.insertCSS(css) })
  }
  {
    const fonts = readFileSync(join(here, 'fonts.css'), 'utf8')
    contents.on('dom-ready', () => { void contents.insertCSS(fonts) })
  }
  contents.setWindowOpenHandler(({ url }) => {
    if (appPath?.check() === false) return { action: 'deny' }
    // DSH's sign-in opens a blank window during the click and sends it to the sign-in page later.
    if (url === 'about:blank') return { action: 'allow', overrideBrowserWindowOptions: { show: false, webPreferences: { sandbox: true } } }
    openOutside(url)
    return { action: 'deny' }
  })
  contents.on('did-create-window', (child) => {
    const away = (event, url) => {
      if (url === 'about:blank') return
      event.preventDefault()
      openOutside(url)
      child.destroy()
    }
    child.webContents.on('will-navigate', away)
    child.webContents.on('will-redirect', away)
  })
  contents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${origin}/`)) return
    event.preventDefault()
    openOutside(url)
  })
  if (!app.isPackaged) {
    contents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) contents.toggleDevTools()
    })
  }
  // The window that is shown again asks for the update that waited for it. A window that was
  // minimized asks for it when it comes back.
  win.on('show', () => { void flushDeferredUpdate().catch((error) => { console.error(error) }) })
  win.on('restore', () => { void flushDeferredUpdate().catch((error) => { console.error(error) }) })
  void win.loadURL(notePage(text().starting)).catch(() => {})
  return win
}

// The window is gone for good: a new one takes its place and talks to the Host that runs.
function rebuildWindow() {
  const win = createWindow()
  void connectHost(win).catch((error) => { console.error(error) })
  return win
}

// The window talks to the Host that runs. The first one trades the launch URL for the Host's
// cookie; the later ones use the plain address, which that cookie carries. The launch URL is
// used again only when no browser carried it at all, so that a token is never spent twice.
async function connectHost(win) {
  appPath?.assertAvailable()
  if (hostReady) { await win.loadURL(`${origin}/`); return }
  // The first load of the Host decides how this window comes in.
  if (bootstrap !== undefined) await bootstrap
  appPath?.assertAvailable()
  if (hostReady) { await win.loadURL(`${origin}/`); return }
  // The first load never came through. The cookie may be there anyway: it belongs to the
  // session of the browser, which outlives the window.
  if (await hostCookie()) {
    appPath?.assertAvailable()
    hostReady = true
    await win.loadURL(`${origin}/`)
    return
  }
  // There is no cookie: the launch URL is the one way in, and only while it was not used.
  if (launchUrl !== undefined && !tokenSpent) {
    tokenSpent = true
    await win.loadURL(launchUrl)
    hostReady = true
    return
  }
  await win.loadURL(`${origin}/`)
}

// The Host's cookie: the launch URL trades its token for it. The app does not need to know
// its name, only whether the browser holds one for the Host's address.
async function hostCookie() {
  try {
    const cookies = await session.defaultSession.cookies.get({ url: `${origin}/` })
    return cookies.length > 0
  } catch (error) {
    console.error(error)
    return false
  }
}

// The mark of the tray: the file of this platform, and on macOS the template that follows the
// colour of the menu bar.
function trayImage() {
  const image = nativeImage.createFromPath(iconFile)
  if (image.isEmpty()) throw new Error('The ChemClaw tray icon could not be read')
  return process.platform === 'darwin' ? image.resize({ width: 18, height: 18 }) : image
}

function setMenu() {
  if (process.platform !== 'darwin') { Menu.setApplicationMenu(null); return }
  const t = localeText(SHELL_TEXT)
  // The application menu of macOS, without its Quit: the tray's Quit is the one ordinary way
  // out. Only when the tray is not there does the menu carry one, so that the app can still
  // be ended.
  const items = [
    { role: 'about' },
    { type: 'separator' },
    { role: 'services' },
    { type: 'separator' },
    { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
  ]
  if (!shell.hasTray()) {
    items.push({ type: 'separator' }, { label: t.quit, click: () => { shell.quit() } })
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { label: app.name, submenu: items },
    { role: 'fileMenu' }, { role: 'editMenu' }, { role: 'viewMenu' }, { role: 'windowMenu' },
  ]))
}

function assertWindow(event) {
  const contents = mainWindow?.webContents
  if (contents === undefined || event.sender !== contents || event.senderFrame !== contents.mainFrame
    || !event.senderFrame.url.startsWith(`${origin}/`)) throw new Error('ChemClaw: rejected IPC from an unknown page')
  appPath?.assertAvailable()
}

function fromWindow(event) {
  try { assertWindow(event); return true } catch { return false }
}

function openOutside(url) {
  if (/^https?:\/\//iu.test(url)) void electronShell.openExternal(url)
}

// A new version may fix what keeps this one from starting.
async function fail(error) {
  if (browserRecoveryPending || appPathRecoveryPending) return
  console.error(error)
  if (failed || stopping) return
  failed = true
  const found = await Promise.race([updates?.latest() ?? null, sleep(UPDATE_CHECK_WAIT_MS).then(() => null)])
  const throwaway = Boolean(process.env.DS_BOT_HOME)
  const t = localeText(UPDATE_TEXT)
  const next = found ? `\n\n${found.page ? t.onFailurePage(found.version) : t.onFailure(found.version)}` : ''
  if (!found && host !== undefined) {
    const recovery = localeText({
      en: { message: 'The DSH Host stopped or could not start.', detail: 'Restart ChemClaw to reopen your saved conversations. Interrupted work may need your attention; check completed actions before asking a Bot to repeat them.', restart: 'Restart ChemClaw', quit: 'Quit' },
      zh: { message: 'DSH 进程已停止或未能启动。', detail: '重启 ChemClaw 可重新打开已保存的对话。中断的工作可能需要你处理；让 Bot 重试前，请先检查已经完成的操作。', restart: '重启 ChemClaw', quit: '退出' },
    })
    const { response } = await dialog.showMessageBox({ type: 'error', title: 'ChemClaw', message: recovery.message, detail: `${recovery.detail}\n\n${error instanceof Error ? error.message : String(error)}`, buttons: [recovery.restart, recovery.quit], defaultId: 1, cancelId: 1, noLink: true })
    await stopHost()
    if (response === 0) app.relaunch({ args: process.argv.slice(1) })
    app.quit()
    return
  }
  dialog.showErrorBox('ChemClaw', `${text().notStarted}\n\n${error instanceof Error ? error.message : String(error)}${next}`)
  if (found?.page) {
    if (!throwaway) await electronShell.openExternal(found.page)
    app.quit()
    return
  }
  if (found) {
    mainWindow?.hide()
    if (await Promise.race([found.downloaded, sleep(UPDATE_DOWNLOAD_WAIT_MS).then(() => false)])) {
      await updates.install()
      return
    }
  }
  app.quit()
}
