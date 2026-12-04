// On-demand projection of saved results, not a second store of tool output.
import { cleanText } from './diagnostics.js'
import { HISTORY_PAGE } from './constants.js'
import { excerpt } from './text.js'

const PAGE_LIMIT = 6
const PART_LIMIT = 6
const RESULT_LIMIT = 8
const DISPLAY_LIMIT = 950
// Recall persists in the Bot's history. Project public identity fields only;
// never replay file names, raw tool output, connector data, or search inputs.
const PUBLIC_TOOL = 'chem_public_query'
const OWNER_REQUEST = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const ownerPrompt = source => source?.kind === 'user' && OWNER_REQUEST.test(source.rpcId ?? '')
  && (source.principal === undefined || source.principal?.kind === 'owner')
const allowedSource = source => ownerPrompt(source) || source?.kind === 'runtime-context'


const callKey = (data, id) => Number.isInteger(data?.turn) && Number.isInteger(data?.step) && typeof id === 'string' && id.length > 0
  ? JSON.stringify([data.turn, data.step, id]) : undefined
function publicIdentity(content, redact) {
  const rows = []
  for (const block of content.slice(0, 3)) {
    if (block?.type !== 'text' || typeof block.text !== 'string' || block.text.length > 64_000) continue
    let result
    try { result = JSON.parse(block.text) } catch { continue }
    const source = result?.source
    if (typeof source !== 'string' || !source.startsWith('https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name/')) continue
    const properties = result?.data?.PropertyTable?.Properties
    if (!Array.isArray(properties)) continue
    for (const p of properties.slice(0, 5)) {
      if (!Number.isSafeInteger(p?.CID) || p.CID <= 0) continue
      const name = typeof p.IUPACName === 'string' ? cleanText(p.IUPACName, { redact }).slice(0, 200) : ''
      const formula = typeof p.MolecularFormula === 'string' && /^[a-z0-9().+ -]{1,80}$/i.test(p.MolecularFormula) ? redact(p.MolecularFormula) : ''
      const weight = typeof p.MolecularWeight === 'string' && /^\d{1,12}(?:\.\d{1,8})?$/.test(p.MolecularWeight) ? redact(p.MolecularWeight) : ''
      rows.push([`PubChem CID ${p.CID}`, name, formula, weight ? `${weight} g/mol` : ''].filter(Boolean).join(' · '))
    }
  }
  return rows.join('\n')
}

export function toolHistoryRows(events, redact) {
  const rows = []
  let turn
  let fromUser = false
  let mixed = false
  let staged = []
  let calls = new Map()
  for (const { type, data, seq } of events) {
    if (type === 'turn/start') {
      turn = Number.isInteger(data?.turn) ? data.turn : undefined
      fromUser = false
      mixed = false
      staged = []
      calls = new Map()
    } else if (turn !== undefined && type === 'user/message') {
      fromUser ||= ownerPrompt(data?.source)
      mixed ||= !allowedSource(data?.source)
    } else if (fromUser && type === 'tool/call' && data?.turn === turn) {
      const key = callKey(data, data.callId)
      if (key !== undefined && typeof data.name === 'string') calls.set(key, calls.has(key) ? undefined : data.name)
    } else if (fromUser && type === 'tool/result' && data?.turn === turn) {
      const key = callKey(data, data.message?.toolCallId)
      const tool = calls.get(key)
      if (tool === undefined || data.message?.role !== 'tool') continue
      calls.delete(key)
      if (tool !== PUBLIC_TOOL || data.message.isError === true || !Array.isArray(data.message.content)) continue
      const body = publicIdentity(data.message.content, redact)
      if (body) staged.push({ seq, tool, body })
    } else if (type === 'turn/end' && data?.turn === turn) {
      if (fromUser && !mixed) rows.push(...staged)
      turn = undefined
      fromUser = false
      staged = []
      calls = new Map()
    }
  }
  return rows
}

