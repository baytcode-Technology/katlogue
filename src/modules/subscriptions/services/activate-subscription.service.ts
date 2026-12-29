import * as storeRepository from '../../stores/repositories/store.repository.js'
import * as checkoutRepository from '../repositories/subscription-checkout.repository.js'
import { computeBusinessExpiry, planFromCheckout } from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { verifyPlatformPaymentSignature } from './platform-razorpay.service.js'
import {
  getPaddleTransaction,
  isPaddleTransactionPaid,
} from './platform-paddle.service.js'

export async function activateSubscriptionFromCheckout(input: {
  checkoutId: number
  providerPaymentId: string
  paidAt?: string
}): Promise<{ store: Awaited<ReturnType<typeof storeRepository.activateBusinessSubscription>> }> {
  const checkout = await checkoutRepository.findCheckoutById(input.checkoutId)
  if (!checkout) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }

  if (checkout.status === 'paid' && checkout.provider_payment_id === input.providerPaymentId) {
    const store = await storeRepository.findStoreById(checkout.store_id)
    if (!store) {
      throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
    }
    return { store }
  }

  if (checkout.status === 'paid') {
    const store = await storeRepository.findStoreById(checkout.store_id)
    if (!store) {
      throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
    }
    return { store }
  }

  const store = await storeRepository.findStoreById(checkout.store_id)
  if (!store) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }

  const expiresAt = computeBusinessExpiry(store.subscription_expires_at)
  const paidAt = input.paidAt ?? new Date().toISOString()

  await checkoutRepository.updateCheckout(checkout.id, {
    status: 'paid',
    provider_payment_id: input.providerPaymentId,
    paid_at: paidAt,
    period_expires_at: expiresAt,
  })

  const silverGoldReady = await areSilverGoldPlansReady()
  const updatedStore = await storeRepository.activateStoreSubscription(
    checkout.store_id,
    expiresAt,
    planFromCheckout(checkout.plan, silverGoldReady)
  )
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
    await activateSubscriptionFromCheckout({
      checkoutId: checkout.id,
      providerPaymentId: transaction.id,
    })
    await rememberPaddleSubscription(checkout.store_id, transaction.subscription_id)
    return
  }

  if (!transaction.subscription_id) return

  const store = await storeRepository.findStoreByPaddleSubscriptionId(transaction.subscription_id)
  if (!store) return

  const expiresAt = computeBusinessExpiry(store.subscription_expires_at)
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
  let renewal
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
    const raced = await checkoutRepository.findCheckoutByProviderOrderId(transaction.id)
    if (raced?.status === 'paid') return
    throw new AppError(400, 'Could not record Paddle renewal', 'SUBSCRIPTION_CHECKOUT_CREATE_FAILED')
  }

  await checkoutRepository.updateCheckout(renewal.id, {
    status: 'paid',
    provider_payment_id: transaction.id,
    paid_at: new Date().toISOString(),
    period_expires_at: expiresAt,
  })
  await storeRepository.activateStoreSubscription(store.id, expiresAt, renewalPlan)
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
