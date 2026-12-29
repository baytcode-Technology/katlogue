import { Router } from 'express'
import { requireAuth } from '../../../shared/middleware/auth.middleware.js'
import {
  validateBody,
  validateParams,
} from '../../../shared/middleware/validate.middleware.js'
import { getInboxAiSettings } from '../controllers/get-settings.controller.js'
import { updateInboxAiSettings } from '../controllers/update-settings.controller.js'
import {
  createReplyRule,
  deleteReplyRule,
  listReplyRules,
  updateReplyRule,
} from '../controllers/reply-rules.controller.js'
import {
  createReplyRuleSchema,
  inboxAiStoreParamsSchema,
  replyRuleParamsSchema,
  updateInboxAiSettingsSchema,
  updateReplyRuleSchema,
} from '../validations/inbox-ai.validation.js'

const router = Router({ mergeParams: true })

router.get(
  '/settings',
  requireAuth,
  validateParams(inboxAiStoreParamsSchema),
  getInboxAiSettings
)

router.patch(
  '/settings',
  requireAuth,
  validateParams(inboxAiStoreParamsSchema),
  validateBody(updateInboxAiSettingsSchema),
  updateInboxAiSettings
)

router.get(
  '/reply-rules',
  requireAuth,
  validateParams(inboxAiStoreParamsSchema),
  listReplyRules
)

router.post(
  '/reply-rules',
  requireAuth,
  validateParams(inboxAiStoreParamsSchema),
  validateBody(createReplyRuleSchema),
  createReplyRule
)

router.patch(
  '/reply-rules/:ruleId',
  requireAuth,
  validateParams(replyRuleParamsSchema),
  validateBody(updateReplyRuleSchema),
  updateReplyRule
)

router.delete(
  '/reply-rules/:ruleId',
  requireAuth,
  validateParams(replyRuleParamsSchema),
  deleteReplyRule
)

export default router
