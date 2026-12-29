import * as storeStaffRepository from '../../stores/repositories/store-staff.repository.js'
import * as checkoutRepository from '../repositories/subscription-checkout.repository.js'
import {
  BUSINESS_TRIAL_DAYS,
  GOLD_TRIAL_DAYS,
  getBusinessPricingQuote,
  getPlanPricingQuote,
  isIndiaStore,
} from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'

export async function getSubscriptionPricing(ownerId: string, storeId: number) {
  const store = await storeStaffRepository.resolveOwnedStore(ownerId, storeId)

  const hasPaidBefore = await checkoutRepository.hasPaidCheckoutForStore(store.id)
  const trialEligible = !hasPaidBefore && !store.subscription_trial_used_at
  const silverGoldReady = await areSilverGoldPlansReady()

  if (!silverGoldReady) {
    return {
      ...getBusinessPricingQuote(store, trialEligible),
      trial_days: BUSINESS_TRIAL_DAYS,
      checkout_provider: isIndiaStore(store) ? ('razorpay' as const) : ('paddle' as const),
    }
  }

  const gold = getPlanPricingQuote(store, 'gold', trialEligible)
  const silver = getPlanPricingQuote(store, 'silver', false)

  return {
    ...gold,
    trial_days: GOLD_TRIAL_DAYS,
    checkout_provider: isIndiaStore(store) ? ('razorpay' as const) : ('paddle' as const),
    plans: {
      silver,
      gold,
    },
  }
}
