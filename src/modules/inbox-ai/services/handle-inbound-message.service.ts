import { hasAiAccess, hasPremiumAccess } from '../../../shared/lib/subscription.js'
import { findPresetReplyForStore } from './match-preset-reply.service.js'
import {
  markAsRead,
  resolveStoreWhatsAppCredentials,
} from '../../whatsapp/services/whatsapp.service.js'
import { emitToStore } from '../../../websocket/index.js'
import { SOCKET_EVENTS } from '../../../websocket/events.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import * as instagramChatRepository from '../../instagram/repositories/instagram-chat.repository.js'
import type { WhatsAppConversation } from '../../whatsapp/types/whatsapp-chat.types.js'
import type { InstagramConversation } from '../../instagram/types/instagram-chat.types.js'
import type { Store } from '../../stores/types/store.types.js'
import { runInChatOrder, scheduleDebouncedInboxAi } from '../debounce.js'
import { salesAgentEnabled } from '../agent/sales-agent.js'
import { checkInboxAiRateLimit } from '../rate-limit.js'
import {
  clearAiPauseForConversation,
  isAiPaused,
  markStaffWaiting,
  markStaffWarned,
  tryMarkAiDisclosureSent,
} from '../repositories/conversation-ai.repository.js'
import {
  notifyInstagramChat,
  notifyWhatsAppChat,
} from '../../notifications/services/send-store-notification.service.js'
import { mediaNote, rememberPaymentPhoto, replyWithSalesAgent } from './reply-with-sales-agent.service.js'
import { composeInboxAiReply } from './compose-inbox-ai-reply.service.js'
import { routeCustomerTurn } from '../lib/route-turn.js'
import {
  formatShopCategories,
  getStoreCatalogSummary,
  getStoreHomeUrl,
} from './catalog-search.service.js'
import { cannedGreetingText, classifyBareHello } from './greeting-reply.js'
import { shouldSkipAutomatedInbound, storeAlreadyGreeted } from './skip-automated-inbound.js'
import {
  fetchRecentConversationHistory,
  filterSessionHistory,
  type InboxAiChannel,
} from './conversation-history.service.js'
import { sendAutoReplyInstagramText } from './send-auto-reply-instagram.service.js'
import {
  sendAutoReplyWhatsAppImage,
  sendAutoReplyWhatsAppText,
} from './send-auto-reply-whatsapp.service.js'
import {
  handleWhatsAppCheckoutImage,
  handleWhatsAppCheckoutText,
  startWhatsAppBookCheckout,
} from './whatsapp-chat-checkout.service.js'
import {
  markStorefrontOrderConfirmSent,
  replyToStorefrontOrderConfirm,
} from './storefront-order-confirm.service.js'

export type { InboxAiChannel } from './conversation-history.service.js'

export type HandleInboundInboxAiInput = {
  channel: InboxAiChannel
  storeId: number
  conversationId: number
  messageId: number
  textBody: string
  customerKey: string
  /** Inbound WhatsApp message id, so a slow reply can refresh the typing indicator. */
  metaMessageId?: string
  /** Not a typed message: a photo, voice note, file, and so on. */
  media?: { type: string; mediaId: string | null }
}

/** People often send one thought as several messages. Wait a little for the rest. */
const SALES_AGENT_WAIT_MS = 2000

/** WhatsApp hides "typing…" after about 25s. Refresh once if the reply is still running. */
const TYPING_REFRESH_MS = 20_000

type ReplyContext = {
  store: Store
  conversation: WhatsAppConversation | InstagramConversation
}

function emitInboxAiTyping(input: HandleInboundInboxAiInput, typing: boolean): void {
  emitToStore(input.storeId, SOCKET_EVENTS.INBOX_AI_TYPING, {
    storeId: input.storeId,
    conversationId: input.conversationId,
    channel: input.channel,
    typing,
  })
}

