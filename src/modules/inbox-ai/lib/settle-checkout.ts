import { chatCodAllowed, toPublicPaymentMethods } from '../../payments/lib/payment-config.js'
import type { StoredPaymentConfig } from '../../payments/types/payment-config.types.js'
import {
  checkoutItems,
  emptyAddressDraft,
  missingAddressFields,
  newConfirmId,
  type PendingCheckout,
} from '../pending-checkout.js'

export function sameItems(a: PendingCheckout, b: PendingCheckout): boolean {
  const list = (checkout: PendingCheckout) =>
    checkoutItems(checkout)
      .map((item) => `${item.product_id}:${item.variant_id ?? ''}*${item.quantity}`)
      .sort()
      .join()
  return list(a) === list(b)
}

/** How an order in the chat can be paid, for this amount. */
export function chatPayments(config: StoredPaymentConfig, total = 0): { upi: boolean; cod: boolean } {
  const { upi } = toPublicPaymentMethods(config)
  return { upi: Boolean(upi.enabled && upi.vpa?.trim()), cod: chatCodAllowed(config, total) }
}

export type SettledCheckout = {
  ready: PendingCheckout
  missing: string[]
  /** Unset while the customer still has to choose. */
  method: 'upi' | 'cod' | undefined
  /** They chose cash on delivery, but this order is above the shop's limit. */
  codRefused: boolean
  /** The cash on delivery summary they already have shows exactly this order. */
  sameSummary: boolean
}

/** The step an order is at, from what is known. Null when it cannot be paid in the chat at all. */
export function settleCheckout(input: {
  config: StoredPaymentConfig
  next: PendingCheckout
  before: PendingCheckout | null
  total: number
  phone: string
}): SettledCheckout | null {
  const { next, before, total } = input
  const can = chatPayments(input.config, total)
  if (!can.cod && !can.upi) return null
  const codRefused = next.pay === 'cod' && !can.cod
  const pay = codRefused ? undefined : next.pay
  const method = can.cod && can.upi ? pay : codRefused ? undefined : can.cod ? 'cod' : 'upi'
  const missing = missingAddressFields(next.address ?? emptyAddressDraft(input.phone))
  const status =
    missing.length > 0 ? 'need_address' : !method ? 'need_payment' : method === 'cod' ? 'awaiting_confirm' : 'awaiting_proof'
  const { confirm_id: _id, confirm_total: _total, pay: _pay, ...rest } = next
  const sameSummary =
    status === 'awaiting_confirm' &&
    before?.status === status &&
    before.confirm_total === total &&
    sameItems(before, next) &&
    JSON.stringify(before.address) === JSON.stringify(next.address)
  return {
    ready: {
      ...rest,
      status,
      ...(pay ? { pay } : {}),
      ...(status === 'awaiting_confirm'
        ? { confirm_id: (sameSummary && before?.confirm_id) || newConfirmId(), confirm_total: total }
        : {}),
    },
    missing,
    method,
    codRefused,
    sameSummary,
  }
}
