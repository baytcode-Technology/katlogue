import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import {
  hasAiAccess,
  hasMarketingAccess,
  hasPremiumAccess,
} from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import {
  readStoreOrderConfirmReply,
  saveStoreOrderConfirmReply,
} from '../lib/order-confirm-persist.js'
import { welcomeMessageReady, welcomeMessageSettings } from '../lib/welcome-message.js'

export const updateInboxAiSettings = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')

  const { storeId } = req.params as { storeId: string }
  const body = req.body as {
    ai_auto_reply_enabled?: boolean
    preset_replies_enabled?: boolean
    ai_system_prompt?: string | null
    ai_language?: string | null
    ai_order_confirm_reply?: string | null
    welcome_message_enabled?: boolean
    welcome_message?: string | null
    ai_third_party_consent?: true
  }

  await storeRepository.assertStoreMember(Number(storeId), req.authUser.id)

  const existing = await storeRepository.findStoreById(Number(storeId))
  if (!existing) throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')

  if (body.ai_auto_reply_enabled === true && !hasAiAccess(existing)) {
    throw new AppError(
      403,
      'Inbox AI auto-reply requires a Gold plan',
      'SUBSCRIPTION_REQUIRED'
    )
  }

  if (body.preset_replies_enabled === true && !hasPremiumAccess(existing)) {
    throw new AppError(
      403,
      'Preset replies require a Silver or Gold plan',
      'SUBSCRIPTION_REQUIRED'
    )
  }

  if (body.welcome_message_enabled === true && !hasPremiumAccess(existing)) {
    throw new AppError(
      403,
      'The welcome message requires a Silver or Gold plan',
      'SUBSCRIPTION_REQUIRED'
    )
  }

  const changesWelcome = body.welcome_message_enabled !== undefined || body.welcome_message !== undefined
  if (changesWelcome && !welcomeMessageReady(existing)) {
    throw new AppError(
      503,
      'The welcome message is not available yet. Please try again later.',
      'WELCOME_MESSAGE_NOT_READY'
    )
  }

  const enablingAi = body.ai_auto_reply_enabled === true
  const hasStoredConsent = Boolean(existing.ai_third_party_consent_at)
  const consentProvided = body.ai_third_party_consent === true

  if (enablingAi && !hasStoredConsent && !consentProvided) {
    throw new AppError(
      403,
      'Third-party AI consent is required to enable Chat Boat',
      'AI_CONSENT_REQUIRED'
    )
  }

  let store = await storeRepository.updateStore(Number(storeId), {
    ...(body.ai_auto_reply_enabled !== undefined
      ? { ai_auto_reply_enabled: body.ai_auto_reply_enabled }
      : {}),
    ...(body.preset_replies_enabled !== undefined
      ? { preset_replies_enabled: body.preset_replies_enabled }
      : {}),
    ...(body.ai_system_prompt !== undefined ? { ai_system_prompt: body.ai_system_prompt } : {}),
    ...(body.ai_language !== undefined ? { ai_language: body.ai_language } : {}),
    ...(body.welcome_message_enabled !== undefined
      ? { welcome_message_enabled: body.welcome_message_enabled }
      : {}),
    ...(body.welcome_message !== undefined ? { welcome_message: body.welcome_message || null } : {}),
    ...(consentProvided
      ? { ai_third_party_consent_at: new Date().toISOString() }
      : {}),
  })

  if (body.ai_order_confirm_reply !== undefined) {
    store = await saveStoreOrderConfirmReply(store, body.ai_order_confirm_reply)
  }

  const silverGoldReady = await areSilverGoldPlansReady()

  res.status(200).json({
    success: true,
    message: 'Inbox AI settings updated',
    data: {
      ai_auto_reply_enabled: store.ai_auto_reply_enabled ?? false,
      preset_replies_enabled: store.preset_replies_enabled ?? false,
      ai_system_prompt: store.ai_system_prompt,
      ai_language: store.ai_language,
      ai_order_confirm_reply: readStoreOrderConfirmReply(store),
      ...welcomeMessageSettings(store),
      ai_third_party_consented: Boolean(store.ai_third_party_consent_at),
      premium: hasPremiumAccess(store),
      ai_access: hasAiAccess(store),
      marketing_access: silverGoldReady ? hasMarketingAccess(store) : hasPremiumAccess(store),
    },
  })
})