async function loadReplyContext(input: HandleInboundInboxAiInput): Promise<ReplyContext | null> {
  const store = await storeRepository.findStoreById(input.storeId)
  if (!store) return null
  if (!hasPremiumAccess(store)) return null
  const aiOn = hasAiAccess(store) && store.ai_auto_reply_enabled === true
  const presetOn = store.preset_replies_enabled === true
  if (!aiOn && !presetOn) return null

  const conversation =
    input.channel === 'whatsapp'
      ? await whatsappChatRepository.findConversationById({
          storeId: input.storeId,
          conversationId: input.conversationId,
        })
      : await instagramChatRepository.findConversationById({
          storeId: input.storeId,
          conversationId: input.conversationId,
        })

  if (!conversation) return null
  if (conversation.reply_mode === 'manual') {
    console.info(
      '[inbox-ai] skip store=%d conversation=%d reason=manual_mode',
      input.storeId,
      input.conversationId
    )
    return null
  }

  let activeConversation = conversation
  if (isAiPaused(conversation.ai_paused_until)) {
    await clearAiPauseForConversation({
      channel: input.channel,
      storeId: input.storeId,
      conversationId: input.conversationId,
    })
    activeConversation = { ...conversation, ai_paused_until: null }
    console.info(
      '[inbox-ai] cleared pause store=%d conversation=%d reason=customer_inbound',
      input.storeId,
      input.conversationId
    )
  }

  if (!checkInboxAiRateLimit(input.storeId, input.customerKey)) return null

  return { store, conversation: activeConversation }
}

async function resolveLatestInboundText(
  input: HandleInboundInboxAiInput
): Promise<{ messageId: number; textBody: string } | null> {
  try {
    if (input.channel === 'whatsapp') {
      const messages = await whatsappChatRepository.listMessages({
        storeId: input.storeId,
        conversationId: input.conversationId,
        limit: 20,
      })
      const inbound = messages.find((message) => {
        if (message.direction !== 'inbound') return false
        return Boolean(message.text_body?.trim() || message.caption?.trim())
      })
      if (!inbound) return null
      return {
        messageId: inbound.id,
        textBody: (inbound.text_body ?? inbound.caption ?? '').trim(),
      }
    }

    const messages = await instagramChatRepository.listMessages({
      storeId: input.storeId,
      conversationId: input.conversationId,
      limit: 20,
    })
    const inbound = messages.find((message) => {
      if (message.direction !== 'inbound') return false
      return Boolean(message.text_body?.trim() || message.caption?.trim())
    })
    if (!inbound) return null
    return {
      messageId: inbound.id,
      textBody: (inbound.text_body ?? inbound.caption ?? '').trim(),
    }
  } catch (err) {
    console.warn('[inbox-ai] latest inbound refetch failed — using captured text', err)
    return null
  }
}

