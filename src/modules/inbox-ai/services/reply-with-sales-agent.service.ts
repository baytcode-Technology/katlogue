import { ReplyNotSentError, SendError } from '../../../shared/errors/send-error.js'
import { formatMoney } from '../../../shared/utils/storefront.js'
import type { InstagramConversation } from '../../instagram/types/instagram-chat.types.js'
import type { Store } from '../../stores/types/store.types.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import type { WhatsAppConversation } from '../../whatsapp/types/whatsapp-chat.types.js'
import { loadCatalog } from '../agent/sales-agent-catalog.js'
import { runSalesAgent, salesCardCaption, type SalesAgentInput } from '../agent/sales-agent.js'
import { checkoutItems, isCheckoutExpired, parsePendingCheckout, type PendingCheckout } from '../pending-checkout.js'
import {
  changeWhatsAppPendingCheckout,
  clearWhatsAppPendingCheckout,
} from '../repositories/conversation-ai.repository.js'
import { collectOrders } from './build-order-reply.service.js'
import { getMatchImageUrl } from './catalog-search.service.js'
import {
  fetchRecentConversationHistory,
  filterSessionHistory,
  splitNewMessages,
  type InboxAiChannel,
} from './conversation-history.service.js'
import type { ConversationHistoryLine } from './parse-customer-intent.service.js'
import { attachRepliedMessages, findChatLine } from './replied-message.service.js'
import { sendAutoReplyInstagramText } from './send-auto-reply-instagram.service.js'
import {
  sendAutoReplyWhatsAppImage,
  sendAutoReplyWhatsAppText,
} from './send-auto-reply-whatsapp.service.js'
import { isRepeatedClosing, shouldSkipAutomatedInbound } from './skip-automated-inbound.js'
import { hearVoiceNotes } from './voice-notes.service.js'
import { sendPaymentRequest } from './whatsapp-chat-checkout.service.js'

const HISTORY_FETCH_LIMIT = 40
/** More unanswered messages than this only happens after a long silence. */
const MAX_NEW_MESSAGES = 10

const MEDIA_NOTE: Record<string, string> = {
  image: '[sent a photo you cannot see]',
  video: '[sent a video you cannot watch]',
  audio: '[sent a voice message you cannot hear]',
  document: '[sent a file you cannot open]',
  location: '[shared a location]',
  unsupported: '[sent something that cannot be shown here]',
}

/** What to tell the model about a message that is not typed text. Null for likes and stickers. */
export function mediaNote(type: string): string | null {
  return MEDIA_NOTE[type] ?? null
}

/** Payment photos the checkout already answered. */
const checkedPaymentPhotos = new Set<number>()

export function rememberPaymentPhoto(messageId: number): void {
  checkedPaymentPhotos.add(messageId)
  if (checkedPaymentPhotos.size > MAX_TRACKED_CHATS) {
    checkedPaymentPhotos.delete(checkedPaymentPhotos.values().next().value as number)
  }
}

/** "Photo" is our own placeholder; the model must know nobody typed it. */
export function withMediaNote(line: ConversationHistoryLine): ConversationHistoryLine {
  if (line.id != null && checkedPaymentPhotos.has(line.id)) {
    return { ...line, settled: true, text: '[sent a payment screenshot; it was checked, see the next shop message]' }
  }
  if (line.media === 'reaction' || line.media === 'sticker') return { ...line, settled: true }
  if (line.voice) return line
  const note = line.media ? mediaNote(line.media) : null
  if (!note) return line
  const typed = /^(photo|video|voice message|audio|document|location|unsupported message)$/i.test(line.text)
    ? ''
    : ` ${line.text}`
  return { ...line, text: note + typed }
}

const HOLDING_LINE = 'One moment please, our team will reply to you here.'

/** Last customer message id already answered, so messages sent while a reply was being written are not lost. */
const answeredUpTo = new Map<string, number>()
const MAX_TRACKED_CHATS = 5000

function rememberAnswered(key: string, messageId: number): void {
  answeredUpTo.delete(key)
  answeredUpTo.set(key, messageId)
  if (answeredUpTo.size > MAX_TRACKED_CHATS) {
    answeredUpTo.delete(answeredUpTo.keys().next().value as string)
  }
}

export type SalesAgentTurnOutcome = 'replied' | 'skipped' | 'helpline' | 'needs_staff'

export async function replyWithSalesAgent(input: {
  store: Store
  channel: InboxAiChannel
  conversation: WhatsAppConversation | InstagramConversation
  messageId: number
  text: string
  /** Runs once, right before the first message goes out. False when the reply must not be sent. */
  beforeSend: () => Promise<boolean>
}): Promise<SalesAgentTurnOutcome> {
  const key = `${input.channel}:${input.store.id}:${input.conversation.id}`
  const answeredBefore = answeredUpTo.get(key)
  const progress = { sent: false }
  try {
    return await writeAndSend(input, progress)
  } catch (err) {
    // Nothing reached the customer, so these messages are still unanswered.
    if (!progress.sent) {
      if (answeredBefore == null) answeredUpTo.delete(key)
      else answeredUpTo.set(key, answeredBefore)
      if (err instanceof SendError && err.notSent) throw new ReplyNotSentError(err.message)
    }
    throw err
  }
}

