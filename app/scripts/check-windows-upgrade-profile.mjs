import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

const [stage, executable, fixtureRoot, mockScript] = process.argv.slice(2)
assert.ok(['seed', 'verify'].includes(stage))
assert.ok(executable && fixtureRoot && mockScript)
const root = resolve(fixtureRoot)
const appPath = resolve(executable)
const marker = 'ChemClaw 升级验收保留的会话'
const botName = 'Release Upgrade Fixture'
const accent = '#336699'
const baseline = join(root, 'verified-fixture.json')
if (stage === 'seed') assert.ok(!existsSync(baseline), 'The baseline should be seeded in a fresh fixture')
else assert.ok(existsSync(baseline), 'Seed the published version first')
for (const name of ['home', 'shell', 'workspace']) mkdirSync(join(root, name), { recursive: true })

function startServer(server) {
  return new Promise((done, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => done(server.address().port))
  })
}
async function freePort() {
  const server = createServer()
  const port = await startServer(server)
  await new Promise(done => server.close(done))
  return port
}
async function until(action, label, deadlineMs = 120_000) {
  const end = Date.now() + deadlineMs
  let lastError
  while (Date.now() < end) {
    try {
      const value = await action()
      if (value) return value
    } catch (error) { lastError = error }
    await wait(300)
  }
  throw new Error(`Timed out waiting for ${label}${lastError ? ` (${lastError.message})` : ''}`)
}
async function cdp(webSocketUrl) {
  const socket = new WebSocket(webSocketUrl)
  await new Promise((done, reject) => {
    socket.addEventListener('open', done, { once: true })
    socket.addEventListener('error', () => reject(new Error('CDP connection failed')), { once: true })
  })
  let nextId = 0
  const requests = new Map()
  socket.addEventListener('message', event => {
    const data = JSON.parse(String(event.data))
    if (!requests.has(data.id)) return
    const { done, reject, timer } = requests.get(data.id)
    requests.delete(data.id)
    clearTimeout(timer)
    if (data.error) reject(new Error(data.error.message))
    else done(data.result)
  })
  return {
    close: () => socket.close(),
    call: (method, params = {}) => new Promise((done, reject) => {
      const id = ++nextId
      const timer = setTimeout(() => { requests.delete(id); reject(new Error(`${method} timed out`)) }, 45_000)
      requests.set(id, { done, reject, timer })
      socket.send(JSON.stringify({ id, method, params }))
    }),
  }
}
async function request(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(5_000) })
  assert.ok(response.ok, `HTTP ${response.status}`)
  return response.json()
}
const baseEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  !/(?:KEY|TOKEN|PASSWORD|SECRET)/i.test(key) && key !== 'ELECTRON_RUN_AS_NODE' && key !== 'DSH_HOME'))
const feedServer = createServer((_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' }).end('[]')
})
const feedPort = await startServer(feedServer)
let mock, app, session, stopped
try {
  const mockPort = await freePort()
  const debugPort = await freePort()
  const debugUrl = `http://127.0.0.1:${debugPort}`
  const mockUrl = `http://127.0.0.1:${mockPort}`
  mock = spawn(process.execPath, [resolve(mockScript)], {
    env: { ...baseEnv, MOCK_PORT: String(mockPort), MOCK_LOG: join(root, `${stage}-mock.jsonl`), MOCK_DELAY_MS: '50' },
    stdio: 'ignore', windowsHide: true,
  })
  await until(() => request(mockUrl + '/v1/models'), 'local mock provider', 20_000)
  const env = {
    ...baseEnv,
    DS_BOT_HOME: join(root, 'home'), DS_BOT_SHELL_DATA: join(root, 'shell'), DS_BOT_WORKSPACE: join(root, 'workspace'),
    DEEPSEEK_BASE_URL: mockUrl + '/v1', DEEPSEEK_API_KEY: 'release-test-mock',
    CHEMCLAW_UPDATE_URL: `http://127.0.0.1:${feedPort}/`,
  }
  app = spawn(appPath, [`--remote-debugging-port=${debugPort}`], { cwd: root, env, stdio: 'ignore', windowsHide: true })
  stopped = new Promise(done => {
    app.once('exit', (code, signal) => done({ code, signal }))
    app.once('error', error => done({ error }))
  })
  const page = await until(async () => (await request(debugUrl + '/json/list')).find(target => target.type === 'page'
    && /^http:\/\/127\.0\.0\.1:\d+\//u.test(target.url)), 'native ChemClaw page')
  session = await cdp(page.webSocketDebuggerUrl)
  const evaluate = async expression => {
    const res = await session.call('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    if (res.exceptionDetails) throw new Error('The inspected page threw during the fixture command')
    return res.result.value
  }
  const api = async (endpoint, payload = {}) => evaluate(
    `fetch('/api/bot', {method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(${JSON.stringify({ endpoint, payload })})})
     .then(r=>r.json()).then(r=>{if(!r.ok) throw new Error(r.error?.message); return r.value})`)
  await until(() => evaluate("Boolean(document.querySelector('.bt-tile, .bt-row'))"), 'expert team')
  const readyState = () => api('state')
  const openBot = id => until(() => evaluate(`(() => {
    const row = document.querySelector(${JSON.stringify(`.bt-row[data-bot-id="${id}"]`)});
    if (!row) return false;
    row.click();
    return true;
  })()`), 'expert in the sidebar')
  const visible = line => until(() => evaluate(`document.body.innerText.includes(${JSON.stringify(line)})`), line)
  const chart = () => until(() => evaluate("Boolean(document.querySelector('.bt-chart-svg'))"), 'native SVG chart')

  if (stage === 'seed') {
    const state = await readyState()
    const model = state.models.at(-1)
    assert.ok(model?.ref, 'Mock model should appear in the app catalog')
    const created = await api('create-bot', { name: botName, role: 'Upgrade acceptance', model: model.ref })
    assert.ok(created?.id)
    await api('set-prefs', { theme: 'dark', accent })
    await openBot(created.id)
    await api('send', { sessionId: created.id, text: marker })
    await visible('收到：' + marker)
    await api('send', { sessionId: created.id, text: '视图图表' })
    await chart()
    const saved = await readyState()
    assert.equal(saved.prefs.accent, accent)
    assert.equal(saved.prefs.theme, 'dark')
    const entry = saved.bots.find(item => item.id === created.id)
    assert.ok(entry)
    assert.ok(entry.model)
    writeFileSync(baseline, JSON.stringify({ id: entry.id, sessionId: entry.sessionId ?? entry.id, model: entry.model }) + '\n')
    console.log('PASS: published v0.4.0 created an expert, answered a message, rendered a native chart, and saved isolated appearance settings.')
  } else {
    const expected = JSON.parse(readFileSync(baseline, 'utf8'))
    const state = await readyState()
    const oldBot = state.bots.find(item => item.id === expected.id)
    assert.ok(oldBot)
    assert.equal(oldBot.name, botName)
    assert.equal(oldBot.sessionId ?? oldBot.id, expected.sessionId)
    assert.equal(oldBot.model, expected.model)
    assert.equal(state.prefs.accent, accent)
    assert.equal(state.prefs.theme, 'dark')
    await openBot(expected.id)
    await visible('收到：' + marker)
    await chart()
    const next = '升级后新一轮验证'
    await api('send', { sessionId: expected.id, text: next })
    await visible('收到：' + next)
    console.log('PASS: the candidate reopened the published v0.4.0 data, preserving expert identity, model selection, appearance, prior reply and chart. The same conversation accepted new input.')
  }
  const browser = await cdp((await request(debugUrl + '/json/version')).webSocketDebuggerUrl)
  await Promise.race([browser.call('Browser.close').catch(() => {}), stopped])
  browser.close()
  const outcome = await Promise.race([stopped, wait(20_000, undefined, { ref: false })])
  assert.equal(outcome?.code, 0, 'The packaged app should exit cleanly')
} finally {
  session?.close()
  if (app && app.exitCode === null && app.signalCode === null) app.kill()
  if (mock && mock.exitCode === null && mock.signalCode === null) mock.kill()
  feedServer.closeAllConnections()
  await new Promise(done => feedServer.close(done))
}