async function processInbound(input: HandleInboundInboxAiInput): Promise<void> {
  const text = input.textBody.trim()
  if (!text) return

  const replyContext = await loadReplyContext(input)
  if (!replyContext) return

  emitInboxAiTyping(input, true)
  const stopTypingRefresh = scheduleWhatsAppTypingRefresh(input, replyContext.store)

  try {
    const { store, conversation } = replyContext

    if (salesAgentEnabled() && hasAiAccess(store) && store.ai_auto_reply_enabled === true) {
      await processWithSalesAgent(input, store, conversation, text)
      return
    }
    if (input.media) return

    const recentMessages = filterSessionHistory(
      await fetchRecentConversationHistory({
        channel: input.channel,
        storeId: input.storeId,
        conversationId: input.conversationId,
      })
    )

    const aiOn = hasAiAccess(store) && store.ai_auto_reply_enabled === true

    if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
      if (aiOn) {
        const handled = await handleWhatsAppCheckoutText({
          store,
          conversation,
          text,
          recentMessages,
        })
        if (handled) return
      }

      const confirmReply = await replyToStorefrontOrderConfirm({
        store,
        conversation,
        text,
      })
      if (confirmReply) {
        if (aiOn) {
          await deliverPlainText(input, store, conversation, confirmReply.message)
        } else {
          await sendAutoReplyWhatsAppText({
            storeId: input.storeId,
            conversationId: input.conversationId,
            customerWaNumber: conversation.customer_wa_number,
            message: confirmReply.message,
          })
        }
        if (confirmReply.orderId) {
          await markStorefrontOrderConfirmSent(confirmReply.orderId)
        }
        return
      }
    }

    if (!aiOn) {
      if (!store.preset_replies_enabled) return
      const preset = await findPresetReplyForStore(input.storeId, text)
      if (!preset) return
      if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
        await sendAutoReplyWhatsAppText({
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerWaNumber: conversation.customer_wa_number,
          message: preset,
        })
      } else if ('customer_ig_id' in conversation) {
        await sendAutoReplyInstagramText({
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerIgId: conversation.customer_ig_id,
          message: preset,
        })
      }
      return
    }

    if (shouldSkipAutomatedInbound(text, recentMessages)) {
      console.info(
        '[inbox-ai] skip store=%d conversation=%d reason=automated_inbound',
        input.storeId,
        input.conversationId
      )
      return
    }

    const greetingKind = classifyBareHello(text, recentMessages, storeAlreadyGreeted(recentMessages))
    if (greetingKind) {
      const shopSells =
        greetingKind === 'welcome'
          ? formatShopCategories(await getStoreCatalogSummary(input.storeId))
          : []
      await deliverPlainText(
        input,
        store,
        conversation,
        cannedGreetingText({
          kind: greetingKind,
          customerText: text,
          homeUrl: getStoreHomeUrl(store),
          departments: shopSells,
        })
      )
      return
    }

    const shopSells = formatShopCategories(await getStoreCatalogSummary(input.storeId))
    const route = routeCustomerTurn({ text, recentMessages, shopSells })
    if (
      route.kind === 'book' &&
      input.channel === 'whatsapp' &&
      'customer_wa_number' in conversation
    ) {
      const started = await startWhatsAppBookCheckout({
        store,
        conversation,
        text,
        recentMessages,
        payHere: route.payHere,
        quantity: route.quantity,
      })
      if (started) return
    }

    const customerPhone =
      input.channel === 'whatsapp' && 'customer_wa_number' in conversation
        ? conversation.customer_wa_number
        : null

    const composed = await composeInboxAiReply({
      store,
      channel: input.channel,
      customerText: text,
      recentMessages,
      customerPhone,
      conversationId: input.conversationId,
      staffWarnedAt: conversation.staff_warned_at,
      shopSells,
      route,
    })

    const { intent, lastShownProduct, reply, staffHandoff } = composed

    if (staffHandoff === 'warn' || staffHandoff === 'policy') {
      await markStaffWarned({
        channel: input.channel,
        storeId: input.storeId,
        conversationId: input.conversationId,
      })
    }

    if (staffHandoff === 'wait') {
      await markStaffWaiting({
        channel: input.channel,
        storeId: input.storeId,
        conversationId: input.conversationId,
      })
      await emitConversationStaffState(input)
      await notifyOwnerWaiting(store, conversation, input)
      return
    }

    console.info(
      '[inbox-ai] %s store=%d conversation=%d intent=%s lang=%s script=%s query=%s category=%s color=%s lastShown=%s',
      input.channel,
      input.storeId,
      input.conversationId,
      intent.intent,
      intent.customerLanguage,
      intent.scriptStyle,
      intent.searchQuery || 'none',
      intent.categoryName ?? 'none',
      intent.color ?? 'none',
      lastShownProduct?.title ?? 'none'
    )

    if (!reply.primaryText.trim()) return

    // Send a one-time disclosure before the first AI reply in a conversation.
    if (!conversation.ai_disclosure_sent) {
      const didMark = await tryMarkAiDisclosureSent({
        channel: input.channel,
        storeId: input.storeId,
        conversationId: input.conversationId,
      })

      if (didMark) {
        const disclosureText = `You're chatting with ${store.name ?? 'us'}. Some replies may be generated by AI.`

        if (input.channel === 'whatsapp') {
          const waConversation = conversation as WhatsAppConversation
          await sendAutoReplyWhatsAppText({
            storeId: input.storeId,
            conversationId: input.conversationId,
            customerWaNumber: waConversation.customer_wa_number,
            message: disclosureText,
          })
        } else {
          const igConversation = conversation as InstagramConversation
          await sendAutoReplyInstagramText({
            storeId: input.storeId,
            conversationId: input.conversationId,
            customerIgId: igConversation.customer_ig_id,
            message: disclosureText,
          })
        }
      }
    }

    if (input.channel === 'whatsapp') {
      const waConversation = conversation as WhatsAppConversation

      if (reply.imageUrl && reply.primaryMatch) {
        const primary = reply.primaryMatch
        const shown = {
          productId: Number(primary.product.id),
          variantId: primary.variant?.id != null ? Number(primary.variant.id) : null,
          title: primary.product.name,
        }

        // Text goes first and on its own so a photo that fails never takes the price/link with it.
        await sendAutoReplyWhatsAppText({
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerWaNumber: waConversation.customer_wa_number,
          message: reply.primaryText,
          shown,
        })

        await sendInboxAiImageSafely(input, {
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerWaNumber: waConversation.customer_wa_number,
          imageUrl: reply.imageUrl,
          caption: primary.product.name.slice(0, 900),
          shown,
        })

        for (const card of reply.extraCards ?? []) {
          if (!card.imageUrl) continue
          const sent = await sendInboxAiImageSafely(input, {
            storeId: input.storeId,
            conversationId: input.conversationId,
            customerWaNumber: waConversation.customer_wa_number,
            imageUrl: card.imageUrl,
            caption: card.caption.slice(0, 900),
            shown: card.productId
              ? {
                  productId: card.productId,
                  variantId: card.variantId ?? null,
                  title: primary.product.name,
                }
              : null,
          })
          if (!sent) {
            await sendAutoReplyWhatsAppText({
              storeId: input.storeId,
              conversationId: input.conversationId,
              customerWaNumber: waConversation.customer_wa_number,
              message: card.caption,
            })
          }
        }

        if (reply.followUpText?.trim()) {
          await sendAutoReplyWhatsAppText({
            storeId: input.storeId,
            conversationId: input.conversationId,
            customerWaNumber: waConversation.customer_wa_number,
            message: reply.followUpText,
          })
        }
        return
      }

      await sendAutoReplyWhatsAppText({
        storeId: input.storeId,
        conversationId: input.conversationId,
        customerWaNumber: waConversation.customer_wa_number,
        message: reply.primaryText,
      })

      if (reply.followUpText?.trim()) {
        await sendAutoReplyWhatsAppText({
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerWaNumber: waConversation.customer_wa_number,
          message: reply.followUpText,
        })
      }
      return
    }

    const igConversation = conversation as InstagramConversation
    const igText = reply.followUpText
      ? `${reply.primaryText}\n\n${reply.followUpText}`
      : reply.primaryText

    await sendAutoReplyInstagramText({
      storeId: input.storeId,
      conversationId: input.conversationId,
      customerIgId: igConversation.customer_ig_id,
      message: igText,
    })
  } finally {
    stopTypingRefresh()
    emitInboxAiTyping(input, false)
  }
}

