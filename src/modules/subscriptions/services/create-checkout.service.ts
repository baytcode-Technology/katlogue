import * as storeStaffRepository from '../../stores/repositories/store-staff.repository.js'
import * as checkoutRepository from '../repositories/subscription-checkout.repository.js'
import {
  getBusinessCheckoutAmount,
  getPlanCheckoutAmount,
  isIndiaStore,
  normalizeCheckoutPlan,
  type PaidCheckoutPlan,
} from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { createPlatformOrder } from './platform-razorpay.service.js'
import { createPaddleSubscriptionTransaction } from './platform-paddle.service.js'
import { randomBytes } from 'crypto'

function withCheckoutId(checkoutUrl: string, checkoutId: number): string {
  const url = new URL(checkoutUrl)
  url.searchParams.set('checkout_id', String(checkoutId))
  return url.toString()
}

export async function createSubscriptionCheckout(
  ownerId: string,
  storeId: number,
  planInput?: string
) {
  const store = await storeStaffRepository.resolveOwnedStore(ownerId, storeId)
  const silverGoldReady = await areSilverGoldPlansReady()
  const paidPlan: PaidCheckoutPlan = normalizeCheckoutPlan(planInput)
  const checkoutPlan = silverGoldReady ? paidPlan : 'business'
  const pricing = silverGoldReady
    ? getPlanCheckoutAmount(store, paidPlan)
    : getBusinessCheckoutAmount(store)

  if (!isIndiaStore(store)) {
    const transaction = await createPaddleSubscriptionTransaction({
      storeId: store.id,
      ownerId,
      plan: silverGoldReady ? paidPlan : 'business',
    })

    const checkout = await checkoutRepository.insertCheckout({
      store_id: store.id,
      owner_id: ownerId,
      provider: 'paddle',
      provider_order_id: transaction.id,
      amount: pricing.amount,
      currency: pricing.currency,
      plan: checkoutPlan,
    })

    return {
      provider: 'paddle' as const,
      checkout_id: checkout.id,
      checkout_url: withCheckoutId(transaction.checkout_url!, checkout.id),
      amount: pricing.minorUnits,
      currency: pricing.currency,
      plan: checkoutPlan,
      store_name: store.name,
      is_trial: false,
      regular_amount: pricing.amount,
    }
  }

  const receipt = `sub_${randomBytes(8).toString('hex')}`

  const razorpayOrder = await createPlatformOrder({
    amountMinorUnits: pricing.minorUnits,
    currency: pricing.currency,
    receipt,
    notes: {
      store_id: String(store.id),
      owner_id: ownerId,
      plan: checkoutPlan,
      trial: pricing.isTrial ? 'true' : 'false',
    },
  })

  const checkout = await checkoutRepository.insertCheckout({
    store_id: store.id,
    owner_id: ownerId,
    provider_order_id: razorpayOrder.order_id,
    amount: pricing.amount,
    currency: pricing.currency,
    plan: checkoutPlan,
  })

  return {
    provider: 'razorpay' as const,
    checkout_id: checkout.id,
    key_id: razorpayOrder.key_id,
    order_id: razorpayOrder.order_id,
    amount: razorpayOrder.amount,
    currency: razorpayOrder.currency,
    plan: checkoutPlan,
    store_name: store.name,
    is_trial: false,
    regular_amount: pricing.amount,
  }
}

export async function getSubscriptionCheckoutStatus(ownerId: string, checkoutId: number) {
  const checkout = await checkoutRepository.findCheckoutById(checkoutId)
  if (!checkout) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }

  if (checkout.owner_id !== ownerId) {
    throw new AppError(403, 'You do not have access to this checkout', 'FORBIDDEN')
  }

  const store = await storeStaffRepository.resolveOwnedStore(ownerId, checkout.store_id)

  return {
    checkout,
    store,
  }
}
