import { supabaseAdmin } from '../../../config/supabase.js'
import { AppError } from '../../../shared/errors/app.error.js'
import type { Order } from '../types/order.types.js'

let warned = false

/** True while migration 077 is missing: everything here then does nothing. */
function notReady(error: { message: string }): boolean {
  if (!error.message.includes('stock_released_at')) return false
  if (!warned) console.warn('[unpaid-orders] off until migration 077_unpaid_order_stock is run')
  warned = true
  return true
}

/** Website orders still waiting for an online payment, oldest first. */
export async function findUnpaidOnlineOrders(input: {
  from: string
  until?: string
  customer?: { storeId: number; customerId: number }
}): Promise<Order[]> {
  let query = supabaseAdmin
    .from('orders')
    .select('*')
    .eq('source', 'storefront')
    .eq('order_status', 'pending')
    .eq('payment_status', 'pending')
    .is('stock_released_at', null)
    .gte('created_at', input.from)
  if (input.until) query = query.lte('created_at', input.until)
  if (input.customer) {
    query = query.eq('store_id', input.customer.storeId).eq('customer_id', input.customer.customerId)
  }
  const { data, error } = await query.order('created_at', { ascending: true }).limit(200)
  if (error) {
    if (notReady(error)) return []
    throw new AppError(400, error.message, 'ORDER_LOOKUP_FAILED')
  }
  // Nobody cancels a table that is already being served.
  return ((data ?? []) as Order[]).filter((order) => order.fulfillment_type !== 'dine_in')
}

/** Cancels the order if it is still unpaid. Only one caller ever gets true. */
export async function cancelIfUnpaid(orderId: number): Promise<boolean> {
  const now = new Date().toISOString()
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ order_status: 'cancelled', stock_released_at: now, updated_at: now })
    .eq('id', orderId)
    .eq('order_status', 'pending')
    .eq('payment_status', 'pending')
    .is('stock_released_at', null)
    .select('id')
  if (error) throw new AppError(400, error.message, 'ORDER_UPDATE_FAILED')
  return (data ?? []).length > 0
}

/**
 * Cancels an order by hand and marks its stock as given back. False when there is no stock to give
 * back: it was released before, or the items already reached the customer.
 */
export async function cancelAndRelease(orderId: number): Promise<boolean> {
  const now = new Date().toISOString()
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ order_status: 'cancelled', stock_released_at: now, updated_at: now })
    .eq('id', orderId)
    .in('order_status', ['pending', 'confirmed'])
    .neq('fulfillment_status', 'fulfilled')
    .is('stock_released_at', null)
    .select('id')
  if (error) {
    if (notReady(error)) return false
    throw new AppError(400, error.message, 'ORDER_UPDATE_FAILED')
  }
  return (data ?? []).length > 0
}

/** Undoes cancelAndRelease when the stock could not be given back. */
export async function undoRelease(orderId: number, status: Order['order_status']): Promise<void> {
  const { error } = await supabaseAdmin
    .from('orders')
    .update({ order_status: status, stock_released_at: null, updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('order_status', 'cancelled')
    .select('id')
  if (error) throw new AppError(400, error.message, 'ORDER_UPDATE_FAILED')
}

/** Puts a cancellation back when its stock could not be returned, so it is tried again. */
export async function undoCancel(orderId: number): Promise<void> {
  const { error } = await supabaseAdmin
    .from('orders')
    .update({ order_status: 'pending', stock_released_at: null, updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .eq('order_status', 'cancelled')
    .eq('payment_status', 'pending')
    .select('id')
  if (error) throw new AppError(400, error.message, 'ORDER_UPDATE_FAILED')
}

/** Marks the order as holding stock again. Only one caller ever gets true. */
export async function claimStockAgain(orderId: number): Promise<boolean> {
  const { data, error } = await supabaseAdmin
    .from('orders')
    .update({ stock_released_at: null, updated_at: new Date().toISOString() })
    .eq('id', orderId)
    .not('stock_released_at', 'is', null)
    .select('id')
  if (error) throw new AppError(400, error.message, 'ORDER_UPDATE_FAILED')
  return (data ?? []).length > 0
}
