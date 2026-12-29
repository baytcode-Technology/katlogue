import * as storeRepository from '../../stores/repositories/store.repository.js'
import * as storeStaffRepository from '../../stores/repositories/store-staff.repository.js'
import * as checkoutRepository from '../repositories/subscription-checkout.repository.js'
import {
  BUSINESS_TRIAL_DAYS,
  GOLD_TRIAL_DAYS,
  computeTrialExpiry,
} from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import { AppError } from '../../../shared/errors/app.error.js'

export async function startSubscriptionTrial(ownerId: string, storeId: number) {
  const store = await storeStaffRepository.resolveOwnedStore(ownerId, storeId)

  if (store.subscription_plan === 'enterprise') {
    throw new AppError(400, 'Enterprise plans are managed separately', 'TRIAL_NOT_AVAILABLE')
  }

  if (store.subscription_trial_used_at) {
    return { store, started: false }
  }

  const hasPaid = await checkoutRepository.hasPaidCheckoutForStore(store.id)
  if (hasPaid) {
    throw new AppError(409, 'This store is not eligible for a free trial', 'TRIAL_NOT_ELIGIBLE')
  }

  const silverGoldReady = await areSilverGoldPlansReady()
  const updated = await storeRepository.startBusinessTrial(
    store.id,
    computeTrialExpiry(new Date(), silverGoldReady ? GOLD_TRIAL_DAYS : BUSINESS_TRIAL_DAYS),
    silverGoldReady ? 'gold' : 'business'
  )
  if (updated) {
    return { store: updated, started: true }
  }

  const current = await storeRepository.findStoreById(store.id)
  if (!current) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }

  return { store: current, started: false }
}
