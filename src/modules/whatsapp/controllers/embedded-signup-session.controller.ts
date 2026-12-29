import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import {
  getEmbeddedSignupSession,
  parseEmbeddedSignupState,
} from '../services/embedded-signup-session.service.js'

/** Lets the AiShopy bridge poll for WABA assets after Meta's last screen. */
export const embeddedSignupSessionStatus = asyncHandler(async (req: Request, res: Response) => {
  const state = String(req.query.state ?? '').trim()
  if (!state) {
    throw new AppError(400, 'state query parameter is required', 'ES_STATE_REQUIRED')
  }
  if (!parseEmbeddedSignupState(state)) {
    throw new AppError(400, 'Invalid embedded signup state', 'ES_INVALID_STATE')
  }

  const session = getEmbeddedSignupSession(state)
  res.status(200).json({
    success: true,
    data: {
      storeId: session?.storeId ?? null,
      eventCount: session?.events.length ?? 0,
      verifyOtpSeen: session?.verifyOtpSeen ?? false,
      onboardingComplete: session?.onboardingComplete ?? false,
      wabaId: session?.wabaId ?? null,
      phoneNumberId: session?.phoneNumberId ?? null,
      connected: Boolean(session?.completed),
      connectionError: session?.completionError ?? null,
    },
  })
})
