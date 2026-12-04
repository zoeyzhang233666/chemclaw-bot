import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { cpSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const plugin = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const root = dirname(plugin)
const anchor = join(root, 'app/package.json')
const require = createRequire(anchor)
// npm can retain an older same-version file dependency. Only synchronize our own
// package, resolved through its public export, before testing the source revision.
const installedPlugin = dirname(require.resolve('chemclaw-bot/package.json'))
if (resolve(installedPlugin) !== plugin) {
  for (const path of ['package.json', 'cordis.patch.yml', 'index.js', 'client.js', 'NOTICE', 'LICENSE', 'src/host', 'src/shared', 'runtime', 'scripts/build-runtime.mjs', 'seed', 'skills/builtin', 'skills/vendor']) {
    if (existsSync(join(plugin, path))) cpSync(join(plugin, path), join(installedPlugin, path), { recursive: true, filter: source => !source.startsWith(join(plugin, 'runtime', '.build-tools')) })
  }
}
const boot = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh-app-boot')))
const { runProfile } = await import(pathToFileURL(require.resolve('@deepseek-ai/dsh/profile-boot')))
const name = process.argv[2] ?? `chemclaw-${Date.now()}`
const inspectUi = process.argv.includes('--ui')
const reuseUi = inspectUi && process.argv.includes('--reuse')
if (!/^[a-z0-9-]+$/.test(name)) throw new Error('Invalid bench name')
const home = join(root, `.dsh-test-${name}`)
if (existsSync(home) && !reuseUi) throw new Error('Use a fresh bench name; existing test data is retained')
if (reuseUi && existsSync(join(home, 'stop'))) unlinkSync(join(home, 'stop'))
mkdirSync(home, { recursive: true })
const freePort = () => new Promise(resolve => { const server = createServer(); server.listen(0, '127.0.0.1', () => { const port = server.address().port; server.close(() => resolve(port)) }) })
const mockPort = await freePort()
const portAt = process.argv.indexOf('--web-port')
const webPort = portAt < 0 ? await freePort() : Number(process.argv[portAt + 1])
if (!Number.isInteger(webPort) || webPort < 1024 || webPort > 65535 || webPort === 3080) throw new Error('Use a free test port between 1024 and 65535, excluding 3080')
for (const key of Object.keys(process.env)) if (/KEY|TOKEN|PASSWORD|SECRET/i.test(key) && !/^(?:PATHEXT|SYSTEMROOT)$/i.test(key)) delete process.env[key]
Object.assign(process.env, { DSH_HOME: home, DEEPSEEK_API_KEY: 'mock-key', DEEPSEEK_BASE_URL: `http://127.0.0.1:${mockPort}/v1` })
const mock = spawn(process.execPath, [join(plugin, 'dev/mock-llm.mjs'), home], { env: { ...process.env, MOCK_PORT: String(mockPort), MOCK_LOG: join(home, 'mock.jsonl'), MOCK_DELAY_MS: '100' }, windowsHide: true, stdio: 'ignore' })
const dir = join(home, 'profiles', 'chemclaw-test')
boot.initProfile(dir, ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', 'chemclaw-bot'])
writeFileSync(join(dir, 'cordis.patch.yml'), `- id: chemclaw\n  config:\n    seedTeam: false\n    companyConnectors: false\n    mainName: Chief\n    mainRole: Chief of Staff\n    checkRatio: 0.45\n    updateCheck: false\n- id: llm-deepseek\n  config:\n    models:\n      - { id: deepseek-v4.1-flash, contextWindow: 100000, maxTokens: 8000, inputModalities: [text, image] }\n      - { id: deepseek-v4-pro, contextWindow: 100000, maxTokens: 8000 }\n- id: ui-settings-account\n  config:\n    version: 1\n    step: done\n    purpose: office\n    process: compact\n    completion: completed\n    usage: compact\n    developerTools: true\n`)
writeFileSync(join(dir, 'cordis.patch.yml'), readFileSync(join(dir, 'cordis.patch.yml'), 'utf8') + '\n- id: session-log-deepseek\n  disabled: true\n- id: session-telemetry-otel\n  disabled: true\n- id: workspace-changes\n  disabled: true\n');
if (inspectUi) writeFileSync(join(dir, 'cordis.patch.yml'), readFileSync(join(dir, 'cordis.patch.yml'), 'utf8').replace('seedTeam: false', 'seedTeam: true'))
if (inspectUi) writeFileSync(join(dir, 'cordis.patch.yml'), readFileSync(join(dir, 'cordis.patch.yml'), 'utf8').replace('- id: workspace-changes\n  disabled: true', '- id: workspace-changes\n  config:\n    timeoutMs: 1000'))
const profile = boot.loadProfileDirectory('dsh', dir, anchor)
let running
try {
  const pnpm = join(root, 'app/node_modules/pnpm/bin/pnpm.mjs')
  running = await runProfile({ environment: boot.loadLayeredEnv('dsh'), profile: 'chemclaw-test', resolvedProfile: { profile, installAnchor: anchor }, args: ['--no-open', '--port', String(webPort)], patchFiles: [], packageManager: { command: process.execPath, args: ['--expose-internals', pnpm] } })
  const connection = running.ctx.get('connection')
  const url = connection.authenticatedUrl(`http://127.0.0.1:${webPort}`)
  writeFileSync(join(home, 'web.log'), `dsh web: ${url}\n`)
  if (inspectUi && process.argv.includes('--native-fixture')) {
    const controller = running.ctx.sessionController
    const cwd = join(home, 'native-fixture')
    mkdirSync(cwd, { recursive: true })
    const { sessionId } = await controller.create({ cwd, sessionId: `session-${randomUUID()}`, agentPreset: 'standard' })
    const title = `Native visual delivery ${Date.now()}`
    await controller.rename({ sessionId, title })
    const provider = (await controller.modelCatalog()).groups.find(group => group.models.some(model => model.id === 'deepseek-v4.1-flash'))
    if (!provider) throw new Error('The isolated mock model is unavailable')
    await controller.selectModel({ sessionId, provider: provider.id, model: 'deepseek-v4.1-flash' })
    await controller.prompt({ sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'Explain volatility briefly' }] }, AbortSignal.timeout(30_000))
    writeFileSync(join(home, 'native-fixture.json'), JSON.stringify({ sessionId, title }))
  }
  if (process.argv.includes('--prompt-budget')) {
    const controller = running.ctx.sessionController
    const provider = (await controller.modelCatalog()).groups.find(group => group.models.some(model => model.id === 'deepseek-v4.1-flash'))
    if (!provider) throw new Error('The isolated mock model is unavailable')
    const mockLog = join(home, 'mock.jsonl')
    const logs = () => existsSync(mockLog) ? readFileSync(mockLog, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) : []
    const cases = ['你好', 'Explain volatility briefly', '纯碱最近一个月现货价格', '视图图表', 'GenUI check timeline']
    const rows = []
    for (const [i, text] of cases.entries()) {
      const cwd = join(home, 'prompt-budget', String(i))
      mkdirSync(cwd, { recursive: true })
      const { sessionId } = await controller.create({ cwd, sessionId: `session-${randomUUID()}`, agentPreset: 'standard' })
      await controller.selectModel({ sessionId, provider: provider.id, model: 'deepseek-v4.1-flash' })
      const start = logs().length
      await controller.prompt({ sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text }] }, AbortSignal.timeout(30_000))
      const deadline = Date.now() + 40_000
      let turns = []
      let settled = false
      while (Date.now() < deadline) {
        turns = logs().slice(start)
        const agent = running.ctx.get('agents')?.get(sessionId)
        if (turns.length > 0 && agent?.status === 'idle') { settled = true; break }
        await new Promise(resolve => setTimeout(resolve, 100))
      }
      if (!settled) throw new Error(`The mock turn did not settle for ${text}: ${turns.length} captured requests`)
      rows.push({ text, calls: turns.length, firstInputChars: turns[0].inputChars, firstSystemChars: turns[0].systemChars,
        firstToolsChars: turns[0].toolsChars, toolHash: turns[0].tools,
        totalInputChars: turns.reduce((n, row) => n + row.inputChars, 0) })
    }
    writeFileSync(join(home, 'prompt-budget.json'), JSON.stringify(rows, null, 2) + '\n')
    console.log(JSON.stringify(rows, null, 2))
  } else if (inspectUi) {
    console.log(`Isolated skill UI bench ready on port ${webPort}; create its stop file to finish.`)
    await new Promise(done => { const timer = setInterval(() => { if (existsSync(join(home, 'stop'))) { clearInterval(timer); done() } }, 250) })
  } else {
    const check = process.argv.includes('--chart-check') ? 'dev/chart-integration-check.mjs'
      : process.argv.includes('--completion-check') ? 'dev/completion-check.mjs' : 'dev/smoke.mjs'
    const result = await new Promise(resolve => { const smoke = spawn(process.execPath, [join(plugin, check), name, String(webPort)], { env: process.env, stdio: 'inherit', windowsHide: true }); smoke.once('exit', resolve) })
    process.exitCode = result ?? 1
  }
} finally { mock.kill(); await running?.shutdown.shutdown(process.exitCode ?? 0) }