async function processWithSalesAgent(
  input: HandleInboundInboxAiInput,
  store: Store,
  conversation: WhatsAppConversation | InstagramConversation,
  text: string
): Promise<void> {
  if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
    const confirm = await replyToStorefrontOrderConfirm({ store, conversation, text })
    if (confirm) {
      await deliverPlainText(input, store, conversation, confirm.message)
      if (confirm.orderId) await markStorefrontOrderConfirmSent(confirm.orderId)
      return
    }
  }

  // Staff were already asked to step in. The chat is theirs now.
  if (conversation.staff_warned_at) {
    await handToStaff(input, store, conversation)
    return
  }

  const outcome = await replyWithSalesAgent({
    store,
    channel: input.channel,
    conversation,
    messageId: input.messageId,
    text,
    beforeSend: () => sendDisclosureOnce(input, store, conversation),
  })
  console.info('[sales-agent] store=%d conversation=%d %s', input.storeId, input.conversationId, outcome)

  if (outcome === 'helpline') {
    await markStaffWarned({
      channel: input.channel,
      storeId: input.storeId,
      conversationId: input.conversationId,
    })
  }
  if (outcome === 'helpline' || outcome === 'needs_staff') {
    await notifyOwnerWaiting(store, conversation, input)
  }
}

async function handToStaff(
  input: HandleInboundInboxAiInput,
  store: Store,
  conversation: WhatsAppConversation | InstagramConversation
): Promise<void> {
  await markStaffWaiting({
    channel: input.channel,
    storeId: input.storeId,
    conversationId: input.conversationId,
  })
  await emitConversationStaffState(input)
  await notifyOwnerWaiting(store, conversation, input)
}

