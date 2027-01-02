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
import { getStoreHomeUrl, type CatalogMatch } from './catalog-search.service.js'
import { bestPhoto } from '../lib/option-photos.js'
import {
  fetchRecentConversationHistory,
  filterSessionHistory,
  splitNewMessages,
  type InboxAiChannel,
  photosSeen,
} from './conversation-history.service.js'
import { ADDRESS_BUTTONS, CHANGE, orderButtonsOn, orderTexts, parseOrderTap, paymentButtons, type ChatButton } from '../lib/order-buttons.js'
import { sendCategory, sendMenu, sendProductCards, siteLine } from './browse-buttons.service.js'
import { addressLine, lastChatAddress, sendOptionPhotos, sendPhotoOrText, sendProductWithButtons } from './order-buttons.service.js'
import type { ConversationHistoryLine } from './parse-customer-intent.service.js'
import { attachRepliedMessages, findChatLine } from './replied-message.service.js'
import { sendAutoReplyInstagramText } from './send-auto-reply-instagram.service.js'
import {
  sendAutoReplyWhatsAppImage,
  sendAutoReplyWhatsAppText,
} from './send-auto-reply-whatsapp.service.js'
import { isRepeatedClosing, shouldSkipAutomatedInbound } from './skip-automated-inbound.js'
import { hearVoiceNotes } from './voice-notes.service.js'
import { isConfirmTap, orderDetails, sendCodSummary, sendPaymentRequest } from './whatsapp-chat-checkout.service.js'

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
export function withMediaNote(line: ConversationHistoryLine, buttons = false): ConversationHistoryLine {
  if (line.id != null && checkedPaymentPhotos.has(line.id)) {
    return { ...line, settled: true, text: '[sent a payment screenshot; it was checked, see the next shop message]' }
  }
  if (line.button && parseOrderTap(line.button)) {
    return { ...line, settled: true, text: `[tapped the button "${line.text}"; it was handled, see the next shop message]` }
  }
  if (line.button === CHANGE && buttons) {
    return { ...line, settled: true, text: '[tapped Change under the order summary; buttons for what to change were sent]' }
  }
  if (line.button) {
    return isConfirmTap(line.button)
      ? { ...line, settled: true, text: '[tapped Confirm order; it was handled, see the next shop message]' }
      : { ...line, text: '[tapped Change under the order summary; ask what they want to change]' }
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
  /** The shop's welcome message goes out right before this reply. */
  welcomed?: boolean
  /**
   * Runs once, right before the first message goes out. False when the reply must not be sent.
   * A text is a notice to put at the end of that first message.
   */
  beforeSend: () => Promise<boolean | string>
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
  ).map((line) => withMediaNote(line, orderButtonsOn(store.id)))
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

  async function sendText(message: string, buttons?: ChatButton[]): Promise<void> {
    if (whatsapp) {
      await sendAutoReplyWhatsAppText({
        ...scope,
        customerWaNumber: whatsapp.customer_wa_number,
        message,
        buttons,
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
    welcomed: input.welcomed,
    orderButtons: whatsapp !== null && orderButtonsOn(store.id),
    deps: {
      loadCatalog: () => loadCatalog(store.id),
      loadCheckout,
      saveCheckout: (checkout) => changeWhatsAppPendingCheckout({ ...scope, checkout }),
      clearCheckout: () => changeWhatsAppPendingCheckout({ ...scope, checkout: null }),
      lastAddress: () => lastChatAddress(scope),
      findOrders: (intent) =>
        collectOrders({
          store,
          customerPhone: whatsapp?.customer_wa_number ?? '',
          intent,
          conversationId,
        }),
    },
  })

  const go = await input.beforeSend()
  if (!go) return 'skipped'
  const notice = typeof go === 'string' ? go : ''

  if (!whatsapp) {
    await sendText(
      [
        [result.message ?? HOLDING_LINE, notice].filter(Boolean).join('\n\n'),
        ...result.cards.map((card) => salesCardCaption(card, store.currency)),
      ].join('\n\n')
    )
  } else {
    const { ask, browse } = result
    const chat = { store, conversation: whatsapp }
    const customerLines = [...newMessages].reverse().concat([...history].reverse().filter((line) => line.role === 'customer'))
    const texts = orderTexts(customerLines.map((line) => line.text))
    const withButtons = result.cardButtons && !ask && !result.payment
    // What they just ordered is shown with the payment question, not after it.
    const justPicked = (card: CatalogMatch) =>
      result.cardButtons && !withButtons && result.picked.some((row) => row.product.id === card.product.id && row.variant?.id === card.variant?.id)
    let cards = result.cards.filter((card) => !justPicked(card))
    // Once per visit, with the first things they see: some would rather look and buy on the website.
    const host = getStoreHomeUrl(store).replace(/^https?:\/\//, '')
    const linkGiven = history.some((line) => line.role === 'store' && line.text.includes(host)) || result.message?.includes(host)
    const site = withButtons && !linkGiven && (browse || cards.length > 0) ? siteLine(chat, texts) : ''
    const tail = [site, notice].filter(Boolean).join('\n\n')
    const opening = [result.message, tail].filter(Boolean).join('\n\n')
    // One message: their line, then the summary or the payment details.
    const together = Boolean(result.payment && result.message && result.cardButtons && !ask && !browse && cards.length === 0)
    let said = false
    // They named the exact option: let them see it before they pay, unless they already have.
    const seen = photosSeen(history)
    const unseen = result.cardButtons && cards.length === 0
      ? result.picked.flatMap((card) => {
          const photo = bestPhoto(card.product, card.activeVariants ?? [], card.variant)
          const shown = { productId: Number(card.product.id), variantId: card.variant ? Number(card.variant.id) : null, title: card.product.name }
          return photo && !seen.has(photo) ? [{ photo, shown, caption: salesCardCaption(card, store.currency, false) }] : []
        })[0]
      : undefined
    if (result.message && browse) {
      if (browse.category) {
        await sendCategory(chat, browse.category, 0, texts, opening)
        said = true
      } else said = await sendMenu(chat, opening, texts)
    } else if (result.message && withButtons && cards.length > 1) {
      const rows = cards.map((card) => ({
        item: { product: card.product, variants: card.activeVariants ?? [], category: card.categoryName ?? null },
        variant: card.variant,
      }))
      const left = await sendProductCards(chat, rows, opening, texts, newMessages.map((line) => line.text).join('\n'))
      said = left.length < rows.length
      cards = cards.filter((_, i) => left.includes(rows[i]))
    } else if (result.message && withButtons && cards.length === 1 && !cards[0].variant && !(cards[0].product.customer_photo_count ?? 0)) {
      said = await sendOptionPhotos(chat, cards[0].product, cards[0].activeVariants ?? [], result.message, texts, tail)
      if (said) cards = []
    } else if (result.message && unseen && ask?.kind === 'payment') {
      await sendPhotoOrText(chat, { ...unseen, message: opening, buttons: paymentButtons(ask) })
      said = true
    } else if (unseen) await sendPhotoOrText(chat, { ...unseen, message: unseen.caption })
    if (said) progress.sent = true
    else if (together) progress.sent = true
    else if (result.message && ask?.kind === 'payment') await sendText(opening, paymentButtons(ask))
    else if (result.message && ask?.kind === 'address') {
      await sendText([result.message, addressLine(ask.address), notice].filter(Boolean).join('\n\n'), ADDRESS_BUTTONS)
    } else if (result.message) await sendText(opening)
    else if (!result.payment) await sendText([HOLDING_LINE, notice].filter(Boolean).join('\n\n'))

    for (const card of cards) {
      const buttonCard = withButtons && (card.product.customer_photo_count ?? 0) === 0
      const caption = salesCardCaption(card, store.currency, !buttonCard)
      if (buttonCard) {
        await sendProductWithButtons({ ...chat, card, caption, alone: result.cards.length === 1, texts })
        continue
      }
      const shown = {
        productId: Number(card.product.id),
        variantId: card.variant ? Number(card.variant.id) : null,
        title: card.product.name,
      }
      const target = { ...scope, customerWaNumber: whatsapp.customer_wa_number, shown }
      const imageUrl = bestPhoto(card.product, card.activeVariants ?? [], card.variant)
      let delivered = false
      if (imageUrl) {
        try {
          await sendAutoReplyWhatsAppImage({ ...target, shown: { ...shown, photo: imageUrl }, imageUrl, caption: caption.slice(0, 1000) })
          delivered = true
        } catch (err) {
          console.error('[sales-agent] card photo failed:', err instanceof Error ? err.message : err)
        }
      }
      if (!delivered) await sendAutoReplyWhatsAppText({ ...target, message: caption })
    }

    if (result.payment) {
      const { checkout, total } = result.payment
      const details = orderDetails(result.payment, store.currency)
      const request = { store, conversationId, to: whatsapp.customer_wa_number, total, details }
      if (checkout.confirm_id) await sendCodSummary({ ...request, confirmId: checkout.confirm_id, note: together ? opening : undefined })
      else await sendPaymentRequest(together ? { ...request, details: `${opening}\n\n${details}` } : request)
    }
  }

  if (result.helpline) return 'helpline'
  return result.message || result.payment ? 'replied' : 'needs_staff'
}
