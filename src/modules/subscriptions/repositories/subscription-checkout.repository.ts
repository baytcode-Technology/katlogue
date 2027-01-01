import { supabaseAdmin } from '../../../config/supabase.js'
import { AppError } from '../../../shared/errors/app.error.js'
import type {
  InsertSubscriptionCheckoutRow,
  SubscriptionCheckout,
  SubscriptionCheckoutStatus,
} from '../types/subscription-checkout.types.js'

export async function insertCheckout(row: InsertSubscriptionCheckoutRow): Promise<SubscriptionCheckout> {
  const { data, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .insert({
      store_id: row.store_id,
      owner_id: row.owner_id,
      provider: row.provider ?? 'razorpay',
      provider_order_id: row.provider_order_id,
      amount: row.amount,
      currency: row.currency,
      plan: row.plan ?? 'business',
      status: 'pending',
    })
    .select('*')
    .single()

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_CREATE_FAILED')
  }

  return data as SubscriptionCheckout
}

export async function findCheckoutById(checkoutId: number): Promise<SubscriptionCheckout | null> {
  const { data, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .select('*')
    .eq('id', checkoutId)
    .maybeSingle()

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_LOOKUP_FAILED')
  }

  return (data as SubscriptionCheckout) ?? null
}

export async function findCheckoutByProviderOrderId(
  providerOrderId: string
): Promise<SubscriptionCheckout | null> {
  const { data, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .select('*')
    .eq('provider_order_id', providerOrderId)
    .maybeSingle()

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_LOOKUP_FAILED')
  }

  return (data as SubscriptionCheckout) ?? null
}

export async function updateCheckout(
  checkoutId: number,
  patch: {
    status?: SubscriptionCheckoutStatus
    provider_payment_id?: string | null
    paid_at?: string | null
    period_expires_at?: string | null
  }
): Promise<SubscriptionCheckout> {
  const { data, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .update(patch)
    .eq('id', checkoutId)
    .select('*')
    .single()

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_UPDATE_FAILED')
  }

  return data as SubscriptionCheckout
}

export async function hasPaidCheckoutForStore(storeId: number): Promise<boolean> {
  const { count, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .select('id', { count: 'exact', head: true })
    .eq('store_id', storeId)
    .eq('status', 'paid')

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_LOOKUP_FAILED')
  }

  return (count ?? 0) > 0
}

/** Fixes the end date of a confirmed payment once. A retry or a second server gets the same date. */
export async function claimCheckoutPeriod(checkoutId: number, expiresAt: string): Promise<string> {
  const { data, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .update({ period_expires_at: expiresAt })
    .eq('id', checkoutId)
    .is('period_expires_at', null)
    .select('period_expires_at')

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_UPDATE_FAILED')
  }
  if (data && data.length > 0) return expiresAt

  const claimed = (await findCheckoutById(checkoutId))?.period_expires_at
  if (!claimed) {
    throw new AppError(404, 'Subscription checkout not found', 'CHECKOUT_NOT_FOUND')
  }
  return claimed
}

/** End date of a confirmed payment for this store whose plan is not switched on yet. */
export async function findUnfinishedPeriod(storeId: number): Promise<string | null> {
  const { data, error } = await supabaseAdmin
    .from('subscription_checkouts')
    .select('period_expires_at')
    .eq('store_id', storeId)
    .eq('status', 'pending')
    .not('period_expires_at', 'is', null)
    .order('period_expires_at', { ascending: false })
    .limit(1)

  if (error) {
    throw new AppError(400, error.message, 'SUBSCRIPTION_CHECKOUT_LOOKUP_FAILED')
  }
  return (data?.[0]?.period_expires_at as string | undefined) ?? null
}