/** Tells the customer once per chat that replies may come from AI. */
async function sendDisclosureOnce(
  input: HandleInboundInboxAiInput,
  store: Store,
  conversation: WhatsAppConversation | InstagramConversation
): Promise<void> {
  if (conversation.ai_disclosure_sent) return
  const didMark = await tryMarkAiDisclosureSent({
    channel: input.channel,
    storeId: input.storeId,
    conversationId: input.conversationId,
  })
  if (!didMark) return
  const message = `You're chatting with ${store.name ?? 'us'}. Some replies may be generated by AI.`
  if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
    await sendAutoReplyWhatsAppText({
      storeId: input.storeId,
      conversationId: input.conversationId,
      customerWaNumber: conversation.customer_wa_number,
      message,
    })
  } else if ('customer_ig_id' in conversation) {
    await sendAutoReplyInstagramText({
      storeId: input.storeId,
      conversationId: input.conversationId,
      customerIgId: conversation.customer_ig_id,
      message,
    })
  }
}

function scheduleWhatsAppTypingRefresh(
  input: HandleInboundInboxAiInput,
  store: Store
): () => void {
  if (input.channel !== 'whatsapp' || !input.metaMessageId) return () => undefined
  const metaMessageId = input.metaMessageId
  const timer = setTimeout(() => {
    const credentials = resolveStoreWhatsAppCredentials(store)
    if (!credentials) return
    void markAsRead({ metaMessageId, credentials, typing: true }).catch((err) => {
      console.error('[inbox-ai] typing refresh failed', err)
    })
  }, TYPING_REFRESH_MS)
  timer.unref?.()
  return () => clearTimeout(timer)
}

/** Greeting replies are fixed text. They never call the model. */
async function deliverPlainText(
  input: HandleInboundInboxAiInput,
  store: Store,
  conversation: WhatsAppConversation | InstagramConversation,
  message: string
): Promise<void> {
  const text = message.trim()
  if (!text) return

  if (!conversation.ai_disclosure_sent) {
    const didMark = await tryMarkAiDisclosureSent({
      channel: input.channel,
      storeId: input.storeId,
      conversationId: input.conversationId,
    })
    if (didMark) {
      const disclosureText = `You're chatting with ${store.name ?? 'us'}. Some replies may be generated by AI.`
      if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
        await sendAutoReplyWhatsAppText({
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerWaNumber: conversation.customer_wa_number,
          message: disclosureText,
        })
      } else if ('customer_ig_id' in conversation) {
        await sendAutoReplyInstagramText({
          storeId: input.storeId,
          conversationId: input.conversationId,
          customerIgId: conversation.customer_ig_id,
          message: disclosureText,
        })
      }
    }
  }

  if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
    await sendAutoReplyWhatsAppText({
      storeId: input.storeId,
      conversationId: input.conversationId,
      customerWaNumber: conversation.customer_wa_number,
      message: text,
    })
    return
  }

  if ('customer_ig_id' in conversation) {
    await sendAutoReplyInstagramText({
      storeId: input.storeId,
      conversationId: input.conversationId,
      customerIgId: conversation.customer_ig_id,
      message: text,
    })
  }
}

async function sendInboxAiImageSafely(
  input: HandleInboundInboxAiInput,
  image: Parameters<typeof sendAutoReplyWhatsAppImage>[0]
): Promise<boolean> {
  try {
    await sendAutoReplyWhatsAppImage(image)
    return true
  } catch (err) {
    console.error(
      '[inbox-ai] image send failed store=%d conversation=%d url=%s: %s',
      input.storeId,
      input.conversationId,
      image.imageUrl,
      err instanceof Error ? err.message : err
    )
    return false
  }
}

