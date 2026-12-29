import * as storeStaffRepository from '../../stores/repositories/store-staff.repository.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import { formatSubscriptionDateOnly } from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import { AppError } from '../../../shared/errors/app.error.js'

const ENTITLEMENTS: Array<{ id: string; plan: 'silver' | 'gold' | 'business' }> = [
  { id: 'gold', plan: 'gold' },
  { id: 'business', plan: 'business' },
  { id: 'silver', plan: 'silver' },
]

type RevenueCatSubscriberResponse = {
  subscriber?: {
    entitlements?: Record<
      string,
      {
        expires_date?: string | null
        product_identifier?: string | null
        purchase_date?: string | null
      }
    >
    subscriptions?: Record<
      string,
      {
        expires_date?: string | null
        purchase_date?: string | null
      }
    >
  }
}

function activeApplePlan(body: RevenueCatSubscriberResponse): {
  plan: 'silver' | 'gold' | 'business'
  expiresRaw: string
} | null {
  for (const entitlement of ENTITLEMENTS) {
    const row = body.subscriber?.entitlements?.[entitlement.id]
    const expiresRaw = row?.expires_date
    if (!expiresRaw) continue
    const expiresMs = Date.parse(expiresRaw)
    if (Number.isFinite(expiresMs) && expiresMs > Date.now()) {
      return { plan: entitlement.plan, expiresRaw }
    }
  }
  return null
}

export async function syncAppleSubscriptionFromRevenueCat(input: {
  ownerId: string
  storeId: number
}) {
  const secret = process.env.REVENUECAT_SECRET_API_KEY?.trim()
  if (!secret) {
    throw new AppError(500, 'RevenueCat API is not configured', 'REVENUECAT_NOT_CONFIGURED')
  }

  const store = await storeStaffRepository.resolveOwnedStore(input.ownerId, input.storeId)

  const res = await fetch(
    `https://api.revenuecat.com/v1/subscribers/${encodeURIComponent(input.ownerId)}`,
    {
      headers: {
        Authorization: `Bearer ${secret}`,
        'Content-Type': 'application/json',
      },
    }
  )

  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new AppError(
      502,
      text || 'Failed to fetch RevenueCat subscriber',
      'REVENUECAT_LOOKUP_FAILED'
    )
  }

  const body = (await res.json()) as RevenueCatSubscriberResponse
  const active = activeApplePlan(body)
  if (!active) {
    return {
      store,
      active: false,
      subscription_plan: store.subscription_plan,
      subscription_expires_at: store.subscription_expires_at,
    }
  }

  const expiresAt = formatSubscriptionDateOnly(new Date(active.expiresRaw))
  const silverGoldReady = await areSilverGoldPlansReady()
  const plan =
    !silverGoldReady && (active.plan === 'gold' || active.plan === 'silver')
      ? 'business'
      : silverGoldReady && active.plan === 'business'
        ? 'gold'
        : active.plan
  const updated = await storeRepository.activateStoreSubscription(
    store.id,
    expiresAt,
    plan
  )
  return {
    store: updated,
    active: true,
    subscription_plan: updated.subscription_plan,
    subscription_expires_at: updated.subscription_expires_at,
  }
}
