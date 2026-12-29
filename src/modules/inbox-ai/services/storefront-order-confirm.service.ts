import { hasAiAccess, hasPremiumAccess } from '../../../shared/lib/subscription.js'
import { isCustomerMessagingWindowOpen } from '../../../shared/lib/session-window.js'
import {
  isPlaceholderNumber,
  normalizeWhatsAppNumber,
  phoneLookupVariants,
  phoneTail,
} from '../../../shared/utils/phone.js'
import * as customerRepository from '../../customers/repositories/customer.repository.js'
import * as orderRepository from '../../orders/repositories/order.repository.js'
import type { Order, OrderItem } from '../../orders/types/order.types.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import type { Store } from '../../stores/types/store.types.js'
import { isWhatsAppReadyForStore } from '../../whatsapp/services/whatsapp.service.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import type { WhatsAppConversation } from '../../whatsapp/types/whatsapp-chat.types.js'
import { extractOrderNumber } from './parse-customer-intent.service.js'
import { buildLocalizedOrderConfirmReply } from './order-confirm-reply.service.js'
import { sendAutoReplyWhatsAppText } from './send-auto-reply-whatsapp.service.js'
import {
  markOrderWhatsAppConfirmSent,
  orderWhatsAppConfirmSentAt,
} from '../lib/order-confirm-persist.js'

export function isStorefrontOrderConfirmMessage(text: string): boolean {
  const orderNumber = extractOrderNumber(text)
  if (!orderNumber) return false
  return (
    /just placed order/i.test(text) ||
    (/please confirm/i.test(text) && /\bplaced\b/i.test(text))
  )
}

function readOrderPhone(order: Order): string | null {
  const address =
    order.shipping_address && typeof order.shipping_address === 'object'
      ? (order.shipping_address as Record<string, unknown>)
      : null
  const fromAddress =
    (typeof address?.whatsapp_number === 'string' && address.whatsapp_number.trim()) ||
    (typeof address?.phone_number === 'string' && address.phone_number.trim()) ||
    ''
  return fromAddress || null
}

async function resolveOrderPhone(store: Store, order: Order): Promise<string | null> {
  const fromOrder = readOrderPhone(order)
  if (fromOrder && !isPlaceholderNumber(fromOrder)) return fromOrder
  if (!order.customer_id) return null
  const customer = await customerRepository.findCustomerById(order.customer_id, store.id)
  const phone = customer?.whatsapp_number?.trim() ?? ''
  if (!phone || isPlaceholderNumber(phone)) return null
  return phone
}

async function findConversationForPhone(
  store: Store,
  phone: string
): Promise<WhatsAppConversation | null> {
  const candidates = [
    ...phoneLookupVariants(phone, store.country),
    normalizeWhatsAppNumber(phone),
  ].filter(Boolean)

  for (const customerWaNumber of [...new Set(candidates)]) {
    const conversation = await whatsappChatRepository.findConversationByCustomer({
      storeId: store.id,
      customerWaNumber,
    })
    if (conversation) return conversation
  }
  return null
}

async function markWhatsAppConfirmSent(order: Order): Promise<void> {
  await markOrderWhatsAppConfirmSent(order)
}

function canAutoReply(store: Store, conversation: WhatsAppConversation): boolean {
  if (!hasPremiumAccess(store)) return false
  const aiOn = hasAiAccess(store) && store.ai_auto_reply_enabled === true
  const presetOn = store.preset_replies_enabled === true
  if (!aiOn && !presetOn) return false
  if (conversation.reply_mode === 'manual') return false
  return true
}

export async function maybeAutoSendStorefrontWhatsAppConfirm(input: {
  store: Store
  order: Order
  items: OrderItem[]
  conversationId?: number | null
}): Promise<boolean> {
  if (orderWhatsAppConfirmSentAt(input.order)) return true
  const payment = await orderRepository.findPaymentByOrderId(input.order.id)
  if (payment?.provider === 'razorpay' && input.order.payment_status !== 'paid') return false
  if (!isWhatsAppReadyForStore(input.store)) return false

  const phone = await resolveOrderPhone(input.store, input.order)
  if (!phone) return false

  const conversation = input.conversationId
    ? await whatsappChatRepository.findConversationById({
        storeId: input.store.id,
        conversationId: input.conversationId,
      })
    : await findConversationForPhone(input.store, phone)

  if (!conversation) return false
  if (!canAutoReply(input.store, conversation)) return false

  const lastInboundAt = await whatsappChatRepository.getLastInboundMessageAt({
    storeId: input.store.id,
    customerWaNumber: conversation.customer_wa_number,
  })
  if (!isCustomerMessagingWindowOpen(lastInboundAt)) return false

  const message = await buildLocalizedOrderConfirmReply({
    store: input.store,
    order: input.order,
    items: input.items,
  })

  await sendAutoReplyWhatsAppText({
    storeId: input.store.id,
    conversationId: conversation.id,
    customerWaNumber: conversation.customer_wa_number,
    message,
  })
  await markWhatsAppConfirmSent(input.order)
  return true
}

export async function maybeAutoSendPaidStorefrontWhatsAppConfirm(orderId: number): Promise<void> {
  const order = await orderRepository.findOrderById(orderId)
  if (!order || order.source !== 'storefront') return
  const store = await storeRepository.findStoreById(order.store_id)
  if (!store) return
  const items = await orderRepository.findOrderItemsByOrderIds([order.id])
  await maybeAutoSendStorefrontWhatsAppConfirm({
    store,
    order,
    items,
    conversationId: order.conversation_id,
  })
}

function phonesMatch(left: string, right: string): boolean {
  const a = phoneTail(left)
  const b = phoneTail(right)
  return Boolean(a && b && a === b)
}

export async function replyToStorefrontOrderConfirm(input: {
  store: Store
  conversation: WhatsAppConversation
  text: string
}): Promise<{ message: string; orderId: number | null } | null> {
  if (!isStorefrontOrderConfirmMessage(input.text)) return null

  const orderNumber = extractOrderNumber(input.text)
  if (!orderNumber) return null

  const customers = await customerRepository.findCustomersByPhoneVariants(
    input.store.id,
    input.conversation.customer_wa_number
  )
  const order = await orderRepository.findOrderByNumberForCustomers(
    input.store.id,
    customers.map((customer) => customer.id),
    orderNumber
  )

  const unmatched = {
    message: "I couldn't find that order for this WhatsApp number. Please check the order number.",
    orderId: null,
  }

  if (!order) return unmatched

  const orderPhone = await resolveOrderPhone(input.store, order)
  if (orderPhone && !phonesMatch(orderPhone, input.conversation.customer_wa_number)) {
    return unmatched
  }

  const items =
    order.items ?? (await orderRepository.findOrderItemsByOrderIds([order.id]))
  const message = await buildLocalizedOrderConfirmReply({
    store: input.store,
    order,
    items,
    customerText: input.text,
  })
  return { message, orderId: orderWhatsAppConfirmSentAt(order) ? null : order.id }
}

export async function markStorefrontOrderConfirmSent(orderId: number): Promise<void> {
  const order = await orderRepository.findOrderById(orderId)
  if (!order) return
  await markWhatsAppConfirmSent(order)
}
