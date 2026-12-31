import { randomUUID } from 'crypto'
import { supabaseAdmin } from '../../../config/supabase.js'
import { AppError } from '../../../shared/errors/app.error.js'
import type { InboxChannel } from './conversation-ai.repository.js'

/** This running server. A restart gets a new id, so it never mistakes old work for its own. */
const SERVER_ID = randomUUID()
/** How long a chat stays reserved without a sign of life from the server answering it. */
export const LEASE_MS = 45_000
const TABLE = 'inbox_ai_waiting'

export type WaitingReply = {
  channel: InboxChannel
  message_id: number
  store_id: number
  conversation_id: number
  customer_key: string
  meta_message_id: string | null
  text_body: string
  media: { type: string; mediaId: string | null } | null
  /** A photo that may be a payment screenshot and is not checked yet. */
  needs_proof: boolean
  attempts: number
  /** Set just before the first message goes out. Such a reply is never sent a second time. */
  sending_at: string | null
  created_at: string
}

export type WaitingChat = { channel: InboxChannel; conversationId: number; messageId: number }

type DbError = { code?: string; message: string }

let warned = false
/** The table is added by migration 076. Until then replies work as before, without recovery. */
function tableMissing(error: DbError): boolean {
  if (error.code !== 'PGRST205' && error.code !== '42P01') return false
  if (!warned) {
    warned = true
    console.warn('[waiting-replies] table inbox_ai_waiting is missing. Run migration 076 to recover lost replies.')
  }
  return true
}

function fail(error: DbError): never {
  throw new AppError(400, error.message, 'WAITING_REPLY_FAILED')
}

const inMs = (ms: number) => new Date(Date.now() + ms).toISOString()

/** 'exists' means this message is already being handled. 'off' means it cannot be remembered. */
export async function saveWaiting(
  row: Omit<WaitingReply, 'attempts' | 'sending_at' | 'created_at'>,
  leaseMs: number
): Promise<'saved' | 'exists' | 'off'> {
  const { error } = await supabaseAdmin
    .from(TABLE)
    .insert({ ...row, locked_by: SERVER_ID, locked_until: inMs(leaseMs) })
  if (!error) return 'saved'
  if (error.code === '23505') return 'exists'
  if (!tableMissing(error)) console.error('[waiting-replies] save failed:', error.message)
  return 'off'
}

export async function findDue(): Promise<WaitingReply[]> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .select('*')
    .lt('locked_until', inMs(0))
    .order('message_id', { ascending: true })
    .limit(100)
  if (error) return tableMissing(error) ? [] : fail(error)
  return (data ?? []) as WaitingReply[]
}

/** Reserves one row. When two servers try, only one gets it. */
export async function claimDue(row: WaitingReply): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ locked_by: SERVER_ID, locked_until: inMs(LEASE_MS), attempts: row.attempts + 1 })
    .eq('channel', row.channel)
    .eq('message_id', row.message_id)
    .eq('attempts', row.attempts)
    .lt('locked_until', inMs(0))
    .select('message_id')
  if (error) fail(error)
  return (data ?? []).length > 0
}

/** Removes a row that will not be answered automatically. True for the one server that did it. */
export async function removeDue(row: WaitingReply): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .delete()
    .eq('channel', row.channel)
    .eq('message_id', row.message_id)
    .eq('attempts', row.attempts)
    .lt('locked_until', inMs(0))
    .select('message_id')
  if (error) fail(error)
  return (data ?? []).length > 0
}

/**
 * The last check before the customer gets a message. False when another server took this
 * chat over, or when a reply to it already started going out.
 */
export async function startSending(chat: WaitingChat): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from(TABLE)
    .update({ sending_at: inMs(0) })
    .eq('channel', chat.channel)
    .eq('conversation_id', chat.conversationId)
    .eq('needs_proof', false)
    .eq('locked_by', SERVER_ID)
    .is('sending_at', null)
    .lte('message_id', chat.messageId)
    .select('message_id')
  if (error) return tableMissing(error) ? true : fail(error)
  return (data ?? []).some((row) => Number(row.message_id) === Number(chat.messageId))
}

/** One reply covers every earlier message of the chat, except photos still to be checked. */
export async function finishWaiting(chat: WaitingChat): Promise<void> {
  const { error } = await supabaseAdmin
    .from(TABLE)
    .delete()
    .eq('channel', chat.channel)
    .eq('conversation_id', chat.conversationId)
    .eq('needs_proof', false)
    .lte('message_id', chat.messageId)
  if (error && !tableMissing(error)) fail(error)
}

export async function finishProof(chat: WaitingChat, answered: boolean): Promise<void> {
  const table = supabaseAdmin.from(TABLE)
  const { error } = await (answered ? table.delete() : table.update({ needs_proof: false }))
    .eq('channel', chat.channel)
    .eq('message_id', chat.messageId)
  if (error && !tableMissing(error)) fail(error)
}

/** Hands messages back so they are tried again after `delayMs`. */
export async function releaseWaiting(
  chat: WaitingChat,
  options: { delayMs: number; notSent: boolean; only: boolean }
): Promise<void> {
  const query = supabaseAdmin
    .from(TABLE)
    .update({ locked_until: inMs(options.delayMs), ...(options.notSent ? { sending_at: null } : {}) })
    .eq('channel', chat.channel)
    .eq('conversation_id', chat.conversationId)
    .eq('locked_by', SERVER_ID)
  const { error } = await (options.only
    ? query.eq('message_id', chat.messageId)
    : query.lte('message_id', chat.messageId))
  if (error && !tableMissing(error)) fail(error)
}

export async function renewLeases(channel: InboxChannel, messageIds: number[]): Promise<void> {
  if (messageIds.length === 0) return
  const { error } = await supabaseAdmin
    .from(TABLE)
    .update({ locked_until: inMs(LEASE_MS) })
    .eq('channel', channel)
    .eq('locked_by', SERVER_ID)
    .in('message_id', messageIds)
  if (error && !tableMissing(error)) fail(error)
}
