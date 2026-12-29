import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { assertPremiumAccess } from '../../../shared/lib/subscription.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import * as replyRuleRepository from '../repositories/reply-rule.repository.js'

async function requirePaidStore(storeId: number, userId: string) {
  await storeRepository.assertStoreMember(storeId, userId)
  const store = await storeRepository.findStoreById(storeId)
  if (!store) throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  assertPremiumAccess(store)
  return store
}

export const listReplyRules = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const storeId = Number((req.params as { storeId: string }).storeId)
  await requirePaidStore(storeId, req.authUser.id)
  const rules = await replyRuleRepository.listReplyRules(storeId)
  res.status(200).json({ success: true, data: { rules } })
})

export const createReplyRule = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const storeId = Number((req.params as { storeId: string }).storeId)
  await requirePaidStore(storeId, req.authUser.id)
  const body = req.body as { match_text: string; reply_text: string; enabled?: boolean }
  const rule = await replyRuleRepository.insertReplyRule({
    storeId,
    matchText: body.match_text.trim(),
    replyText: body.reply_text.trim(),
    enabled: body.enabled,
  })
  res.status(201).json({ success: true, data: { rule } })
})

export const updateReplyRule = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const { storeId, ruleId } = req.params as { storeId: string; ruleId: string }
  await requirePaidStore(Number(storeId), req.authUser.id)
  const body = req.body as {
    match_text?: string
    reply_text?: string
    enabled?: boolean
    sort_order?: number
  }
  const rule = await replyRuleRepository.updateReplyRule({
    storeId: Number(storeId),
    ruleId: Number(ruleId),
    matchText: body.match_text?.trim(),
    replyText: body.reply_text?.trim(),
    enabled: body.enabled,
    sortOrder: body.sort_order,
  })
  res.status(200).json({ success: true, data: { rule } })
})

export const deleteReplyRule = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const { storeId, ruleId } = req.params as { storeId: string; ruleId: string }
  await requirePaidStore(Number(storeId), req.authUser.id)
  await replyRuleRepository.deleteReplyRule(Number(storeId), Number(ruleId))
  res.status(200).json({ success: true, message: 'Reply rule deleted' })
})