async function savedEvents(controller, sessionId, signal, { ownerCheck = false } = {}) {
  const pages = []
  let beforeSeq
  for (let n = 0; n < PAGE_LIMIT; n += 1) {
    const { records, hasMore } = await controller.page({
      address: { kind: 'session', sessionId }, maxMessages: HISTORY_PAGE,
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    }, signal)
    const events = records.map(record => record.event)
    pages.unshift(events)
    if (!hasMore || events.length === 0 || (ownerCheck && events.some(event => event.type === 'turn/start'))) return { events: pages.flat(), partial: false }
    const first = events[0].seq
    if (!Number.isSafeInteger(first) || (beforeSeq !== undefined && first >= beforeSeq)) break
    beforeSeq = first
  }
  return { events: pages.flat(), partial: true }
}

function isLocalOwnerTurn(events) {
  const start = events.findLastIndex(event => event.type === 'turn/start')
  if (start === -1 || events.slice(start + 1).some(event => event.type === 'turn/end')) return false
  const sources = events.slice(start + 1).filter(event => event.type === 'user/message').map(event => event.data?.source)
  return sources.some(ownerPrompt) && sources.every(allowedSource)
}

export async function recallToolResults(rt, parts, { askingId, query, tool, part, signal }) {
  const controller = rt.ctx.sessionController
  if (!controller?.page || typeof rt.redactSecrets !== 'function') return 'Saved tool results are unavailable in this runtime.'
  const selected = part === undefined ? parts.slice(-PART_LIMIT).reverse() : parts.filter(value => value.number === part)
  if (part !== undefined && selected.length === 0) return `Your own chat has no part ${part}.`
  const budget = AbortSignal.timeout(5_000)
  const readSignal = signal ? AbortSignal.any([signal, budget]) : budget
  const active = await savedEvents(controller, askingId, readSignal).catch(error => {
    if (signal?.aborted) throw error
    return undefined
  })
  if (!active || !isLocalOwnerTurn(active.events)) return 'Saved tool results can only be recalled in a local owner turn.'
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 6)
  let partial = selected.length < parts.length && part === undefined
  const rows = []
  for (const p of selected) {
    signal?.throwIfAborted()
    if (budget.aborted) { partial = true; break }
    const saved = p.sessionId === askingId ? active : await savedEvents(controller, p.sessionId, readSignal).catch(error => {
      if (signal?.aborted) throw error
      return undefined
    })
    if (!saved) {
      partial = true
      if (readSignal.aborted) break
      continue
    }
    partial ||= saved.partial
    const found = toolHistoryRows(saved.events, text => rt.redactSecrets(text)).reverse()
    for (const item of found) {
      if (tool && item.tool !== tool) continue
      const lower = `${item.tool} ${item.body}`.toLowerCase()
      if (!terms.every(term => lower.includes(term))) continue
      rows.push(`[part ${p.number} #${item.seq}] ${item.tool}: ${excerpt(item.body, terms.find(term => item.body.toLowerCase().includes(term)) ?? '', DISPLAY_LIMIT)}`)
      if (rows.length >= RESULT_LIMIT) break
    }
    if (rows.length >= RESULT_LIMIT) break
  }
  // A remote or IM message may have steered the live turn while the older
  // parts were being read. Verify the same owner-only turn before returning.
  if (rows.length > 0) {
    const latest = await savedEvents(controller, askingId, readSignal, { ownerCheck: true }).catch(error => {
      if (signal?.aborted) throw error
      return undefined
    })
    const turn = events => events.findLast(event => event.type === 'turn/start')?.seq
    if (!latest || turn(latest.events) !== turn(active.events) || !isLocalOwnerTurn(latest.events)) {
      return 'Saved tool results can only be recalled in a local owner turn.'
    }
  }
  const note = partial ? '\nSome history was unavailable or outside the read limit. Select a part to narrow the search.' : ''
  return rows.length ? `Saved public PubChem results (newest first; historical, not a fresh lookup):\n${rows.join('\n')}${note}` : `No saved tool results matched.${note}`
}
