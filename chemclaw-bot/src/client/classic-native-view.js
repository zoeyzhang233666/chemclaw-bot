import { createElement as h } from 'react'
import { checkShownView } from '../shared/views.js'
import { parseReplies } from '../shared/group-replies.js'
import { groupsFor } from './surface.js'
import { contentText, isHiddenTurn, toolArgs, toolName } from './text.js'
import { t } from './i18n.js'
import { DeliveredView } from './widget-cell.js'
import { CardBoundary, GroupMessage } from './cells.js'
import { hasGenuiFence } from './genui-surfaces.js'

function displayView(title, blueprint) {
  const view = checkShownView(title, blueprint)
  return view.error === undefined && !view.interactive ? view : null
}

// Keep a failed replay candidate in its own slot. Retry re-reads only that
// candidate, because its partial argument accessors can become readable later.
function replayView(readView) {
  try {
    return readView()
  } catch {
    return { readView }
  }
}

function collectViews(block, cards) {
  if (!block || typeof block !== 'object') return
  if (block.kind === 'tool-result') {
    const name = toolName(block)
    const settled = !block.isError && !block.error && !block.meta?.stopped
    if (name === 'show_view') {
      cards.set(block.callId, settled ? replayView(() => {
        if (contentText(block.content).trim() !== 'The view is on screen.') return null
        const args = toolArgs(block)
        return displayView(args.text('title'), args.value('view'))
      }) : null)
    } else if (name === 'group_relay' && settled) {
      const readReplies = () => parseReplies(contentText(block.content)).replies
      const replay = replayView(readReplies)
      if (replay.readView) cards.set(`group:${block.callId}`, { readView: () => collectGroupViews(block, readReplies()) })
      else for (const [key, view] of collectGroupViews(block, replay)) cards.set(key, view)
    }
  }
  if (Array.isArray(block.subCalls)) {
    for (const child of block.subCalls) collectViews(child, cards)
  }
}

function collectGroupViews(block, replies) {
  return replies.flatMap((reply, index) => {
    const key = `${block.callId}:${index}`
    if (reply.kind === 'view') {
      const view = replayView(() => displayView(reply.title, reply.view))
      return view ? [[key, view]] : []
    }
    if (reply.kind === undefined && typeof reply.botId === 'string' && typeof reply.text === 'string' && hasGenuiFence(reply.text)) {
      return [[key, { reply, source: `chemclaw-bot/group/${block.callId}`, eventSeq: block.seq, contentBlockIndex: index }]]
    }
    return []
  })
}

function GroupGenuiReplay({ item, sessionId, useRoster, actions }) {
  const roster = useRoster(state => state)
  const { reply, source, eventSeq, contentBlockIndex } = item
  const bot = roster.byId[reply.botId] ?? { id: reply.botId, name: reply.name, color: reply.color ?? 'gray' }
  return h(GroupMessage, {
    bot, roster, actions, room: roster.roomsById[sessionId], text: reply.text, time: reply.time, duration: reply.duration,
    genui: [{ source, threadId: sessionId, eventSeq, contentBlockIndex }],
  })
}

function NativeReplayCard({ item, sessionId, useRoster, actions }) {
  const view = item.readView ? item.readView() : item
  if (Array.isArray(view)) return renderReplays(view, { sessionId, useRoster, actions })
  if (view === null) return null
  return view.reply
    ? h(GroupGenuiReplay, { item: view, sessionId, useRoster, actions })
    : h('div', { className: 'bt-q-inline', 'data-classic-native-view': '' }, h(DeliveredView, view))
}

const renderReplays = (views, props) => views.map(([id, item]) =>
  h(CardBoundary, { key: `${props.sessionId}:${id}` }, h(NativeReplayCard, { item, ...props })))

export function ClassicNativeViews({ sessionId, turn, useClassicViewCalls, useRoster, useSurface, actions }) {
  const tools = useClassicViewCalls(String(turn.turn))
  const expertSurface = useSurface(state => groupsFor(state).conversation)
  const replayAllowed = useRoster(state => state.ready && !isHiddenTurn(state, sessionId, turn.turn))
  const teamOwned = useRoster(state => state.byId[sessionId] !== undefined || state.roomsById[sessionId] !== undefined)
  if (expertSurface || !replayAllowed) return null
  const cards = new Map()
  for (const { root } of tools) collectViews(root, cards)
  const views = [...cards].filter(([, view]) => view !== null)
  if (views.length > 0) return renderReplays(views, { sessionId, useRoster, actions })
  return cards.size > 0 && !teamOwned ? h('p', { role: 'status', className: 'bt-view-muted' }, t('The native card could not be displayed.')) : null
}
