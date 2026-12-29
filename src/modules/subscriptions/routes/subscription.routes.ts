import { Router } from 'express'
import express from 'express'
import { requireAuth } from '../../../shared/middleware/auth.middleware.js'
import { validateBody, validateQuery } from '../../../shared/middleware/validate.middleware.js'
import { requiredStoreQuerySchema } from '../../stores/validations/store.validation.js'
import { createSubscriptionCheckout } from '../controllers/create-checkout.controller.js'
import { startSubscriptionTrial } from '../controllers/start-trial.controller.js'
import { getSubscriptionPricing } from '../controllers/get-pricing.controller.js'
import { verifySubscriptionPayment } from '../controllers/verify-payment.controller.js'
import { verifyPaddleSubscriptionPayment } from '../controllers/verify-paddle-payment.controller.js'
import { getSubscriptionCheckoutStatus } from '../controllers/get-checkout-status.controller.js'
import { syncAppleSubscription } from '../controllers/sync-apple-subscription.controller.js'
import { revenueCatWebhook } from '../controllers/revenuecat-webhook.controller.js'
import {
  subscriptionCheckoutQuerySchema,
  verifyPaddleSubscriptionSchema,
  verifySubscriptionPaymentSchema,
} from '../validations/subscription.validation.js'
import * as processPaddleWebhookService from '../services/process-paddle-webhook.service.js'
import * as processPlatformWebhookService from '../services/process-platform-webhook.service.js'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'

export const subscriptionRoutes = Router()

subscriptionRoutes.get(
  '/pricing',
  requireAuth,
  validateQuery(requiredStoreQuerySchema),
  getSubscriptionPricing
)
subscriptionRoutes.post(
  '/checkout',
  requireAuth,
  validateQuery(subscriptionCheckoutQuerySchema),
  createSubscriptionCheckout
)
subscriptionRoutes.post(
  '/trial',
  requireAuth,
  validateQuery(requiredStoreQuerySchema),
  startSubscriptionTrial
)
subscriptionRoutes.post(
  '/verify',
  requireAuth,
  validateBody(verifySubscriptionPaymentSchema),
  verifySubscriptionPayment
)
subscriptionRoutes.post(
  '/paddle/verify',
  requireAuth,
  validateBody(verifyPaddleSubscriptionSchema),
  verifyPaddleSubscriptionPayment
)
subscriptionRoutes.get('/status', requireAuth, getSubscriptionCheckoutStatus)
subscriptionRoutes.post(
  '/apple/sync',
  requireAuth,
  validateQuery(requiredStoreQuerySchema),
  syncAppleSubscription
)

export const platformRazorpayWebhookRoutes = Router()

platformRazorpayWebhookRoutes.post(
  '/',
  express.raw({ type: 'application/json' }),
  asyncHandler(async (req, res) => {
    const rawBody =
      typeof req.body === 'string'
        ? req.body
        : Buffer.isBuffer(req.body)
          ? req.body.toString('utf8')
          : JSON.stringify(req.body)

    await processPlatformWebhookService.processPlatformRazorpayWebhook(
      rawBody,
      req.headers['x-razorpay-signature'] as string | undefined
    )

    res.status(200).json({ success: true })
  })
)

export const platformPaddleWebhookRoutes = Router()

platformPaddleWebhookRoutes.post(
  '/',
  express.raw({ type: 'application/json' }),
  asyncHandler(async (req, res) => {
    const rawBody =
      typeof req.body === 'string'
        ? req.body
        : Buffer.isBuffer(req.body)
          ? req.body.toString('utf8')
          : JSON.stringify(req.body)

    await processPaddleWebhookService.processPlatformPaddleWebhook(
      rawBody,
      req.headers['paddle-signature'] as string | undefined
    )

    res.status(200).json({ success: true })
  })
)

export const revenueCatWebhookRoutes = Router()

revenueCatWebhookRoutes.post('/', revenueCatWebhook)
