import {
  LEASE_MS,
  claimDue,
  findDue,
  finishProof,
  finishWaiting,
  releaseWaiting,
  removeDue,
  renewLeases,
  saveWaiting,
  type WaitingChat,
  type WaitingReply,
} from '../repositories/waiting-reply.repository.js'
import { runningChats, takePendingInboxAi } from '../debounce.js'

const MAX_ATTEMPTS = 3
const RETRY_DELAY_MS = 20_000
const CHECK_EVERY_MS = 15_000
/** Older than this, a person should answer instead of the AI. */
export const LATE_MS = 10 * 60_000
const MAX_CHATS_PER_CHECK = 20

/** Messages this server is answering right now. Their reservation is renewed until they are done. */
const active = new Map<string, WaitingChat>()
const activeKey = (chat: WaitingChat) => `${chat.channel}:${chat.messageId}`
let draining = false

export const isDraining = () => draining
export const isTracked = (chat: WaitingChat) => active.has(activeKey(chat))

function sameChat(a: WaitingChat, b: WaitingChat): boolean {
  return a.channel === b.channel && Number(a.conversationId) === Number(b.conversationId)
}

function forget(chat: WaitingChat, only: boolean): void {
  for (const [key, other] of active) {
    if (!sameChat(chat, other)) continue
    if (only ? other.messageId === chat.messageId : other.messageId <= chat.messageId) active.delete(key)
  }
}

export async function rememberWaiting(
  row: Parameters<typeof saveWaiting>[0]
): Promise<'saved' | 'exists' | 'off'> {
  const state = await saveWaiting(row, draining ? 0 : LEASE_MS)
  if (state === 'saved' && !draining) {
    const chat = { channel: row.channel, conversationId: row.conversation_id, messageId: row.message_id }
    active.set(activeKey(chat), chat)
  }
  return state
}

export async function markAnswered(chat: WaitingChat): Promise<void> {
  await finishWaiting(chat)
  forget(chat, false)
}

export async function markProofChecked(chat: WaitingChat, answered: boolean): Promise<void> {
  await finishProof(chat, answered)
  if (answered) forget(chat, true)
}

/** Lets this or another server try again. `only` leaves the chat's earlier messages alone. */
export async function handBack(
  chat: WaitingChat,
  options: { notSent?: boolean; only?: boolean; now?: boolean }
): Promise<void> {
  forget(chat, options.only === true)
  try {
    await releaseWaiting(chat, {
      delayMs: options.now ? 0 : RETRY_DELAY_MS,
      notSent: options.notSent === true,
      only: options.only === true,
    })
  } catch (err) {
    // The reservation runs out by itself.
    console.error('[waiting-replies] release failed:', err instanceof Error ? err.message : err)
  }
}

export type WaitingHandlers = {
  answer: (row: WaitingReply) => void
  checkPhoto: (row: WaitingReply) => void
  alertStaff: (row: WaitingReply) => Promise<void>
}

let checking = false

/** Picks up messages whose reply was lost to a restart, a crash or a failed send. */
export async function checkWaitingReplies(handlers: WaitingHandlers): Promise<void> {
  if (checking || draining) return
  checking = true
  try {
    const chats = new Map<string, WaitingReply[]>()
    for (const row of await findDue()) {
      const key = `${row.channel}:${row.conversation_id}`
      chats.set(key, [...(chats.get(key) ?? []), row])
    }
    for (const rows of [...chats.values()].slice(0, MAX_CHATS_PER_CHECK)) {
      if (draining) return
      const toChat = (row: WaitingReply): WaitingChat => ({
        channel: row.channel,
        conversationId: row.conversation_id,
        messageId: row.message_id,
      })
      if ([...active.values()].some((chat) => sameChat(chat, toChat(rows[0])))) continue

      let lost: WaitingReply | null = null
      const ready: WaitingReply[] = []
      for (const row of rows) {
        const late = !row.needs_proof && Date.now() - Date.parse(row.created_at) > LATE_MS
        if (row.sending_at || row.attempts >= MAX_ATTEMPTS || late) {
          if (await removeDue(row)) lost = row
        } else if (await claimDue(row)) {
          active.set(activeKey(toChat(row)), toChat(row))
          ready.push(row)
        }
      }
      if (lost) {
        console.warn('[waiting-replies] staff alerted channel=%s conversation=%d', lost.channel, lost.conversation_id)
        await handlers.alertStaff(lost)
      }
      for (const row of ready.filter((item) => item.needs_proof)) handlers.checkPhoto(row)
      const last = ready.filter((item) => !item.needs_proof).pop()
      if (last) {
        console.info('[waiting-replies] trying again channel=%s conversation=%d', last.channel, last.conversation_id)
        handlers.answer(last)
      }
    }
  } finally {
    checking = false
  }
}

async function renewActive(): Promise<void> {
  for (const channel of ['whatsapp', 'instagram'] as const) {
    const ids = [...active.values()].filter((chat) => chat.channel === channel).map((chat) => chat.messageId)
    await renewLeases(channel, ids)
  }
}

/**
 * `retry` is off on a developer's computer, which may share the live database and must not
 * answer live customers.
 */
export function startWaitingReplies(handlers: WaitingHandlers, options: { retry: boolean }): void {
  const tick = async () => {
    try {
      await renewActive()
      if (options.retry) await checkWaitingReplies(handlers)
    } catch (err) {
      console.error('[waiting-replies] check failed:', err instanceof Error ? err.message : err)
    }
  }
  setTimeout(() => void tick(), 2_000).unref()
  setInterval(() => void tick(), CHECK_EVERY_MS).unref()
}

/** Before the server stops: finish replies being written, hand the rest to the next server. */
export async function drainWaitingReplies(maxMs: number): Promise<void> {
  draining = true
  for (const job of takePendingInboxAi()) {
    const chat = [...active.values()].find((item) => item.messageId === job.messageId && job.key.startsWith(`${item.channel}:`))
    if (chat) await handBack(chat, { now: true })
    else void job.run()
  }
  const deadline = Date.now() + maxMs
  while (runningChats().length > 0 && Date.now() < deadline) {
    await Promise.race([
      Promise.allSettled(runningChats()),
      new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()))),
    ])
  }
}
