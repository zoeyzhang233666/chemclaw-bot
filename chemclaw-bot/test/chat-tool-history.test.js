import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installGroups } from '../src/host/groups.js'
import { toolHistoryRows } from '../src/host/chat-tool-history.js'

const event = (seq, type, data) => ({ seq, type, data })
const direct = (seq, rpcId = '12345678-1234-1234-1234-123456789012', principal) => event(seq, 'user/message', { source: { kind: 'user', rpcId, ...(principal ? { principal } : {}) } })
const call = (seq, turn, id, name) => event(seq, 'tool/call', { turn, step: 0, callId: id, name, arguments: '{"password":"private input"}' })
const result = (seq, turn, id, text, extra = {}) => event(seq, 'tool/result', {
  turn, step: 0, message: { role: 'tool', toolCallId: id, content: [{ type: 'text', text }], ...extra },
  meta: { private: 'private presenter metadata' },
})
const publicResult = (name = 'acetic acid private-code-xyz', source = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/private-query/property/JSON') =>
  JSON.stringify({ source, data: { PropertyTable: { Properties: [{ CID: 176, IUPACName: name, MolecularFormula: 'C2H4O2', MolecularWeight: '60.05', unrecognized: 'private field' }] } } })
const start = (seq, turn) => event(seq, 'turn/start', { turn })
const end = (seq, turn) => event(seq, 'turn/end', { turn })
const validEvents = [
  start(1, 1), direct(2), call(3, 1, 'a', 'chem_public_query'), result(4, 1, 'a', publicResult()), end(5, 1),
  start(6, 2), direct(7), call(8, 2, 'a', 'present'), result(9, 2, 'a', 'Presented /private/folder/prices.xlsx'), end(10, 2),
  start(11, 3), direct(12), call(13, 3, 'a', 'read_own_chat'), result(14, 3, 'a', 'recall would index itself'), end(15, 3),
  start(16, 4), call(17, 4, 'a', 'chem_public_query'), result(18, 4, 'a', publicResult('background')), end(19, 4),
  start(20, 5), direct(21, 'im:weixin:123'), call(22, 5, 'a', 'chem_public_query'), result(23, 5, 'a', publicResult('external')), end(24, 5),
  start(25, 6), direct(26), call(27, 6, 'a', 'read_file'), result(28, 6, 'a', 'old file contents'), end(29, 6),
  start(30, 7), direct(31), call(32, 7, 'a', 'chem_public_query'), result(33, 7, 'a', publicResult('mixed')), direct(34, 'im:qq:foo'), end(35, 7),
  start(36, 8), direct(37), call(38, 8, 'a', 'chem_public_query'), result(39, 8, 'a', publicResult('unfinished')),
]

test('projection joins exact calls in completed direct turns and keeps only redacted model-facing content', () => {
  const rows = toolHistoryRows(validEvents, value => value)
  assert.deepEqual(rows.map(row => [row.seq, row.tool, row.body]), [
    [4, 'chem_public_query', 'PubChem CID 176 · acetic acid private-code-xyz · C2H4O2 · 60.05 g/mol'],
  ])
  const cross = [start(1, 1), direct(2), call(3, 1, 'reuse', 'chem_public_query'), end(4, 1), start(5, 2), direct(6), result(7, 2, 'reuse', 'wrong turn'), end(8, 2)]
  assert.deepEqual(toolHistoryRows(cross, value => value), [])
})

function harness({ rpcId, principal, steerOnRead = false, redactor = text => text.replaceAll("private-code-xyz", "[saved key]") } = {}) {
  const tools = new Map()
  const requested = []
  let ownerPageReads = 0
  const rt = {
    home: '/unused',
    ctx: {
      effect() {}, on() {},
      tools: { register(tool) { tools.set(tool.name, tool) } },
      sessionController: {
        async page({ address, beforeSeq }) {
          requested.push(address.sessionId)
          const all = address.sessionId === 'archived-a' ? validEvents : [
            start(1, 1), direct(2, rpcId, principal),
            ...(steerOnRead && ++ownerPageReads > 1 ? [direct(3, 'im:weixin:steer')] : []),
          ]
          const events = all.filter(e => beforeSeq === undefined || e.seq < beforeSeq)
          return { records: events.slice(-7).map(event => ({ event })), hasMore: events.length > 7 }
        },
      },
    },
    load: async () => {},
    redactSecrets: redactor,
    groupOwners: new Map([['group-a', { botId: 'a', roomId: 'group' }]]),
    chatOwners: new Map([['direct-a', 'a'], ['direct-b', 'b']]),
    botOf: () => undefined,
    roomOf: () => undefined,
    partsOf: bot => bot === 'a' ? [{ sessionId: 'archived-a', number: 1 }, { sessionId: 'direct-a', number: 2 }] : [{ sessionId: 'direct-b', number: 1 }],
    latestOwnChat: async () => ['legacy message result'],
    partIndex: () => 'part index',
  }
  installGroups(rt)
  return { invoke: (id, args) => tools.get('read_own_chat').execute(args, { agent: { id } }), requested }
}

test('read_own_chat tools recalls across previous parts and pages without changing the default', async () => {
  const { invoke, requested } = harness()
  assert.match(await invoke('direct-a', {}), /legacy message result/)
  assert.deepEqual(requested, [])
  const found = await invoke('direct-a', { view: 'tools', query: 'acetic acid', part: 1 })
  assert.match(found, /\[part 1 #4\] chem_public_query: PubChem CID 176/)
  assert.doesNotMatch(found, /prices\.xlsx|private-query|private-code-xyz|private field|unfinished/)
  assert.equal(requested[0], 'direct-a')
  assert.ok(requested.length > 3 && requested.slice(1, -1).every(id => id === 'archived-a'))
  assert.equal(requested.at(-1), 'direct-a')
  assert.match(await invoke('direct-a', { view: 'tools', tool: 'present' }), /No saved tool results matched/)
  const price = await invoke('direct-a', { view: 'tools', query: 'acetic acid', tool: 'chem_public_query' })
  assert.match(price, /chem_public_query: PubChem CID 176/)
  assert.match(price, /\[saved key\]/)
  assert.doesNotMatch(price, /private-query|private-code-xyz|unfinished|old file contents|mixed|external|background/)
})

test('new tool-result mode stays out of group sessions and cannot search another Bot', async () => {
  const { invoke, requested } = harness()
  assert.match(await invoke('group-a', { view: 'tools', query: 'acetic acid' }), /only be recalled in your direct chat/)
  assert.match(await invoke('unknown', { view: 'tools' }), /Only Bots/)
  assert.deepEqual(requested, [])
  assert.match(await invoke('direct-b', { view: 'tools', query: 'acetic acid' }), /No saved tool results matched/)
  assert.deepEqual(requested, ['direct-b'])
})

test('tool recall fails closed from IM, and without the runtime secret redactor', async () => {
  const im = harness({ rpcId: 'im:weixin:example' })
  assert.match(await im.invoke('direct-a', { view: 'tools' }), /only be recalled in a local owner turn/)
  assert.deepEqual(im.requested, ['direct-a'])
  const noRedactor = harness({ redactor: null })
  assert.match(await noRedactor.invoke('direct-a', { view: 'tools' }), /unavailable/)
  assert.deepEqual(noRedactor.requested, [])
})

test('remote principals and mid-read IM steering cannot retrieve an archived result', async () => {
  const remote = harness({ principal: { kind: 'viewer' } })
  assert.match(await remote.invoke('direct-a', { view: 'tools' }), /only be recalled in a local owner turn/)
  assert.deepEqual(remote.requested, ['direct-a'])
  const mixed = harness({ steerOnRead: true })
  const blocked = await mixed.invoke('direct-a', { view: 'tools', part: 1 })
  assert.match(blocked, /only be recalled in a local owner turn/)
  assert.doesNotMatch(blocked, /PubChem CID 176/)
  assert.ok(mixed.requested.includes('archived-a'))
})
