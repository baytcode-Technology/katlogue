import { AppError } from '../errors/app.error.js'
import type { Store } from '../../modules/stores/types/store.types.js'

export type SubscriptionPlan = Store['subscription_plan']
export type PaidCheckoutPlan = 'silver' | 'gold'

export const FREE_PRODUCT_LIMIT = 20
export const FREE_ORDER_LIMIT = 50

export const GOLD_TRIAL_DAYS = 5

export const SILVER_AMOUNT_INR = 699
export const SILVER_MINOR_INR = 69900
export const GOLD_AMOUNT_INR = 1499
export const GOLD_MINOR_INR = 149900

export const SILVER_AMOUNT_USD = 14
export const SILVER_MINOR_USD = 1400
export const GOLD_AMOUNT_USD = 30
export const GOLD_MINOR_USD = 3000

export const BUSINESS_TRIAL_DAYS = 14
export const BUSINESS_REGULAR_AMOUNT_INR = 999
export const BUSINESS_REGULAR_MINOR_INR = 99900
export const BUSINESS_REGULAR_AMOUNT_USD = 20
export const BUSINESS_REGULAR_MINOR_USD = 2000

export type PlanCheckoutAmount = {
  amount: number
  currency: 'INR' | 'USD'
  minorUnits: number
  isTrial: boolean
}

export type BusinessCheckoutAmount = PlanCheckoutAmount

export type PlanPricingQuote = {
  plan: PaidCheckoutPlan
  trial_eligible: boolean
  currency: 'INR' | 'USD'
  charge_amount: number
  charge_minor_units: number
  regular_amount: number
  regular_minor_units: number
  is_trial: boolean
  price_label: string
  compare_at_label: string
}

export type BusinessPricingQuote = PlanPricingQuote

const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})/

export function formatSubscriptionDateOnly(date: Date): string {
  const year = date.getUTCFullYear()
  const month = String(date.getUTCMonth() + 1).padStart(2, '0')
  const day = String(date.getUTCDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

export function normalizeSubscriptionDate(expiresAt: string): string {
  const match = DATE_ONLY_RE.exec(expiresAt.trim())
  if (match) {
    return `${match[1]}-${match[2]}-${match[3]}`
  }

  return formatSubscriptionDateOnly(new Date(expiresAt))
}

export function getSubscriptionExpiryEndMs(expiresAt: string): number {
  const [year, month, day] = normalizeSubscriptionDate(expiresAt).split('-').map(Number)
  return Date.UTC(year, month - 1, day, 23, 59, 59, 999)
}

function addMonthsToSubscriptionDate(dateStr: string, months: number): string {
  const [year, month, day] = dateStr.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, day))
  next.setUTCMonth(next.getUTCMonth() + months)
  return formatSubscriptionDateOnly(next)
}

function addDaysToSubscriptionDate(dateStr: string, days: number): string {
  const [year, month, day] = dateStr.split('-').map(Number)
  const next = new Date(Date.UTC(year, month - 1, day))
  next.setUTCDate(next.getUTCDate() + days)
  return formatSubscriptionDateOnly(next)
}

export function isIndiaStore(store: Pick<Store, 'country'>): boolean {
  return store.country === 'India'
}

export function isPaidPlan(plan: SubscriptionPlan): boolean {
  return (
    plan === 'silver' ||
    plan === 'gold' ||
    plan === 'business' ||
    plan === 'enterprise'
  )
}

export function isAiPlan(plan: SubscriptionPlan): boolean {
  return plan === 'gold' || plan === 'business' || plan === 'enterprise'
}

export function isMarketingPlan(plan: SubscriptionPlan): boolean {
  return plan === 'gold' || plan === 'enterprise'
}

export function isPremiumPlan(plan: SubscriptionPlan): boolean {
  return isPaidPlan(plan)
}

export function isSubscriptionExpired(expiresAt: string | null | undefined): boolean {
  if (!expiresAt) return false
  return Date.now() > getSubscriptionExpiryEndMs(expiresAt)
}

function hasActivePlan(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>,
  allowed: (plan: SubscriptionPlan) => boolean
): boolean {
  if (!allowed(store.subscription_plan)) return false
  if (store.subscription_plan === 'enterprise') return true
  return !isSubscriptionExpired(store.subscription_expires_at)
}

export function hasPremiumAccess(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): boolean {
  return hasActivePlan(store, isPaidPlan)
}

export function hasAiAccess(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): boolean {
  return hasActivePlan(store, isAiPlan)
}

export function hasMarketingAccess(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): boolean {
  return hasActivePlan(store, isMarketingPlan)
}

export function getStaffLimit(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): number {
  if (!hasPremiumAccess(store)) return 0
  if (store.subscription_plan === 'silver') return 6
  if (store.subscription_plan === 'gold' || store.subscription_plan === 'enterprise') return 12
  return 4
}

export function normalizeCheckoutPlan(plan: string | null | undefined): PaidCheckoutPlan {
  return plan === 'silver' ? 'silver' : 'gold'
}

export function planFromCheckout(
  plan: string | null | undefined,
  silverGoldReady = false
): SubscriptionPlan {
  if (!silverGoldReady) {
    if (plan === 'enterprise') return 'enterprise'
    return 'business'
  }
  if (plan === 'silver') return 'silver'
  if (plan === 'gold' || plan === 'business') return 'gold'
  if (plan === 'enterprise') return 'enterprise'
  return 'gold'
}

