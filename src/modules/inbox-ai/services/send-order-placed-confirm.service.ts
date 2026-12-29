import { hasAiAccess, hasPremiumAccess } from '../../../shared/lib/subscription.js'
import type { Order, OrderItem } from '../../orders/types/order.types.js'
import type { Store } from '../../stores/types/store.types.js'
import * as instagramChatRepository from '../../instagram/repositories/instagram-chat.repository.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import { clearWhatsAppPendingCheckout } from '../repositories/conversation-ai.repository.js'
import { buildLocalizedOrderConfirmReply } from './order-confirm-reply.service.js'
import { sendAutoReplyInstagramText } from './send-auto-reply-instagram.service.js'
import { maybeAutoSendStorefrontWhatsAppConfirm } from './storefront-order-confirm.service.js'

export async function sendOrderPlacedChatConfirm(input: {
  store: Store
  order: Order
  items: OrderItem[]
  conversationId: number
}): Promise<void> {
  const wa = await whatsappChatRepository.findConversationById({
    storeId: input.store.id,
    conversationId: input.conversationId,
  })
  // A placed order ends any half-done chat checkout, even when the confirm message is not sent.
  if (wa) {
    await clearWhatsAppPendingCheckout({ storeId: input.store.id, conversationId: wa.id })
    await maybeAutoSendStorefrontWhatsAppConfirm({
      store: input.store,
      order: input.order,
      items: input.items,
      conversationId: wa.id,
    })
    return
  }

  if (!hasPremiumAccess(input.store)) return
  const aiOn = hasAiAccess(input.store) && input.store.ai_auto_reply_enabled === true
  const presetOn = input.store.preset_replies_enabled === true
  if (!aiOn && !presetOn) return

  const ig = await instagramChatRepository.findConversationById({
    storeId: input.store.id,
    conversationId: input.conversationId,
  })
  if (!ig) return
  if (ig.reply_mode === 'manual') return

  const message = await buildLocalizedOrderConfirmReply({
    store: input.store,
    order: input.order,
    items: input.items,
  })

  await sendAutoReplyInstagramText({
    storeId: input.store.id,
    conversationId: ig.id,
    customerIgId: ig.customer_ig_id,
    message,
  })
}
