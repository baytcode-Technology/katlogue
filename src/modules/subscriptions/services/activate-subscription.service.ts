import * as storeRepository from '../../stores/repositories/store.repository.js'
import * as checkoutRepository from '../repositories/subscription-checkout.repository.js'
import {
  computeBusinessExpiry,
  getSubscriptionExpiryEndMs,
  planFromCheckout,
  type SubscriptionPlan,
} from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { verifyPlatformPaymentSignature } from './platform-razorpay.service.js'
import {
  getPaddleTransaction,
  isPaddleTransactionPaid,
} from './platform-paddle.service.js'

function laterDate(a: string | null, b: string | null): string | null {
  if (!a || !b) return a ?? b
  return getSubscriptionExpiryEndMs(a) >= getSubscriptionExpiryEndMs(b) ? a : b
}

/**
 * Only call for a payment the provider has confirmed. "paid" is written last, so a failure
 * at any point leaves the checkout open and the provider's or the app's next try finishes it.
 * The end date is fixed first, so trying again never adds a second month.
 */
export async function activateSubscriptionFromCheckout(input: {
  checkoutId: number
  providerPaymentId: string
  paidAt?: string
  /** Keeps this plan as it is, for renewals. */
  plan?: SubscriptionPlan
}): Promise<{ store: Awaited<ReturnType<typeof storeRepository.activateBusinessSubscription>> }> {
  const checkout = await checkoutRepository.findCheckoutById(input.checkoutId)
  if (!checkout) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }

  const store = await storeRepository.findStoreById(checkout.store_id)
  if (!store) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }

  if (checkout.status === 'paid') return { store }

  const expiresAt =
    checkout.period_expires_at ??
    (await checkoutRepository.claimCheckoutPeriod(
      checkout.id,
      computeBusinessExpiry(
        laterDate(
          store.subscription_expires_at,
          await checkoutRepository.findUnfinishedPeriod(checkout.store_id)
        )
      )
    ))

  // A later payment may already have moved the store further. Never shorten that.
  const alreadyLater =
    store.subscription_expires_at !== null &&
    getSubscriptionExpiryEndMs(store.subscription_expires_at) > getSubscriptionExpiryEndMs(expiresAt)
  const updatedStore = alreadyLater
    ? store
    : await storeRepository.activateStoreSubscription(
        checkout.store_id,
        expiresAt,
        input.plan ?? planFromCheckout(checkout.plan, await areSilverGoldPlansReady())
      )

  await checkoutRepository.updateCheckout(checkout.id, {
    status: 'paid',
    provider_payment_id: input.providerPaymentId,
    paid_at: input.paidAt ?? new Date().toISOString(),
  })
  return { store: updatedStore }
}

async function rememberPaddleSubscription(storeId: number, subscriptionId: string | null) {
  if (!subscriptionId) return
  await storeRepository.setPaddleSubscriptionId(storeId, subscriptionId)
}

export async function verifyAndActivatePaddleSubscription(input: {
  ownerId: string
  checkoutId: number
}) {
  const checkout = await checkoutRepository.findCheckoutById(input.checkoutId)
  if (!checkout) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }

  if (checkout.owner_id !== input.ownerId) {
    throw new AppError(403, 'You do not have access to this checkout', 'FORBIDDEN')
  }

  if (checkout.provider !== 'paddle') {
    throw new AppError(400, 'Checkout is not a Paddle checkout', 'INVALID_CHECKOUT')
  }

  const transaction = await getPaddleTransaction(checkout.provider_order_id)
  if (transaction.id !== checkout.provider_order_id) {
    throw new AppError(400, 'Paddle transaction does not match checkout', 'INVALID_CHECKOUT')
  }

  const customStoreId = transaction.custom_data?.store_id
  if (customStoreId != null && String(customStoreId) !== String(checkout.store_id)) {
    throw new AppError(400, 'Paddle transaction does not match checkout', 'INVALID_CHECKOUT')
  }

  if (!isPaddleTransactionPaid(transaction.status)) {
    throw new AppError(400, 'Paddle payment is not completed yet', 'PAYMENT_NOT_COMPLETED')
  }

  const result = await activateSubscriptionFromCheckout({
    checkoutId: checkout.id,
    providerPaymentId: transaction.id,
  })
  await rememberPaddleSubscription(checkout.store_id, transaction.subscription_id)
  return result
}

