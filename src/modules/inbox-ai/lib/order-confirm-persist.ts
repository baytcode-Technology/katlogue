import * as orderRepository from '../../orders/repositories/order.repository.js'
import type { Order } from '../../orders/types/order.types.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import type { Store } from '../../stores/types/store.types.js'

function missingColumn(message: string | undefined, column: string): boolean {
  return Boolean(message && message.includes(column) && /does not exist|schema cache/i.test(message))
}

export function readStoreOrderConfirmReply(store: Store): string | null {
  if (typeof store.ai_order_confirm_reply === 'string' && store.ai_order_confirm_reply.trim()) {
    return store.ai_order_confirm_reply
  }
  const policies =
    store.shop_policies && typeof store.shop_policies === 'object'
      ? (store.shop_policies as Record<string, unknown>)
      : null
  const fallback = policies?.ai_order_confirm_reply
  return typeof fallback === 'string' && fallback.trim() ? fallback : null
}

export function orderWhatsAppConfirmSentAt(order: Order): string | null {
  if (typeof order.whatsapp_confirm_sent_at === 'string' && order.whatsapp_confirm_sent_at) {
    return order.whatsapp_confirm_sent_at
  }
  const address =
    order.shipping_address && typeof order.shipping_address === 'object'
      ? (order.shipping_address as Record<string, unknown>)
      : null
  const fallback = address?.whatsapp_confirm_sent_at
  return typeof fallback === 'string' && fallback ? fallback : null
}

export async function saveStoreOrderConfirmReply(
  store: Store,
  reply: string | null
): Promise<Store> {
  try {
    return await storeRepository.updateStore(store.id, { ai_order_confirm_reply: reply })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (!missingColumn(message, 'ai_order_confirm_reply')) throw err
    const current =
      store.shop_policies && typeof store.shop_policies === 'object'
        ? { ...(store.shop_policies as Record<string, unknown>) }
        : {}
    current.ai_order_confirm_reply = reply
    return storeRepository.updateStore(store.id, {
      shop_policies: current as Store['shop_policies'],
    })
  }
}

export async function markOrderWhatsAppConfirmSent(order: Order): Promise<void> {
  const sentAt = new Date().toISOString()
  try {
    await orderRepository.updateOrder(order.id, { whatsapp_confirm_sent_at: sentAt })
  } catch (err) {
    const message = err instanceof Error ? err.message : ''
    if (!missingColumn(message, 'whatsapp_confirm_sent_at')) throw err
    const address =
      order.shipping_address && typeof order.shipping_address === 'object'
        ? { ...(order.shipping_address as Record<string, unknown>) }
        : {}
    address.whatsapp_confirm_sent_at = sentAt
    await orderRepository.updateOrder(order.id, { shipping_address: address })
  }
}
