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
  hasShopMessage,
  isAiPaused,
  markStaffWaiting,
  markStaffWarned,
  tryMarkAiDisclosureSent,
  unmarkAiDisclosureSent,
} from '../repositories/conversation-ai.repository.js'
import {
  notifyInstagramChat,
  notifyWhatsAppChat,
} from '../../notifications/services/send-store-notification.service.js'
import { ReplyNotSentError, SendError } from '../../../shared/errors/send-error.js'
import { parsePendingCheckout } from '../pending-checkout.js'
import { startSending, type WaitingChat, type WaitingReply } from '../repositories/waiting-reply.repository.js'
import {
  LATE_MS,
  handBack,
  isDraining,
  isTracked,
  markAnswered,
  markProofChecked,
  rememberWaiting,
  type WaitingHandlers,
} from './waiting-replies.service.js'
import { mediaNote, rememberPaymentPhoto, replyWithSalesAgent } from './reply-with-sales-agent.service.js'
import { composeInboxAiReply } from './compose-inbox-ai-reply.service.js'
import { routeCustomerTurn } from '../lib/route-turn.js'
import {
  formatShopCategories,
  getStoreCatalogSummary,
  getStoreHomeUrl,
} from './catalog-search.service.js'
import { AI_NOTICE, buildWelcomeMessage } from '../lib/welcome-message.js'
import { CHANGE, orderButtonsOn, orderTexts, parseOrderTap } from '../lib/order-buttons.js'
import { sendMenu, siteLine } from './browse-buttons.service.js'
import { handleOrderTap } from './order-buttons.service.js'
import { cannedGreetingText, classifyBareHello, isOnlyHello } from './greeting-reply.js'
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
  confirmCodOrder,
  handleWhatsAppCheckoutImage,
  handleWhatsAppCheckoutText,
  startWhatsAppBookCheckout,
  isConfirmTap,
} from './whatsapp-chat-checkout.service.js'
import {
  isStorefrontOrderConfirmMessage,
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
  /** When the customer sent it. A message that arrives very late goes to staff. */
  receivedAt?: string | null
  /** Meta sent this message again. Answer it only if nothing has handled it yet. */
  redelivered?: boolean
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

const aiIsOn = (store: Store) => hasAiAccess(store) && store.ai_auto_reply_enabled === true

/** The shop answers questions by itself. A welcome message alone answers nothing. */
function answersQuestions(store: Store): boolean {
  return hasPremiumAccess(store) && (aiIsOn(store) || store.preset_replies_enabled === true)
}

const welcomesCustomers = (store: Store) =>
  hasPremiumAccess(store) && store.welcome_message_enabled === true

async function loadReplyContext(input: HandleInboundInboxAiInput): Promise<ReplyContext | null> {
  const store = await storeRepository.findStoreById(input.storeId)
  if (!store || !(answersQuestions(store) || welcomesCustomers(store))) return null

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

  // Taps cost no AI, so they do not use up the customer's AI replies.
  if (!checkInboxAiRateLimit(input.storeId, `${orderTap(input) ? 'tap:' : ''}${input.customerKey}`)) return null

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
  if (confirmTap(input)) {
    if (!(await startSending(chatOf(input)))) return
    await confirmCodOrder({
      storeId: input.storeId,
      conversationId: input.conversationId,
      button: input.media?.mediaId as string,
    })
    return
  }

  const tap = orderTap(input)
  if (tap) {
    const context = await loadReplyContext(input)
    if (!context || !aiIsOn(context.store) || !('customer_wa_number' in context.conversation)) return
    if (!(await startSending(chatOf(input)))) return
    await handleOrderTap({ store: context.store, conversation: context.conversation, button: tap })
    return
  }

  const text = input.textBody.trim()
  if (!text) return

  const replyContext = await loadReplyContext(input)
  if (!replyContext) return

  const welcome = await welcomeFor(input, replyContext, text)
  if (!welcome && !answersQuestions(replyContext.store)) return

  emitInboxAiTyping(input, true)
  const stopTypingRefresh = scheduleWhatsAppTypingRefresh(input, replyContext.store)

  try {
    const { store, conversation } = replyContext

    if (salesAgentEnabled() && hasAiAccess(store) && store.ai_auto_reply_enabled === true) {
      await processWithSalesAgent(input, store, conversation, text, welcome)
      return
    }
    if (input.media) return
    if (!(await startSending(chatOf(input)))) return

    const recentMessages = filterSessionHistory(
      await fetchRecentConversationHistory({
        channel: input.channel,
        storeId: input.storeId,
        conversationId: input.conversationId,
      })
    )

    const aiOn = hasAiAccess(store) && store.ai_auto_reply_enabled === true

    if (
      input.channel === 'whatsapp' &&
      'customer_wa_number' in conversation &&
      answersQuestions(store)
    ) {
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

    if (welcome) {
      await sendWelcome(input, store, conversation)
      if (welcome === 'only') return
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
        const disclosureText = `You're chatting with ${store.name ?? 'us'}. ${AI_NOTICE}`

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
  text: string,
  welcome: Welcome
): Promise<void> {
  if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
    const confirm = await replyToStorefrontOrderConfirm({ store, conversation, text })
    if (confirm) {
      if (!(await startSending(chatOf(input)))) return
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

  if (welcome === 'only') {
    if (await startSending(chatOf(input))) await sendWelcome(input, store, conversation, true)
    return
  }

  const noticeScope = { channel: input.channel, storeId: input.storeId, conversationId: input.conversationId }
  let noticeMarked = false
  const outcome = await replyWithSalesAgent({
    store,
    channel: input.channel,
    conversation,
    messageId: input.messageId,
    text,
    welcomed: welcome !== null,
    beforeSend: async () => {
      if (!(await startSending(chatOf(input)))) return false
      if (welcome) await sendWelcome(input, store, conversation)
      else if (input.channel === 'whatsapp' && orderButtonsOn(store.id)) {
        // Part of the first answer, not a message of its own.
        noticeMarked = !conversation.ai_disclosure_sent && (await tryMarkAiDisclosureSent(noticeScope))
        return noticeMarked ? AI_NOTICE : true
      } else await sendDisclosureOnce(input, store, conversation)
      return true
    },
  }).catch(async (err) => {
    if (noticeMarked && err instanceof ReplyNotSentError) await unmarkAiDisclosureSent(noticeScope)
    throw err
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

/** `only` when the customer just said hello, so the welcome is the whole answer. */
type Welcome = 'first' | 'only' | null

/** The welcome goes out once: with the first answer in a chat where the shop has sent nothing yet. */
async function welcomeFor(
  input: HandleInboundInboxAiInput,
  { store }: ReplyContext,
  text: string
): Promise<Welcome> {
  if (!welcomesCustomers(store)) return null
  // Their own order from the website gets its confirmation, and another bot gets nothing.
  if (isStorefrontOrderConfirmMessage(text) || shouldSkipAutomatedInbound(text)) return null
  try {
    const scope = { channel: input.channel, storeId: input.storeId, conversationId: input.conversationId }
    if (await hasShopMessage(scope)) return null
    if (input.media || !isOnlyHello(text)) return 'first'
    const lines = await fetchRecentConversationHistory(scope)
    return lines.every((line) => !line.media && isOnlyHello(line.text)) ? 'only' : 'first'
  } catch (err) {
    console.error('[inbox-ai] welcome check failed', err)
    return null
  }
}

/** The shop's own first message. With AI on it also carries the notice about AI replies. */
async function sendWelcome(
  input: HandleInboundInboxAiInput,
  store: Store,
  conversation: WhatsAppConversation | InstagramConversation,
  /** They only said hello, so show what the shop sells. */
  menu = false
): Promise<void> {
  const scope = { channel: input.channel, storeId: input.storeId, conversationId: input.conversationId }
  const aiNotice =
    aiIsOn(store) && !conversation.ai_disclosure_sent && (await tryMarkAiDisclosureSent(scope))
  const message = buildWelcomeMessage(store, { channel: input.channel, aiNotice })
  try {
    if (menu && aiIsOn(store) && orderButtonsOn(store.id) && 'customer_wa_number' in conversation) {
      const chat = { store, conversation }
      const texts = orderTexts([input.textBody])
      // The shop's own words may leave the website out.
      const host = getStoreHomeUrl(store).replace(/^https?:\/\//, '')
      if (await sendMenu(chat, message.includes(host) ? message : `${message}\n\n${siteLine(chat, texts)}`, texts)) return
    }
    if (input.channel === 'whatsapp' && 'customer_wa_number' in conversation) {
      await sendAutoReplyWhatsAppText({ ...scope, customerWaNumber: conversation.customer_wa_number, message })
    } else if ('customer_ig_id' in conversation) {
      await sendAutoReplyInstagramText({ ...scope, customerIgId: conversation.customer_ig_id, message })
    }
  } catch (err) {
    if (aiNotice) await unmarkAiDisclosureSent(scope)
    // Nothing has reached the customer yet, so the whole answer can be tried again.
    if (err instanceof SendError && err.notSent) throw new ReplyNotSentError(err.message)
    throw err
  }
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
  const message = `You're chatting with ${store.name ?? 'us'}. ${AI_NOTICE}`
  try {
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
  } catch (err) {
    await unmarkAiDisclosureSent({
      channel: input.channel,
      storeId: input.storeId,
      conversationId: input.conversationId,
    })
    throw err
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
      const disclosureText = `You're chatting with ${store.name ?? 'us'}. ${AI_NOTICE}`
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

function chatOf(input: HandleInboundInboxAiInput): WaitingChat {
  return {
    channel: input.channel,
    conversationId: Number(input.conversationId),
    messageId: Number(input.messageId),
  }
}

const chatKey = (input: HandleInboundInboxAiInput) =>
  `${input.channel}:${input.storeId}:${input.conversationId}`

/** A tap on Confirm order. Code answers it, also while staff have taken over the chat. */
const confirmTap = (input: HandleInboundInboxAiInput) =>
  input.media?.type === 'interactive' && isConfirmTap(input.media.mediaId ?? '')

/** A tap that moves an order on: a product, an option, how to pay, or the address. */
function orderTap(input: HandleInboundInboxAiInput): string | null {
  const id = input.media?.type === 'interactive' ? input.media.mediaId ?? '' : ''
  return parseOrderTap(id) || (id === CHANGE && orderButtonsOn(input.storeId)) ? id : null
}

const isPossibleProof = (input: HandleInboundInboxAiInput) =>
  input.media?.type === 'image' && Boolean(input.media.mediaId)

/** Shop messages after this one. With `staffOnly`, only those a person sent. */
async function shopWroteAfter(input: HandleInboundInboxAiInput, staffOnly: boolean): Promise<boolean> {
  const lines = await fetchRecentConversationHistory({
    channel: input.channel,
    storeId: input.storeId,
    conversationId: input.conversationId,
  })
  return lines.some(
    (line) => line.role === 'store' && (line.id ?? 0) > input.messageId && (!staffOnly || line.staff === true)
  )
}

/** Stores the message as waiting. Returns false when this server should not answer it now. */
async function remember(input: HandleInboundInboxAiInput): Promise<boolean> {
  if (input.redelivered && (await shopWroteAfter(input, false))) return false
  const state = await rememberWaiting({
    channel: input.channel,
    message_id: Number(input.messageId),
    store_id: Number(input.storeId),
    conversation_id: Number(input.conversationId),
    customer_key: input.customerKey,
    meta_message_id: input.metaMessageId ?? null,
    text_body: input.textBody,
    media: input.media ?? null,
    needs_proof: isPossibleProof(input),
  })
  if (state === 'exists') return false
  if (state === 'off') return !input.redelivered
  return !isDraining()
}

async function alertStaff(input: HandleInboundInboxAiInput): Promise<void> {
  try {
    const store = await storeRepository.findStoreById(input.storeId)
    if (!store || !answersQuestions(store)) return
    const scope = { storeId: input.storeId, conversationId: input.conversationId }
    const conversation =
      input.channel === 'whatsapp'
        ? await whatsappChatRepository.findConversationById(scope)
        : await instagramChatRepository.findConversationById(scope)
    if (!conversation || conversation.reply_mode === 'manual') return
    await notifyOwnerWaiting(store, conversation, input)
  } catch (err) {
    console.error('[inbox-ai] staff alert failed', err)
  }
}

async function runReply(input: HandleInboundInboxAiInput, retry = false): Promise<void> {
  const chat = chatOf(input)
  try {
    const late = input.receivedAt != null && Date.now() - Date.parse(input.receivedAt) > LATE_MS
    if (late) await alertStaff(input)
    else if (!retry || confirmTap(input) || orderTap(input) || !(await shopWroteAfter(input, true))) await processInbound(input)
    await markAnswered(chat)
  } catch (err) {
    console.error('[inbox-ai] reply failed', err)
    await handBack(chat, { notSent: err instanceof ReplyNotSentError })
  }
}

function scheduleReply(input: HandleInboundInboxAiInput): void {
  const key = chatKey(input)
  if (isDraining()) {
    if (isTracked(chatOf(input))) void handBack(chatOf(input), { now: true })
    else void runInChatOrder(key, () => runReply(input))
    return
  }
  if (salesAgentEnabled()) {
    scheduleDebouncedInboxAi(
      key,
      input.messageId,
      () => runInChatOrder(key, () => runReply(input)),
      SALES_AGENT_WAIT_MS
    )
    return
  }
  scheduleDebouncedInboxAi(key, input.messageId, () =>
    runInChatOrder(key, async () => {
      const latest = await resolveLatestInboundText(input)
      await runReply({
        ...input,
        messageId: latest?.messageId ?? input.messageId,
        textBody: latest?.textBody || input.textBody,
      })
    })
  )
}

/** Resolves once the message is stored as waiting. The reply itself follows on its own. */
export async function handleInboundInboxAi(input: HandleInboundInboxAiInput): Promise<void> {
  if (await remember(input)) scheduleReply(input)
}

/** A tap on one of our order buttons. Code handles it at once; only Change is answered like a message. */
export async function handleOrderButton(input: HandleInboundInboxAiInput & { button: string }): Promise<void> {
  const { button, ...rest } = input
  const tap = { ...rest, media: { type: 'interactive', mediaId: button } }
  if (!(await remember(tap))) return
  if (confirmTap(tap) || orderTap(tap)) void runInChatOrder(chatKey(tap), () => runReply(tap))
  else scheduleReply(tap)
}

/** Photos during payment are payment proof. Other media goes to the sales agent, never to silence. */
export async function handleInboundWhatsAppMedia(input: HandleInboundInboxAiInput): Promise<void> {
  const note = salesAgentEnabled() ? mediaNote(input.media?.type ?? '') : null
  if (!note && !isPossibleProof(input)) return
  const described = { ...input, textBody: note ?? '' }
  if (await remember(described)) void runMedia(described)
}

function runMedia(input: HandleInboundInboxAiInput, retry = false): Promise<void> {
  const chat = chatOf(input)
  return runInChatOrder(chatKey(input), async () => {
    try {
      if (isPossibleProof(input)) {
        const scope = { storeId: input.storeId, conversationId: input.conversationId }
        const handled = await handleWhatsAppCheckoutImage({
          ...scope,
          mediaId: input.media?.mediaId as string,
        })
        if (handled) {
          rememberPaymentPhoto(input.messageId)
          await markProofChecked(chat, true)
          return
        }
        if (retry) {
          const conversation = await whatsappChatRepository.findConversationById(scope)
          const checkout = parsePendingCheckout(conversation?.pending_checkout)
          if (conversation && checkout?.status === 'creating') {
            // The server stopped while placing this paid order. Only a person can tell how far it got.
            const store = await storeRepository.findStoreById(input.storeId)
            if (store) await handToStaff(input, store, conversation)
            await markProofChecked(chat, true)
            return
          }
        }
        await markProofChecked(chat, !input.textBody)
      }
      if (input.textBody) scheduleReply(input)
    } catch (err) {
      console.error('[inbox-ai] whatsapp media failed', err)
      await handBack(chat, { only: true })
    }
  })
}

function fromWaiting(row: WaitingReply): HandleInboundInboxAiInput {
  return {
    channel: row.channel,
    storeId: row.store_id,
    conversationId: row.conversation_id,
    messageId: row.message_id,
    textBody: row.text_body,
    customerKey: row.customer_key,
    ...(row.meta_message_id ? { metaMessageId: row.meta_message_id } : {}),
    ...(row.media ? { media: row.media } : {}),
  }
}

export const waitingReplyHandlers: WaitingHandlers = {
  answer: (row) => {
    const input = fromWaiting(row)
    void runInChatOrder(chatKey(input), () => runReply(input, true))
  },
  checkPhoto: (row) => void runMedia(fromWaiting(row), true),
  alertStaff: (row) => alertStaff(fromWaiting(row)),
}

export {
  clearAiPauseForConversation,
  pauseInboxAiForConversation,
  updateConversationReplyMode,
} from '../repositories/conversation-ai.repository.js'
