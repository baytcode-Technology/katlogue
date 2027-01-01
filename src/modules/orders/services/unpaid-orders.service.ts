import { AppError } from '../../../shared/errors/app.error.js'
import { parseStoredPaymentConfig } from '../../payments/lib/payment-config.js'
import { markRazorpayOrderPaid } from '../../payments/services/mark-razorpay-order-paid.service.js'
import { findRazorpayPayment } from '../../payments/services/razorpay.service.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import * as orderRepository from '../repositories/order.repository.js'
import { findUnpaidOnlineOrders } from '../repositories/order-stock.repository.js'
import type { Order } from '../types/order.types.js'
import { cancelUnpaidOrder } from './order-stock.service.js'

const MINUTE = 60_000
/** How long an unfinished online payment keeps its items reserved. */
export const RESERVED_MS = 30 * MINUTE
/** After this the order is released even when Razorpay cannot be asked. */
const GIVE_UP_MS = 24 * 60 * MINUTE
/** Older orders are left alone: the shop has probably counted its stock since. */
const OLDEST_MS = 48 * 60 * MINUTE
const CHECK_EVERY_MS = MINUTE

const ago = (ms: number) => new Date(Date.now() - ms).toISOString()

/** Asks Razorpay first, so an order that was paid is never cancelled. */
async function settle(order: Order): Promise<'cancelled' | 'paid' | 'kept'> {
  const payment = await orderRepository.findPaymentByOrderId(order.id)
  if (!payment || payment.provider !== 'razorpay') return 'kept'

  if (payment.provider_order_id) {
    const giveUp = Date.now() - Date.parse(order.created_at) > GIVE_UP_MS
    try {
      const store = await storeRepository.findStoreById(order.store_id)
      const found = await findRazorpayPayment(
        parseStoredPaymentConfig(store?.payment_config),
        payment.provider_order_id
      )
      if (found?.status === 'captured') {
        await markRazorpayOrderPaid({ payment, providerPaymentId: found.id })
        return 'paid'
      }
      // The bank has the money reserved, and Razorpay is about to collect it.
      if (found?.status === 'authorized' && !giveUp) return 'kept'
    } catch (err) {
      if (!giveUp) {
        console.warn('[unpaid-orders] could not check payment order=%d', order.id, err instanceof Error ? err.message : 'unknown')
        return 'kept'
      }
    }
  }
  return (await cancelUnpaidOrder(order)) ? 'cancelled' : 'kept'
}

/**
 * Called before a customer's next website order. Frees what an unfinished payment of the same
 * customer still holds, or they would be told that the piece they reserved is sold out.
 */
export async function releaseEarlierAttempts(storeId: number, customerId: number): Promise<void> {
  let paid: Order | null = null
  try {
    const orders = await findUnpaidOnlineOrders({ from: ago(OLDEST_MS), customer: { storeId, customerId } })
    for (const order of orders) {
      if ((await settle(order)) === 'paid') paid = order
    }
  } catch (err) {
    console.error('[unpaid-orders] earlier attempt not released', err instanceof Error ? err.message : err)
  }
  if (paid) {
    throw new AppError(
      409,
      `Your payment for order ${paid.order_number} was received. You do not need to pay again.`,
      'ORDER_ALREADY_PAID'
    )
  }
}

let running: Promise<void> | null = null
let stopping = false

export async function checkUnpaidOrders(): Promise<void> {
  const orders = await findUnpaidOnlineOrders({ from: ago(OLDEST_MS), until: ago(RESERVED_MS) })
  for (const order of orders) {
    if (stopping) return
    try {
      const outcome = await settle(order)
      if (outcome !== 'kept') console.info('[unpaid-orders] order=%d %s', order.id, outcome)
    } catch (err) {
      console.error('[unpaid-orders] order=%d failed', order.id, err instanceof Error ? err.message : err)
    }
  }
}

export function startUnpaidOrderCheck(): void {
  setInterval(() => {
    if (running || stopping) return
    running = checkUnpaidOrders()
      .catch((err) => console.error('[unpaid-orders] check failed', err instanceof Error ? err.message : err))
      .finally(() => {
        running = null
      })
  }, CHECK_EVERY_MS).unref()
}

/** Lets the order being handled finish, so a restart never comes between cancelling and giving back. */
export async function stopUnpaidOrderCheck(): Promise<void> {
  stopping = true
  await running
}
