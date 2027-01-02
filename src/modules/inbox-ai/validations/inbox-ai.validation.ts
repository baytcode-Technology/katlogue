import { z } from 'zod'
import { entityId } from '../../../shared/validations/zod-helpers.js'
import { MAX_WELCOME_LENGTH } from '../lib/welcome-message.js'

export const inboxAiStoreParamsSchema = z.object({
  storeId: entityId('Invalid store id'),
})

export const updateInboxAiSettingsSchema = z
  .object({
    ai_auto_reply_enabled: z.boolean().optional(),
    preset_replies_enabled: z.boolean().optional(),
    ai_system_prompt: z.union([z.string().trim().max(8000), z.null()]).optional(),
    ai_language: z.union([z.string().trim().max(16), z.null()]).optional(),
    ai_order_confirm_reply: z.union([z.string().trim().max(2000), z.null()]).optional(),
    welcome_message_enabled: z.boolean().optional(),
    welcome_message: z.union([z.string().trim().max(MAX_WELCOME_LENGTH), z.null()]).optional(),
    ai_third_party_consent: z.literal(true).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field is required',
  })

export const setReplyModeSchema = z.object({
  reply_mode: z.enum(['ai', 'manual']),
})

export const setReplyModeParamsSchema = z.object({
  conversationId: entityId('Invalid conversation id'),
})

export const setReplyModeQuerySchema = z.object({
  store_id: entityId('Invalid store id'),
})

export const replyRuleParamsSchema = z.object({
  storeId: entityId('Invalid store id'),
  ruleId: entityId('Invalid reply rule id'),
})

export const createReplyRuleSchema = z.object({
  match_text: z.string().trim().min(1).max(200),
  reply_text: z.string().trim().min(1).max(2000),
  enabled: z.boolean().optional(),
})

export const updateReplyRuleSchema = z
  .object({
    match_text: z.string().trim().min(1).max(200).optional(),
    reply_text: z.string().trim().min(1).max(2000).optional(),
    enabled: z.boolean().optional(),
    sort_order: z.number().int().min(0).max(1000).optional(),
  })
  .refine((body) => Object.keys(body).length > 0, {
    message: 'At least one field is required',
  })
