import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { env } from '../../../config/env.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import { assertPremiumAccess } from '../../../shared/lib/subscription.js'
import {
  exchangeCodeForAccessToken,
  fetchWabaFromAccessToken,
} from '../services/embedded-signup.service.js'
import {
  beginSignupCompletion,
  endSignupCompletion,
  getEmbeddedSignupSession,
  waitForSignupCompletion,
  type SignupCompletionResult,
} from '../services/embedded-signup-session.service.js'
import { onboardCoexistenceStore } from '../services/onboard-coexistence.service.js'
import type { CompleteOnboardingBody } from '../validations/complete-onboarding.validation.js'

async function exchangeCodeAndOnboard(body: CompleteOnboardingBody): Promise<SignupCompletionResult> {
  const { storeId, code, state } = body
  let { wabaId, phoneNumberId } = body

  let esSession = getEmbeddedSignupSession(state)
  if (state && (!wabaId || !phoneNumberId)) {
    for (let attempt = 0; attempt < 8; attempt += 1) {
      esSession = getEmbeddedSignupSession(state)
      if (esSession?.wabaId) break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  if (esSession) {
    console.info('[whatsapp][complete-onboarding] ES session before token exchange', {
      storeId,
      eventCount: esSession.events.length,
      events: esSession.events.map((entry) => ({
        type: entry.type,
        event: entry.event,
        at: entry.at,
      })),
      verifyOtpSeen: esSession.verifyOtpSeen,
      onboardingComplete: esSession.onboardingComplete,
      wabaIdFromEs: esSession.wabaId,
      phoneNumberIdFromEs: esSession.phoneNumberId,
      cancelled: esSession.cancelled,
      errored: esSession.errored,
    })

    if (!wabaId && esSession.wabaId) wabaId = esSession.wabaId
    if (!phoneNumberId && esSession.phoneNumberId) phoneNumberId = esSession.phoneNumberId
  } else if (state) {
    console.warn('[whatsapp][complete-onboarding] no ES session events for state', { storeId })
  }

  const token = await exchangeCodeForAccessToken(code)
  console.info('[whatsapp][complete-onboarding] token exchanged', {
    storeId,
    expiresIn: token.expiresIn,
  })

  if (!wabaId) {
    wabaId = await fetchWabaFromAccessToken(token.accessToken)
    console.info('[whatsapp][complete-onboarding] wabaId from debug_token', {
      storeId,
      wabaId: wabaId ?? null,
    })
  }

  if (!wabaId) {
    throw new AppError(
      400,
      'Could not resolve WhatsApp Business Account from Meta token — ensure Embedded Signup completed',
      'EMBEDDED_SIGNUP_ASSETS_REQUIRED'
    )
  }

  return onboardCoexistenceStore({ storeId, token, wabaId, phoneNumberId })
}

export const completeOnboarding = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')

  const body = req.body as CompleteOnboardingBody
  const { storeId, code, state, wabaId, phoneNumberId } = body

  console.info('[whatsapp][complete-onboarding] START', {
    storeId,
    hasWabaId: Boolean(wabaId),
    phoneNumberId: phoneNumberId ?? null,
    hasState: Boolean(state),
    codeLength: code?.length ?? 0,
    userId: req.authUser.id,
    configuredRedirectUri: env.META.OAUTH_REDIRECT_URI ?? null,
  })

  await storeRepository.assertStoreOwner(storeId, req.authUser.id)

  const store = await storeRepository.findStoreById(storeId)
  if (!store) throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  assertPremiumAccess(store)

  // Meta's webhook, or an earlier call with the same state, may already be connecting this store.
  const stateSession = getEmbeddedSignupSession(state)
  const session =
    stateSession && Number(stateSession.storeId) === Number(storeId) ? stateSession : null

  if (session) {
    await waitForSignupCompletion(session, 25_000)
    if (session.completed) {
      console.info('[whatsapp][complete-onboarding] already connected', { storeId })
      res.status(200).json({
        success: true,
        message: 'WhatsApp connected successfully',
        data: session.completed,
      })
      return
    }
    if (!beginSignupCompletion(session, 'browser')) {
      throw new AppError(
        409,
        'WhatsApp is still connecting. Reopen Connect WhatsApp in a minute.',
        'WHATSAPP_CONNECT_IN_PROGRESS'
      )
    }
  }

  let result: SignupCompletionResult
  try {
    result = await exchangeCodeAndOnboard(body)
  } catch (err) {
    if (session) {
      endSignupCompletion(session, {
        error: err instanceof AppError ? err.message : 'AiShopy could not finish the connection.',
      })
    }
    throw err
  }
  if (session) endSignupCompletion(session, { result })

  console.info('[whatsapp][complete-onboarding] SUCCESS', {
    storeId: result.storeId,
    phoneNumberId: result.phoneNumberId,
    wabaId: result.wabaId,
    whatsappNumber: result.whatsappNumber,
    syncTriggered: result.syncTriggered,
  })

  res.status(200).json({
    success: true,
    message: 'WhatsApp connected successfully',
    data: result,
  })
})
