import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { phoneDigits } from '../../../shared/utils/phone.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import {
  claimSignupNumber,
  getEmbeddedSignupSession,
} from '../services/embedded-signup-session.service.js'

/** Saves which number the owner is connecting, so Meta's webhook can be matched to the store. */
export const embeddedSignupNumber = asyncHandler(async (req: Request, res: Response) => {
  const body = (req.body ?? {}) as { state?: unknown; number?: unknown }
  const state = String(body.state ?? '').trim()
  let digits = phoneDigits(String(body.number ?? '')).replace(/^0+/, '')

  const storeId = getEmbeddedSignupSession(state)?.storeId
  if (digits.length === 10 && storeId) {
    const store = await storeRepository.findStoreById(storeId)
    if (['india', 'in'].includes(store?.country?.trim().toLowerCase() ?? '')) digits = `91${digits}`
  }

  if (digits.length < 8 || digits.length > 15) {
    throw new AppError(
      400,
      'Enter the full WhatsApp Business number with country code.',
      'ES_NUMBER_INVALID'
    )
  }

  const session = claimSignupNumber(state, digits)
  console.info('[whatsapp][embedded-signup] number saved', {
    storeId: session.storeId,
    endsWith: digits.slice(-4),
  })

  res.status(200).json({ success: true, data: { number: digits } })
})