export async function activatePaddleTransaction(transactionId: string): Promise<void> {
  const transaction = await getPaddleTransaction(transactionId)
  if (!isPaddleTransactionPaid(transaction.status)) return

  const checkout = await checkoutRepository.findCheckoutByProviderOrderId(transaction.id)
  if (checkout) {
    // A renewal whose first try failed keeps the plan that was written down for it.
    const renewalOf = transaction.subscription_id
      ? await storeRepository.findStoreByPaddleSubscriptionId(transaction.subscription_id)
      : null
    await activateSubscriptionFromCheckout({
      checkoutId: checkout.id,
      providerPaymentId: transaction.id,
      ...(renewalOf ? { plan: checkout.plan } : {}),
    })
    await rememberPaddleSubscription(checkout.store_id, transaction.subscription_id)
    return
  }

  if (!transaction.subscription_id) return

  const store = await storeRepository.findStoreByPaddleSubscriptionId(transaction.subscription_id)
  if (!store) return

  const silverGoldReady = await areSilverGoldPlansReady()
  const renewalPlan =
    !silverGoldReady
      ? store.subscription_plan === 'enterprise'
        ? 'enterprise'
        : 'business'
      : store.subscription_plan === 'silver'
        ? 'silver'
        : store.subscription_plan === 'business'
          ? 'business'
          : 'gold'
  const renewalAmount =
    renewalPlan === 'silver' ? 14 : renewalPlan === 'business' ? 20 : 30
  let renewal: { id: number } | null
  try {
    renewal = await checkoutRepository.insertCheckout({
      store_id: store.id,
      owner_id: store.owner_id,
      provider: 'paddle',
      provider_order_id: transaction.id,
      amount: renewalAmount,
      currency: 'USD',
      plan: renewalPlan,
    })
  } catch {
    renewal = await checkoutRepository.findCheckoutByProviderOrderId(transaction.id)
  }
  if (!renewal) {
    throw new AppError(400, 'Could not record Paddle renewal', 'SUBSCRIPTION_CHECKOUT_CREATE_FAILED')
  }

  await activateSubscriptionFromCheckout({
    checkoutId: renewal.id,
    providerPaymentId: transaction.id,
    plan: renewalPlan,
  })
}

export async function activateSubscriptionByProviderOrderId(input: {
  providerOrderId: string
  providerPaymentId: string
  paidAt?: string
}): Promise<void> {
  const checkout = await checkoutRepository.findCheckoutByProviderOrderId(input.providerOrderId)
  if (!checkout) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }

  await activateSubscriptionFromCheckout({
    checkoutId: checkout.id,
    providerPaymentId: input.providerPaymentId,
    paidAt: input.paidAt,
  })
}

export async function verifyAndActivateSubscription(input: {
  ownerId: string
  checkoutId: number
  razorpayOrderId: string
  razorpayPaymentId: string
  razorpaySignature: string
}) {
  const checkout = await checkoutRepository.findCheckoutById(input.checkoutId)
  if (!checkout) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }

  if (checkout.owner_id !== input.ownerId) {
    throw new AppError(403, 'You do not have access to this checkout', 'FORBIDDEN')
  }

  if (checkout.provider_order_id !== input.razorpayOrderId) {
    throw new AppError(400, 'Razorpay order does not match checkout', 'INVALID_CHECKOUT')
  }

  const valid = verifyPlatformPaymentSignature({
    orderId: input.razorpayOrderId,
    paymentId: input.razorpayPaymentId,
    signature: input.razorpaySignature,
  })

  if (!valid) {
    throw new AppError(400, 'Invalid Razorpay payment signature', 'INVALID_PAYMENT_SIGNATURE')
  }

  return activateSubscriptionFromCheckout({
    checkoutId: checkout.id,
    providerPaymentId: input.razorpayPaymentId,
  })
}
