// Real DSH host, authenticated ChemClaw /api/bot, local fixture MCP and scripted model only.
// Run as PACK_CHECK_MODE=always|catalog MOCK_FEATURE_PACK=1 MOCK_LOG_TOOLS=1
// node dev/bench-windows.mjs <unique-bench-name> --feature-pack-check
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

const [name, port] = process.argv.slice(2)
const mode = process.env.PACK_CHECK_MODE
assert.match(name ?? '', /^[a-z0-9-]+$/)
assert.match(mode ?? '', /^(always|catalog)$/)
const home = new URL(`../../.dsh-test-${name}/`, import.meta.url)
const auth = readFileSync(new URL('web.log', home), 'utf8').trim().slice('dsh web: '.length)
const login = await fetch(auth, { redirect: 'manual' })
const cookie = login.headers.getSetCookie().map(entry => entry.split(';')[0]).join('; ')
assert.ok(cookie, 'fixture login must return a cookie')
async function api(endpoint, payload = {}) {
  const response = await fetch(`http://127.0.0.1:${port}/api/bot`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ endpoint, payload }),
  })
  const data = await response.json()
  assert.ok(data.ok, `${endpoint}: ${JSON.stringify(data)}`)
  return data.value
}
const log = () => {
  try { return readFileSync(new URL('mock.jsonl', home), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse) }
  catch (error) { if (error.code === 'ENOENT') return []; throw error }
}
async function settle() {
  const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
  let quietSince = Date.now()
  let calls = log().length
  const deadline = Date.now() + 30_000
  while (Date.now() < deadline) {
    await delay(150)
    const { activity = {}, work = {} } = await api('state')
    const all = log()
    if (calls !== all.length || Object.keys(activity).length || Object.keys(work.turns ?? {}).length) {
      calls = all.length
      quietSince = Date.now()
    } else if (Date.now() - quietSince >= 1500) return all
  }
  throw new Error('Fixture host did not settle')
}
const saved = () => JSON.parse(readFileSync(new URL('chemclaw/state.json', home), 'utf8'))
await api('state')
const chief = Object.values(saved().bots).find(bot => bot.name === 'Chief')
assert.ok(chief)
const other = await api('create-bot', { name: 'Isolated fixture Bot', role: 'Fixture', instructions: 'Answer only the fixture.' })
const toolName = 'mcp__catalog-fixture__echo'
await api('capability-save', {
  name: 'catalog-fixture', kind: 'mcp', description: 'Fixture for checking catalog activation.',
  transport: 'stdio', command: process.execPath, args: [fileURLToPath(new URL('mcp-echo-server.mjs', import.meta.url))],
})
await api('bot-capability', { botId: chief.id, name: 'catalog-fixture', attached: true, mode })
await settle()

const rows = []
async function turn(label, botId, message) {
  const from = log().length
  await api('send', { sessionId: botId, text: message })
  const all = (await settle()).slice(from)
  assert.ok(all.length > 0, `${label} sent no model requests`)
  assert.ok(all.every(call => Number.isFinite(call.tokens) && Array.isArray(call.toolNames)), 'Run with MOCK_LOG_TOOLS=1 and no real model.')
  const sawTool = call => call.toolNames.includes(toolName)
  const didUse = all.some(call => call.out.some(block => block.type === 'tool_use' && block.name === 'use_pack'))
  const chartTools = [...new Set(all.flatMap(call => call.toolNames.filter(n => n === 'show_view' || n.startsWith('genui'))))]
  assert.ok(chartTools.length > 0, `${label}: chart tools unavailable`)
  const row = {
    label, calls: all.length, inputEstimate: all.reduce((sum, x) => sum + x.tokens, 0),
    firstHasEcho: sawTool(all[0]), everHasEcho: all.some(sawTool), activated: didUse, chartTools,
    receivedEcho: all.some(call => call.out.some(block => block.type === 'text' && block.text.includes('Fixture echo result: fixture-round-trip'))),
  }
  rows.push(row)
  return row
}
const greeting = await turn('greeting', chief.id, '你好')
assert.equal(greeting.firstHasEcho, mode === 'always')
assert.equal(greeting.activated, false)
const cold = await turn('cold', chief.id, 'pack-fixture-echo')
assert.equal(cold.firstHasEcho, mode === 'always')
assert.equal(cold.receivedEcho, true)
assert.equal(cold.activated, mode === 'catalog')
const warm = await turn('warm', chief.id, 'pack-fixture-echo')
assert.equal(warm.firstHasEcho, true)
assert.equal(warm.receivedEcho, true)
assert.equal(warm.activated, false)
const isolated = await turn('isolation', other.id, 'pack-fixture-echo')
assert.equal(isolated.everHasEcho, false)
assert.equal(isolated.activated, false)
if (mode === 'catalog') {
  await turn('drop', chief.id, 'pack-fixture-drop')
  const check = await turn('after-drop', chief.id, '你好')
  assert.equal(check.everHasEcho, false)
}
const report = { mode, unit: 'mock serialized input characters divided by 3, not billable tokens', rows }
writeFileSync(new URL('feature-pack-report.json', home), JSON.stringify(report, null, 2) + '\n')
console.log(JSON.stringify(report, null, 2))