async function writeAndSend(
  input: Parameters<typeof replyWithSalesAgent>[0],
  progress: { sent: boolean }
): Promise<SalesAgentTurnOutcome> {
  const { store, channel, conversation } = input
  const conversationId = conversation.id
  const scope = { storeId: store.id, conversationId }
  const key = `${channel}:${store.id}:${conversationId}`

  const loaded = (
    await fetchRecentConversationHistory({ channel, ...scope, limit: HISTORY_FETCH_LIMIT })
  ).map(withMediaNote)
  const lines = await attachRepliedMessages(filterSessionHistory(loaded), loaded, async (metaId) => {
    const found = await findChatLine({ channel, ...scope }, metaId)
    return found && withMediaNote(found)
  })
  const { fresh: unanswered, history } = splitNewMessages(lines, answeredUpTo.get(key) ?? null)
  // An earlier run in this chat already covered this message.
  if (unanswered.length === 0 && (answeredUpTo.get(key) ?? 0) >= input.messageId) return 'skipped'
  const fresh =
    channel === 'whatsapp' ? await hearVoiceNotes({ store, fresh: unanswered, history }) : unanswered
  const newMessages: SalesAgentInput['newMessages'] = fresh.length > 0 ? fresh.slice(-MAX_NEW_MESSAGES) : [{ text: input.text }]
  rememberAnswered(key, Math.max(input.messageId, ...fresh.map((line) => line.id ?? 0)))

  const texts = newMessages.map((line) => line.text)
  if (texts.every((text) => shouldSkipAutomatedInbound(text, history))) return 'skipped'
  // "ok" on a selected product is a choice, not the end of the chat.
  if (!newMessages.some((line) => line.repliedTo) && isRepeatedClosing(texts, history)) return 'skipped'

  const whatsapp = channel === 'whatsapp' && 'customer_wa_number' in conversation ? conversation : null

  async function sendText(message: string): Promise<void> {
    if (whatsapp) {
      await sendAutoReplyWhatsAppText({
        ...scope,
        customerWaNumber: whatsapp.customer_wa_number,
        message,
      })
    } else if ('customer_ig_id' in conversation) {
      await sendAutoReplyInstagramText({
        ...scope,
        customerIgId: conversation.customer_ig_id,
        message,
      })
    }
    progress.sent = true
  }

  async function loadCheckout(): Promise<PendingCheckout | null> {
    const row = await whatsappChatRepository.findConversationById(scope)
    const checkout = parsePendingCheckout(row?.pending_checkout)
    if (!checkout) return null
    if (isCheckoutExpired(checkout)) {
      await clearWhatsAppPendingCheckout(scope)
      return null
    }
    // Steps only the classic code uses.
    if (checkout.status === 'choosing' || checkout.status === 'need_variant') {
      await changeWhatsAppPendingCheckout({ ...scope, checkout: null })
      return null
    }
    return checkout
  }

  const open = whatsapp ? await loadCheckout() : null
  if (open?.status === 'creating') {
    if (!(await input.beforeSend())) return 'skipped'
    await sendText('The order is being placed. Please wait a moment.')
    return 'replied'
  }

  const result = await runSalesAgent({
    store,
    channel,
    newMessages,
    history,
    conversationId,
    customerPhone: whatsapp?.customer_wa_number ?? null,
    deps: {
      loadCatalog: () => loadCatalog(store.id),
      loadCheckout,
      saveCheckout: (checkout) => changeWhatsAppPendingCheckout({ ...scope, checkout }),
      clearCheckout: () => changeWhatsAppPendingCheckout({ ...scope, checkout: null }),
      findOrders: (intent) =>
        collectOrders({
          store,
          customerPhone: whatsapp?.customer_wa_number ?? '',
          intent,
          conversationId,
        }),
    },
  })

  if (!(await input.beforeSend())) return 'skipped'

  if (!whatsapp) {
    await sendText(
      [
        result.message ?? HOLDING_LINE,
        ...result.cards.map((card) => salesCardCaption(card, store.currency)),
      ].join('\n\n')
    )
  } else {
    if (result.message) await sendText(result.message)
    else if (!result.payment) await sendText(HOLDING_LINE)

    for (const card of result.cards) {
      const caption = salesCardCaption(card, store.currency)
      const shown = {
        productId: Number(card.product.id),
        variantId: card.variant ? Number(card.variant.id) : null,
        title: card.product.name,
      }
      const target = { ...scope, customerWaNumber: whatsapp.customer_wa_number, shown }
      const imageUrl = getMatchImageUrl(card)
      let delivered = false
      if (imageUrl) {
        try {
          await sendAutoReplyWhatsAppImage({ ...target, imageUrl, caption: caption.slice(0, 1000) })
          delivered = true
        } catch (err) {
          console.error('[sales-agent] card photo failed:', err instanceof Error ? err.message : err)
        }
      }
      if (!delivered) await sendAutoReplyWhatsAppText({ ...target, message: caption })
    }

    if (result.payment) {
      const { checkout, total, items } = result.payment
      const address = checkout.address
      await sendPaymentRequest({
        store,
        conversationId,
        to: whatsapp.customer_wa_number,
        total,
        details: [
          ...items.map((item) =>
            items.length === 1
              ? `${item.title} × ${item.quantity} = ${formatMoney(total, store.currency)}`
              : `• ${item.title} × ${item.quantity} = ${formatMoney(item.price, store.currency)}`
          ),
          items.length > 1 ? `Total: ${formatMoney(total, store.currency)}` : '',
          address
            ? `Deliver to: ${[address.name, address.address, address.city, address.district, address.state, address.postcode]
                .filter((part, index, all) => part && all.indexOf(part) === index)
                .join(', ')}`
            : '',
        ]
          .filter(Boolean)
          .join('\n'),
      })
    }
  }

  if (result.helpline) return 'helpline'
  return result.message || result.payment ? 'replied' : 'needs_staff'
}
