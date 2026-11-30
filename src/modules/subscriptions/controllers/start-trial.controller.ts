import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as startTrialService from '../services/start-trial.service.js'
import type { RequiredStoreQuery } from '../../stores/validations/store.validation.js'

export const startSubscriptionTrial = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')

  const { store_id } = req.validatedQuery as RequiredStoreQuery
  const result = await startTrialService.startSubscriptionTrial(req.authUser.id, store_id)

  res.status(200).json({
    success: true,
    message: result.started ? 'Free trial started' : 'Free trial already used',
    data: {
      started: result.started,
      store: result.store,
      subscription_plan: result.store.subscription_plan,
      subscription_expires_at: result.store.subscription_expires_at,
    },
  })
})
