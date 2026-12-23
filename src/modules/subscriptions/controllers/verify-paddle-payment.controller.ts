import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as activateSubscriptionService from '../services/activate-subscription.service.js'

export const verifyPaddleSubscriptionPayment = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')

  const checkoutId = Number((req.body as { checkout_id?: number }).checkout_id)
  const result = await activateSubscriptionService.verifyAndActivatePaddleSubscription({
    ownerId: req.authUser.id,
    checkoutId,
  })

  res.status(200).json({
    success: true,
    message: 'Subscription activated',
    data: {
      store: result.store,
      subscription_plan: result.store.subscription_plan,
      subscription_expires_at: result.store.subscription_expires_at,
    },
  })
})