export function getPlanCheckoutAmount(
  store: Pick<Store, 'country'>,
  plan: PaidCheckoutPlan
): PlanCheckoutAmount {
  const india = isIndiaStore(store)
  if (plan === 'silver') {
    return india
      ? { amount: SILVER_AMOUNT_INR, currency: 'INR', minorUnits: SILVER_MINOR_INR, isTrial: false }
      : { amount: SILVER_AMOUNT_USD, currency: 'USD', minorUnits: SILVER_MINOR_USD, isTrial: false }
  }

  return india
    ? { amount: GOLD_AMOUNT_INR, currency: 'INR', minorUnits: GOLD_MINOR_INR, isTrial: false }
    : { amount: GOLD_AMOUNT_USD, currency: 'USD', minorUnits: GOLD_MINOR_USD, isTrial: false }
}

export function getBusinessCheckoutAmount(
  store: Pick<Store, 'country'>
): BusinessCheckoutAmount {
  const india = isIndiaStore(store)
  return india
    ? {
        amount: BUSINESS_REGULAR_AMOUNT_INR,
        currency: 'INR',
        minorUnits: BUSINESS_REGULAR_MINOR_INR,
        isTrial: false,
      }
    : {
        amount: BUSINESS_REGULAR_AMOUNT_USD,
        currency: 'USD',
        minorUnits: BUSINESS_REGULAR_MINOR_USD,
        isTrial: false,
      }
}

export function getPlanPricingQuote(
  store: Pick<Store, 'country'>,
  plan: PaidCheckoutPlan,
  trialEligible: boolean
): PlanPricingQuote {
  const regular = getPlanCheckoutAmount(store, plan)
  const monthlyLabel = isIndiaStore(store)
    ? `₹${regular.amount} / month`
    : `$${regular.amount} / month`
  const goldTrial = plan === 'gold' && trialEligible

  return {
    plan,
    trial_eligible: goldTrial,
    currency: regular.currency,
    charge_amount: regular.amount,
    charge_minor_units: regular.minorUnits,
    regular_amount: regular.amount,
    regular_minor_units: regular.minorUnits,
    is_trial: goldTrial,
    price_label: goldTrial ? '5 days free' : monthlyLabel,
    compare_at_label: monthlyLabel,
  }
}

export function getBusinessPricingQuote(
  store: Pick<Store, 'country'>,
  trialEligible: boolean
): BusinessPricingQuote {
  const regular = getBusinessCheckoutAmount(store)
  const monthlyLabel = isIndiaStore(store)
    ? `₹${regular.amount} / month`
    : `$${regular.amount} / month`

  return {
    plan: 'gold',
    trial_eligible: trialEligible,
    currency: regular.currency,
    charge_amount: regular.amount,
    charge_minor_units: regular.minorUnits,
    regular_amount: regular.amount,
    regular_minor_units: regular.minorUnits,
    is_trial: trialEligible,
    price_label: trialEligible ? `${BUSINESS_TRIAL_DAYS} days free` : monthlyLabel,
    compare_at_label: monthlyLabel,
  }
}

export function computeTrialExpiry(
  from: Date = new Date(),
  days: number = GOLD_TRIAL_DAYS
): string {
  const today = formatSubscriptionDateOnly(from)
  return addDaysToSubscriptionDate(today, days)
}

export function computeBusinessExpiry(currentExpiresAt: string | null): string {
  const today = formatSubscriptionDateOnly(new Date())
  const baseDate =
    currentExpiresAt && !isSubscriptionExpired(currentExpiresAt)
      ? normalizeSubscriptionDate(currentExpiresAt)
      : today

  return addMonthsToSubscriptionDate(baseDate, 1)
}

export function assertPremiumAccess(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): void {
  if (!hasPremiumAccess(store)) {
    throw new AppError(
      403,
      'A Silver, Gold, or Enterprise subscription is required for this feature',
      'SUBSCRIPTION_REQUIRED'
    )
  }
}

export function assertAiAccess(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): void {
  if (!hasAiAccess(store)) {
    throw new AppError(
      403,
      'AI auto-reply requires a Gold or Enterprise subscription',
      'SUBSCRIPTION_REQUIRED'
    )
  }
}

export function assertMarketingAccess(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at'>
): void {
  if (!hasMarketingAccess(store)) {
    throw new AppError(
      403,
      'WhatsApp marketing requires a Gold or Enterprise subscription',
      'SUBSCRIPTION_REQUIRED'
    )
  }
}

export function assertWithinProductLimit(count: number): void {
  if (count >= FREE_PRODUCT_LIMIT) {
    throw new AppError(403, 'You have exceeded your store limit', 'SUBSCRIPTION_LIMIT_REACHED')
  }
}

export function assertWithinMonthlyOrderLimit(monthlyCount: number): void {
  if (monthlyCount >= FREE_ORDER_LIMIT) {
    throw new AppError(403, 'You have exceeded your store limit', 'SUBSCRIPTION_LIMIT_REACHED')
  }
}

export function hasExceededFreeStorefrontLimits(
  productCount: number,
  monthlyOrderCount: number
): boolean {
  return productCount >= FREE_PRODUCT_LIMIT && monthlyOrderCount >= FREE_ORDER_LIMIT
}

export function assertStorefrontAvailable(
  store: Pick<Store, 'subscription_plan' | 'subscription_expires_at' | 'product_count'>,
  counts: { monthlyOrderCount: number }
): void {
  if (hasPremiumAccess(store)) return

  const productCount = store.product_count ?? 0
  if (hasExceededFreeStorefrontLimits(productCount, counts.monthlyOrderCount)) {
    throw new AppError(
      403,
      'This store has reached the free plan limit. Upgrade to Silver or Gold to continue.',
      'STOREFRONT_LIMIT_REACHED'
    )
  }
}
