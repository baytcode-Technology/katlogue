import { findProductsByIds } from '../../products/repositories/product.repository.js'
import * as variantRepository from '../../products/repositories/product-variant.repository.js'
import { takeStock, type StockLine } from '../../products/services/stock.service.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as orderRepository from '../repositories/order.repository.js'
import { cancelAndRelease, cancelIfUnpaid, claimStockAgain, undoCancel, undoRelease } from '../repositories/order-stock.repository.js'
import type { Order, OrderItem } from '../types/order.types.js'

async function linesOf(storeId: number, items: OrderItem[], sign: 1 | -1): Promise<StockLine[]> {
  const products = await findProductsByIds(storeId, [...new Set(items.map((item) => item.product_id))])
  const byId = new Map(products.map((product) => [product.id, product]))
  const lines: StockLine[] = []
  for (const item of items) {
    const product = byId.get(item.product_id)
    if (!product) continue
    const variant = item.variant_id ? await variantRepository.findVariantById(item.variant_id) : null
    if (item.variant_id && !variant) continue
    lines.push({ product, variant, quantity: sign * item.quantity })
  }
  return lines
}

/** The items an order already holds, as negative quantities: only the difference moves stock. */
export function heldStock(storeId: number, items: OrderItem[]): Promise<StockLine[]> {
  return linesOf(storeId, items, -1)
}

/** Cancels an order nobody paid and gives its stock back. False when it is no longer unpaid. */
export async function cancelUnpaidOrder(order: Order): Promise<boolean> {
  // Read first, so the time between cancelling and giving back is as short as possible.
  const items = await orderRepository.findOrderItemsByOrderIds([order.id])
  const held = await heldStock(order.store_id, items)
  if (!(await cancelIfUnpaid(order.id))) return false
  try {
    await takeStock(held, { allowNegative: true })
  } catch (err) {
    await undoCancel(order.id)
    throw err
  }
  return true
}

/** Staff cancel an order: its items go back on sale, unless they already reached the customer. */
export async function cancelByStaff(order: Order): Promise<void> {
  const items = await orderRepository.findOrderItemsByOrderIds([order.id])
  const held = await heldStock(order.store_id, items)
  if (!(await cancelAndRelease(order.id))) return
  try {
    await takeStock(held, { allowNegative: true })
  } catch (err) {
    await undoRelease(order.id, order.order_status)
    throw err
  }
}

/**
 * Takes the stock again for an order that gave it back but goes ahead after all.
 * `short` means the last pieces were sold in the meantime; the count then goes below zero.
 * Never throws: a paid order must not fail because of a stock number.
 */
export async function holdStockAgain(order: Order): Promise<'not_needed' | 'held' | 'short'> {
  if (!order.stock_released_at) return 'not_needed'
  try {
    const items = await orderRepository.findOrderItemsByOrderIds([order.id])
    const lines = await linesOf(order.store_id, items, 1)
    if (!(await claimStockAgain(order.id))) return 'not_needed'
    try {
      await takeStock(lines, { allowNegative: false })
      return 'held'
    } catch (err) {
      if (!(err instanceof AppError && err.code === 'INSUFFICIENT_STOCK')) throw err
      await takeStock(lines, { allowNegative: true })
      return 'short'
    }
  } catch (err) {
    console.error('[unpaid-orders] stock not taken again order=%d', order.id, err instanceof Error ? err.message : err)
    return 'short'
  }
}