async function emitConversationStaffState(input: HandleInboundInboxAiInput): Promise<void> {
  if (input.channel === 'whatsapp') {
    const conversation = await whatsappChatRepository.findConversationById({
      storeId: input.storeId,
      conversationId: input.conversationId,
    })
    if (!conversation) return
    emitToStore(input.storeId, SOCKET_EVENTS.CONVERSATION_UPDATED, {
      storeId: input.storeId,
      conversation: {
        id: conversation.id,
        customer_wa_number: conversation.customer_wa_number,
        last_message_at: conversation.last_message_at,
        last_message_preview: conversation.last_message_preview,
        unread_count: conversation.unread_count,
        reply_mode: conversation.reply_mode,
        ai_paused_until: conversation.ai_paused_until,
        staff_waiting_at: conversation.staff_waiting_at,
        staff_warned_at: conversation.staff_warned_at,
      },
    })
    return
  }

  const conversation = await instagramChatRepository.findConversationById({
    storeId: input.storeId,
    conversationId: input.conversationId,
  })
  if (!conversation) return
  emitToStore(input.storeId, SOCKET_EVENTS.INSTAGRAM_CONVERSATION_UPDATED, {
    storeId: input.storeId,
    conversation: {
      id: conversation.id,
      customer_ig_id: conversation.customer_ig_id,
      customer_ig_username: conversation.customer_ig_username,
      last_message_at: conversation.last_message_at,
      last_message_preview: conversation.last_message_preview,
      unread_count: conversation.unread_count,
      reply_mode: conversation.reply_mode,
      ai_paused_until: conversation.ai_paused_until,
      staff_waiting_at: conversation.staff_waiting_at,
      staff_warned_at: conversation.staff_warned_at,
    },
  })
}

async function notifyOwnerWaiting(
  store: Store,
  conversation: WhatsAppConversation | InstagramConversation,
  input: HandleInboundInboxAiInput
): Promise<void> {
  try {
    if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
      await notifyWhatsAppChat({
        storeId: store.id,
        storeSlug: store.slug,
        conversationId: conversation.id,
        preview: 'Waiting for your reply',
        senderLabel: conversation.customer_name?.trim() || conversation.customer_wa_number,
        customerPhone: conversation.customer_wa_number,
        title: 'Customer waiting',
      })
      return
    }
    if ('customer_ig_id' in conversation) {
      await notifyInstagramChat({
        storeId: store.id,
        storeSlug: store.slug,
        conversationId: conversation.id,
        preview: 'Waiting for your reply',
        username: conversation.customer_ig_username,
        customerIgId: conversation.customer_ig_id,
        title: 'Customer waiting',
      })
    }
  } catch (err) {
    console.error('[notifications] staff waiting push failed', err)
  }
}

export function handleInboundInboxAi(input: HandleInboundInboxAiInput): void {
  const debounceKey = `${input.channel}:${input.storeId}:${input.conversationId}`
  if (salesAgentEnabled()) {
    scheduleDebouncedInboxAi(
      debounceKey,
      input.messageId,
      () => runInChatOrder(debounceKey, () => processInbound(input)),
      SALES_AGENT_WAIT_MS
    )
    return
  }
  scheduleDebouncedInboxAi(debounceKey, input.messageId, async () => {
    const latest = await resolveLatestInboundText(input)
    await processInbound({
      ...input,
      messageId: latest?.messageId ?? input.messageId,
      textBody: latest?.textBody || input.textBody,
    })
  })
}

/** Photos during payment are payment proof. Other media goes to the sales agent, never to silence. */
export function handleInboundWhatsAppMedia(input: HandleInboundInboxAiInput): void {
  const type = input.media?.type ?? ''
  const mediaId = input.media?.mediaId ?? null
  const checkProof = async () => {
    if (type !== 'image' || !mediaId) return false
    return handleWhatsAppCheckoutImage({
      storeId: input.storeId,
      conversationId: input.conversationId,
      mediaId,
    })
  }

  if (!salesAgentEnabled()) {
    void checkProof().catch((err) => {
      console.error('[inbox-ai] whatsapp checkout image failed', err)
    })
    return
  }

  const key = `${input.channel}:${input.storeId}:${input.conversationId}`
  void runInChatOrder(key, async () => {
    if (await checkProof()) {
      rememberPaymentPhoto(input.messageId)
      return
    }
    const note = mediaNote(type)
    if (note) handleInboundInboxAi({ ...input, textBody: note })
  }).catch((err) => {
    console.error('[inbox-ai] whatsapp media failed', err)
  })
}

export {
  clearAiPauseForConversation,
  pauseInboxAiForConversation,
  updateConversationReplyMode,
} from '../repositories/conversation-ai.repository.js'
