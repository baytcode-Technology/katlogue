import { supabaseAdmin } from '../../../config/supabase.js'
import { AppError } from '../../../shared/errors/app.error.js'

export type StoreReplyRule = {
  id: number
  store_id: number
  match_text: string
  reply_text: string
  enabled: boolean
  sort_order: number
  created_at: string
  updated_at: string
}

export async function listReplyRules(storeId: number): Promise<StoreReplyRule[]> {
  const { data, error } = await supabaseAdmin
    .from('store_reply_rules')
    .select('*')
    .eq('store_id', storeId)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })

  if (error) {
    const message = error.message ?? ''
    if (message.toLowerCase().includes('store_reply_rules') || message.toLowerCase().includes('schema cache')) {
      return []
    }
    throw new AppError(400, error.message, 'REPLY_RULE_LOOKUP_FAILED')
  }

  return (data ?? []) as StoreReplyRule[]
}

export async function insertReplyRule(input: {
  storeId: number
  matchText: string
  replyText: string
  enabled?: boolean
  sortOrder?: number
}): Promise<StoreReplyRule> {
  const { data, error } = await supabaseAdmin
    .from('store_reply_rules')
    .insert({
      store_id: input.storeId,
      match_text: input.matchText,
      reply_text: input.replyText,
      enabled: input.enabled ?? true,
      sort_order: input.sortOrder ?? 0,
    })
    .select('*')
    .single()

  if (error) {
    throw new AppError(400, error.message, 'REPLY_RULE_CREATE_FAILED')
  }

  return data as StoreReplyRule
}

export async function updateReplyRule(input: {
  storeId: number
  ruleId: number
  matchText?: string
  replyText?: string
  enabled?: boolean
  sortOrder?: number
}): Promise<StoreReplyRule> {
  const patch: Record<string, unknown> = { updated_at: new Date().toISOString() }
  if (input.matchText !== undefined) patch.match_text = input.matchText
  if (input.replyText !== undefined) patch.reply_text = input.replyText
  if (input.enabled !== undefined) patch.enabled = input.enabled
  if (input.sortOrder !== undefined) patch.sort_order = input.sortOrder

  const { data, error } = await supabaseAdmin
    .from('store_reply_rules')
    .update(patch)
    .eq('id', input.ruleId)
    .eq('store_id', input.storeId)
    .select('*')
    .maybeSingle()

  if (error) {
    throw new AppError(400, error.message, 'REPLY_RULE_UPDATE_FAILED')
  }
  if (!data) {
    throw new AppError(404, 'Reply rule not found', 'REPLY_RULE_NOT_FOUND')
  }

  return data as StoreReplyRule
}

export async function deleteReplyRule(storeId: number, ruleId: number): Promise<void> {
  const { data, error } = await supabaseAdmin
    .from('store_reply_rules')
    .delete()
    .eq('id', ruleId)
    .eq('store_id', storeId)
    .select('id')
    .maybeSingle()

  if (error) {
    throw new AppError(400, error.message, 'REPLY_RULE_DELETE_FAILED')
  }
  if (!data) {
    throw new AppError(404, 'Reply rule not found', 'REPLY_RULE_NOT_FOUND')
  }
}
