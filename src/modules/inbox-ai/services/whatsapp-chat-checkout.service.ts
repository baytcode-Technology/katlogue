import { hasAiAccess } from '../../../shared/lib/subscription.js'
import {
  buildStorefrontOrigin,
  buildStorefrontProductUrl,
  formatMoney,
  getPublicStorefrontBaseDomain,
} from '../../../shared/utils/storefront.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { completeJson } from '../../../shared/llm/index.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import { findProductById } from '../../products/repositories/product.repository.js'
import { findVariantsByProductIds } from '../../products/repositories/product-variant.repository.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { isSimpleProductSellable, isVariantSellable } from '../../products/utils/product-inventory.js'
import { findOrderById } from '../../orders/repositories/order.repository.js'
import { createOrder } from '../../orders/services/create-order.service.js'
import { parseStoredPaymentConfig, toPublicPaymentMethods } from '../../payments/lib/payment-config.js'
import { assertPaymentProofUrlForStore } from '../../payments/lib/payment-proof-url.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import type { Store } from '../../stores/types/store.types.js'
import { notifyWhatsAppChat } from '../../notifications/services/send-store-notification.service.js'
import { uploadPaymentProof } from '../../uploads/services/upload-payment-proof.service.js'
import { downloadWhatsAppMedia } from '../../whatsapp/services/whatsapp-media.service.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import type { WhatsAppConversation } from '../../whatsapp/types/whatsapp-chat.types.js'
import {
  fillSingleMissingField,
  isAddressAlreadySaid,
  checkoutItems,
  isCheckoutExpired,
  isProductQuestion,
  lastCheckoutProduct,
  buyQuantity,
  checkoutChoice,
  checkoutTurnKind,
  isBuyPhrase,
  matchCheckoutVariant,
  missingAddressFields,
  nextAddressDraft,
  nextCheckoutClaim,
  parseCommaAddress,
  parsePendingCheckout,
  readImageDecision,
  variantForSize,
  type CheckoutItem,
  type PaidOn,
  type PendingCheckout,
} from '../pending-checkout.js'
import { orderWhatsAppConfirmSentAt } from '../lib/order-confirm-persist.js'
import { extractAskedSize } from '../agent/inbox-agent-tools.js'
import {
  claimWhatsAppPendingCheckout,
  clearWhatsAppPendingCheckout,
  markStaffWaiting,
  saveWhatsAppPendingCheckout,
} from '../repositories/conversation-ai.repository.js'
import { filterSessionHistory, orderConfirmedAfter } from './conversation-history.service.js'
import type { ConversationHistoryLine } from './parse-customer-intent.service.js'
import { readPaymentScreenshot } from './read-payment-screenshot.service.js'
import {
  sendAutoReplyWhatsAppImage,
  sendAutoReplyWhatsAppText,
} from './send-auto-reply-whatsapp.service.js'

function checkoutTurnPrompt(waitingFor: string): string {
  return `The shop is finishing a WhatsApp order and asked the customer for ${waitingFor}.
Reply with JSON keys kind, name, address, city, district, state, postcode.
kind is "checkout" when the message gives delivery details, answers the field the shop asked for, or answers the payment choice (yes, ok, pay here, website, UPI).
kind is "other" for anything else, in any language: asking about a product or whether an item is available, naming a new item, asking about an order already placed, saying they already ordered or booked, a greeting, or a complaint.
Use an empty string when a field is missing. Do not invent a PIN, city, district, or state.`
}

const ADDRESS_PROMPT = checkoutTurnPrompt('delivery details')
const CHOICE_PROMPT = checkoutTurnPrompt('a payment choice: website link or pay here on WhatsApp')

const MAX_CAPTION = 1000

const UNAVAILABLE_CODES = new Set([
  'INSUFFICIENT_STOCK',
  'PRODUCT_INACTIVE',
  'VARIANT_INACTIVE',
  'VARIANT_REQUIRED',
  'INVALID_VARIANT',
  'INVALID_PRODUCT',
])

type Offer = {
  product: Product
  sellable: ProductVariant[]
  variant: ProductVariant | null
  total: number
  url: string
}

function productUrl(store: Store, product: Product, variantId: number | null): string {
  return buildStorefrontProductUrl(
    store.slug,
    getPublicStorefrontBaseDomain(),
    { id: product.id, name: product.name },
    variantId,
    {
      origin: buildStorefrontOrigin({
        slug: store.slug,
        customDomain: store.custom_domain,
        customDomainStatus: store.custom_domain_status,
        publicLinkHost: store.public_link_host,
      }),
    }
  )
}

function requiresCustomerPhotos(product: Product): boolean {
  return (product.customer_photo_count ?? 0) > 0
}

function frameWebsiteMessage(url: string): string {
  return `Add your photos and pay here:\n${url}`
}

function choiceMessage(title: string): string {
  return `${title} book cheyyano sir?\nWebsite link venam engil "website" type cheyyu. WhatsApp il pay cheyyan "pay here" paranju kodukku.`
}

function addressAskMessage(): string {
  return 'Delivery details oru message il ayachu tharu sir: name, address, city, district, state, PIN.'
}

function addressMissingMessage(missing: string[]): string {
  if (missing.length === 1) {
    return `${missing[0]} mathram koodi ayachu tharu sir.`
  }
  return `Ithokke koodi ayachu tharu sir: ${missing.join(', ')}.`
}

function proofMessage(amount: string): string {
  return `Send the payment success screenshot that shows ${amount}.`
}

function oldPaymentMessage(paidOn: PaidOn, amount: string): string {
  const date = [paidOn.day, MONTHS[paidOn.month - 1], paidOn.year].filter(Boolean).join(' ')
  return `This screenshot shows a payment from ${date}. Please send the screenshot of the new ${amount} payment for this order. If this is the right one, tell us here and the shop team will check it.`
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']

async function reply(input: {
  storeId: number
  conversationId: number
  to: string
  message: string
}): Promise<void> {
  await sendAutoReplyWhatsAppText({
    storeId: input.storeId,
    conversationId: input.conversationId,
    customerWaNumber: input.to,
    message: input.message,
  })
}

async function save(storeId: number, conversationId: number, checkout: PendingCheckout): Promise<void> {
  await saveWhatsAppPendingCheckout({ storeId, conversationId, checkout })
}

async function clear(storeId: number, conversationId: number): Promise<void> {
  await clearWhatsAppPendingCheckout({ storeId, conversationId })
}

/** The first item, with the total of everything in the checkout. Null when any item cannot be sold. */
async function loadOffer(store: Store, checkout: PendingCheckout): Promise<Offer | null> {
  const [first, ...more] = await Promise.all(checkoutItems(checkout).map((item) => loadItemOffer(store, item)))
  if (!first) return null
  let total = first.total
  for (const offer of more) {
    if (!offer || requiresCustomerPhotos(offer.product)) return null
    total += offer.total
  }
  return { ...first, total }
}

async function loadItemOffer(store: Store, item: CheckoutItem): Promise<Offer | null> {
  const product = await findProductById(item.product_id)
  if (!product || product.store_id !== store.id || !product.is_active || product.status !== 'active') {
    return null
  }

  const grouped = await findVariantsByProductIds([product.id])
  const sellable = (grouped.get(product.id) ?? []).filter((variant) => isVariantSellable(product, variant))
  let variant: ProductVariant | null = null
  if (item.variant_id) {
    variant = sellable.find((row) => row.id === item.variant_id) ?? null
    if (!variant) return null
  } else if (sellable.length > 0) {
    return null
  } else if (!isSimpleProductSellable(product)) {
    return null
  }

  return {
    product,
    sellable,
    variant,
    total: variantSellingPrice(product.base_price, variant) * item.quantity,
    url: productUrl(store, product, variant?.id ?? null),
  }
}

export async function sendPaymentRequest(input: {
  store: Store
  conversationId: number
  to: string
  total: number
  /** Item and address lines, so the customer can check them before paying. */
  details?: string
}): Promise<void> {
  const methods = toPublicPaymentMethods(parseStoredPaymentConfig(input.store.payment_config))
  const amount = formatMoney(input.total, input.store.currency)
  const vpa = methods.upi.vpa?.trim() || 'the shop UPI id'
  const message = [
    input.details,
    // On its own line, so the UPI id can be copied.
    `Pay ${amount} to:\n${vpa}\n\nAfter you pay, send the payment success screenshot here.`,
  ]
    .filter(Boolean)
    .join('\n\n')
  const qr = methods.upi.qr_image_url?.trim()
  // A photo caption has a length limit; a long order goes as text above the QR.
  const tooLong = message.length > MAX_CAPTION
  if (!qr || tooLong) {
    await reply({
      storeId: input.store.id,
      conversationId: input.conversationId,
      to: input.to,
      message,
    })
    if (!qr) return
  }

  try {
    await sendAutoReplyWhatsAppImage({
      storeId: input.store.id,
      conversationId: input.conversationId,
      customerWaNumber: input.to,
      imageUrl: qr,
      caption: tooLong ? `Pay ${amount}` : message,
    })
  } catch (err) {
    console.error('[inbox-ai] checkout QR send failed', err)
    if (tooLong) return
    await reply({
      storeId: input.store.id,
      conversationId: input.conversationId,
      to: input.to,
      message,
    })
  }
}

/** Size in this message, else the latest size the customer named this visit. */
function latestAskedSize(text: string, recentMessages: ConversationHistoryLine[]): string | null {
  const now = extractAskedSize(text)
  if (now) return now
  for (let i = recentMessages.length - 1; i >= 0; i -= 1) {
    const line = recentMessages[i]
    if (line.role !== 'customer') continue
    const size = extractAskedSize(line.text)
    if (size) return size
  }
  return null
}

async function beginCheckout(input: {
  store: Store
  conversation: WhatsAppConversation
  text: string
  recentMessages: ConversationHistoryLine[]
  payHere?: boolean
  quantity?: number
}): Promise<boolean> {
  const shown = lastCheckoutProduct(input.recentMessages)
  if (!shown) return false

  const product = await findProductById(shown.productId)
  if (!product || product.store_id !== input.store.id || !product.is_active || product.status !== 'active') {
    return false
  }

  const grouped = await findVariantsByProductIds([product.id])
  const sellable = (grouped.get(product.id) ?? []).filter((variant) => isVariantSellable(product, variant))
  if (sellable.length === 0 && !isSimpleProductSellable(product)) return false

  const quantity = input.quantity ?? buyQuantity(input.text)
  const fromUrl = shown.variantId ? sellable.find((variant) => variant.id === shown.variantId) ?? null : null
  const chosenSize = latestAskedSize(input.text, input.recentMessages)
  const fromSize = chosenSize ? variantForSize(sellable, fromUrl, chosenSize) : null
  const fromText = matchCheckoutVariant(sellable, input.text)
  const variant = fromSize ?? fromUrl ?? (sellable.length === 1 ? sellable[0] : fromText)
  if (sellable.length > 0 && !variant) {
    const checkout: PendingCheckout = {
      status: 'need_variant',
      product_id: product.id,
      variant_id: null,
      quantity,
      title: product.name,
      address: null,
      created_at: new Date().toISOString(),
    }
    await save(input.store.id, input.conversation.id, checkout)
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: `Which one do you want for ${product.name}? ${sellable.map((row) => row.name).filter(Boolean).join(', ')}`,
    })
    return true
  }

  const checkout: PendingCheckout = {
    status: 'choosing',
    product_id: product.id,
    variant_id: variant?.id ?? null,
    quantity,
    title: variant ? `${product.name} — ${variant.name}` : product.name,
    address: null,
    created_at: new Date().toISOString(),
  }
  const url = productUrl(input.store, product, variant?.id ?? null)
  if (requiresCustomerPhotos(product)) {
    await payOnWebsite({
      store: input.store,
      conversation: input.conversation,
      url,
      message: frameWebsiteMessage(url),
    })
    return true
  }
  if (checkoutChoice(input.text) === 'website') {
    await payOnWebsite({ store: input.store, conversation: input.conversation, url })
    return true
  }
  if (input.payHere) {
    await beginPayHere({
      store: input.store,
      conversation: input.conversation,
      checkout,
      url,
    })
    return true
  }
  await save(input.store.id, input.conversation.id, checkout)
  await reply({
    storeId: input.store.id,
    conversationId: input.conversation.id,
    to: input.conversation.customer_wa_number,
    message: choiceMessage(checkout.title),
  })
  return true
}

export async function startWhatsAppBookCheckout(input: {
  store: Store
  conversation: WhatsAppConversation
  text: string
  recentMessages: ConversationHistoryLine[]
  payHere: boolean
  quantity: number
}): Promise<boolean> {
  return beginCheckout(input)
}

async function continueVariant(input: {
  store: Store
  conversation: WhatsAppConversation
  checkout: PendingCheckout
  text: string
}): Promise<boolean> {
  const product = await findProductById(input.checkout.product_id)
  if (!product || product.store_id !== input.store.id || !product.is_active || product.status !== 'active') {
    await clear(input.store.id, input.conversation.id)
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: 'That item is not available to order right now.',
    })
    return true
  }

  const grouped = await findVariantsByProductIds([product.id])
  const sellable = (grouped.get(product.id) ?? []).filter((variant) => isVariantSellable(product, variant))
  if (sellable.length === 0) {
    await clear(input.store.id, input.conversation.id)
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: 'That item is not available to order right now.',
    })
    return true
  }
  const matched = matchCheckoutVariant(sellable, input.text)
  if (!matched) {
    if (isProductQuestion(input.text, [])) {
      await clear(input.store.id, input.conversation.id)
      return false
    }
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: `Which one do you want for ${product.name}? ${sellable.map((row) => row.name).filter(Boolean).join(', ')}`,
    })
    return true
  }

  const checkout: PendingCheckout = {
    ...input.checkout,
    status: 'choosing',
    variant_id: matched.id,
    title: `${product.name} — ${matched.name}`,
  }
  if (requiresCustomerPhotos(product)) {
    const url = productUrl(input.store, product, matched.id)
    await payOnWebsite({
      store: input.store,
      conversation: input.conversation,
      url,
      message: frameWebsiteMessage(url),
    })
    return true
  }
  await save(input.store.id, input.conversation.id, checkout)
  await reply({
    storeId: input.store.id,
    conversationId: input.conversation.id,
    to: input.conversation.customer_wa_number,
    message: choiceMessage(checkout.title),
  })
  return true
}

async function payOnWebsite(input: {
  store: Store
  conversation: WhatsAppConversation
  url: string
  message?: string
}): Promise<void> {
  await clear(input.store.id, input.conversation.id)
  await reply({
    storeId: input.store.id,
    conversationId: input.conversation.id,
    to: input.conversation.customer_wa_number,
    message: input.message ?? `Buy it here:\n${input.url}`,
  })
}

async function beginPayHere(input: {
  store: Store
  conversation: WhatsAppConversation
  checkout: PendingCheckout
  url: string
}): Promise<void> {
  const methods = toPublicPaymentMethods(parseStoredPaymentConfig(input.store.payment_config))
  if (!methods.upi.enabled || !methods.upi.vpa) {
    await payOnWebsite(input)
    return
  }

  await save(input.store.id, input.conversation.id, { ...input.checkout, status: 'need_address' })
  await reply({
    storeId: input.store.id,
    conversationId: input.conversation.id,
    to: input.conversation.customer_wa_number,
    message: addressAskMessage(),
  })
}

async function continueAddress(input: {
  store: Store
  conversation: WhatsAppConversation
  checkout: PendingCheckout
  text: string
  total: number
}): Promise<boolean> {
  if (isProductQuestion(input.text)) {
    await clear(input.store.id, input.conversation.id)
    return false
  }

  const phone = input.conversation.customer_wa_number
  const previous = input.checkout.address
  const previousMissing = previous ? missingAddressFields(previous) : []
  // A one-word reply could be a product name, so only a bare PIN skips the model's check.
  const skipLlm =
    Boolean(parseCommaAddress(input.text)) ||
    isAddressAlreadySaid(input.text) ||
    (previousMissing.length === 1 &&
      previousMissing[0] === 'PIN' &&
      /^\d{6}$/.test(input.text.replace(/\s+/g, '')) &&
      Boolean(previous && fillSingleMissingField(previous, input.text, previousMissing)))

  let llmRaw: Record<string, unknown> | undefined
  if (!skipLlm) {
    try {
      llmRaw = (await completeJson<Record<string, unknown>>(ADDRESS_PROMPT, input.text)) ?? undefined
    } catch (err) {
      console.error('[inbox-ai] checkout address parse failed', err)
    }
    if (checkoutTurnKind(llmRaw) === 'other') {
      await clear(input.store.id, input.conversation.id)
      return false
    }
  }
  const result = nextAddressDraft({
    text: input.text,
    previous,
    phone,
    previousMissing,
    llmRaw,
  })

  if (!result.ok) {
    const missing = result.missing
    await save(input.store.id, input.conversation.id, {
      ...input.checkout,
      status: 'need_address',
      address: result.draft,
    })
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: phone,
      message: missing.length ? addressMissingMessage(missing) : addressAskMessage(),
    })
    return true
  }

  const checkout: PendingCheckout = {
    ...input.checkout,
    status: 'awaiting_proof',
    address: result.address,
  }
  await save(input.store.id, input.conversation.id, checkout)
  await sendPaymentRequest({
    store: input.store,
    conversationId: input.conversation.id,
    to: phone,
    total: input.total,
  })
  return true
}

function proofImageMime(buffer: Buffer, header: string): string | null {
  const lower = header.toLowerCase()
  if (lower.includes('png')) return 'image/png'
  if (lower.includes('webp')) return 'image/webp'
  if (lower.includes('gif')) return 'image/gif'
  if (lower.includes('jpeg') || lower.includes('jpg')) return 'image/jpeg'
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer[1] === 0x50) return 'image/png'
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8) return 'image/jpeg'
  if (
    buffer.length >= 12 &&
    buffer.toString('ascii', 0, 4) === 'RIFF' &&
    buffer.toString('ascii', 8, 12) === 'WEBP'
  ) {
    return 'image/webp'
  }
  if (buffer.length >= 6 && buffer.toString('ascii', 0, 3) === 'GIF') return 'image/gif'
  return null
}

export async function handleWhatsAppCheckoutText(input: {
  store: Store
  conversation: WhatsAppConversation
  text: string
  recentMessages: ConversationHistoryLine[]
}): Promise<boolean> {
  const recentMessages = filterSessionHistory(input.recentMessages)
  let checkout = parsePendingCheckout(input.conversation.pending_checkout)
  if (checkout && isCheckoutExpired(checkout)) {
    await clear(input.store.id, input.conversation.id)
    checkout = null
  }

  if (!checkout) return false

  if (checkout.status !== 'creating' && orderConfirmedAfter(recentMessages, checkout.created_at)) {
    await clear(input.store.id, input.conversation.id)
    return false
  }

  if (checkout.status === 'creating') {
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: 'The order is being placed. Please wait a moment.',
    })
    return true
  }

  if (checkout.status === 'need_variant') {
    return continueVariant({
      store: input.store,
      conversation: input.conversation,
      checkout,
      text: input.text,
    })
  }

  const offer = await loadOffer(input.store, checkout)
  if (!offer) {
    await clear(input.store.id, input.conversation.id)
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: 'That item is not available to order right now.',
    })
    return true
  }

  if (requiresCustomerPhotos(offer.product)) {
    await payOnWebsite({
      store: input.store,
      conversation: input.conversation,
      url: offer.url,
      message: frameWebsiteMessage(offer.url),
    })
    return true
  }

  if (checkout.status === 'choosing') {
    const choice = checkoutChoice(input.text)
    if (choice === 'website') {
      await payOnWebsite({ store: input.store, conversation: input.conversation, url: offer.url })
      return true
    }
    if (choice === 'pay_here') {
      await beginPayHere({
        store: input.store,
        conversation: input.conversation,
        checkout,
        url: offer.url,
      })
      return true
    }
    if (isProductQuestion(input.text, recentMessages)) {
      await clear(input.store.id, input.conversation.id)
      return false
    }
    if (!isBuyPhrase(input.text)) {
      let raw: Record<string, unknown> | null = null
      try {
        raw = await completeJson<Record<string, unknown>>(CHOICE_PROMPT, input.text)
      } catch (err) {
        console.error('[inbox-ai] checkout choice classify failed', err)
      }
      if (checkoutTurnKind(raw) === 'other') {
        await clear(input.store.id, input.conversation.id)
        return false
      }
    }
    await reply({
      storeId: input.store.id,
      conversationId: input.conversation.id,
      to: input.conversation.customer_wa_number,
      message: choiceMessage(checkout.title),
    })
    return true
  }

  if (checkout.status === 'need_address') {
    return continueAddress({
      store: input.store,
      conversation: input.conversation,
      checkout,
      text: input.text,
      total: offer.total,
    })
  }

  if (isProductQuestion(input.text, recentMessages)) {
    await clear(input.store.id, input.conversation.id)
    return false
  }

  await reply({
    storeId: input.store.id,
    conversationId: input.conversation.id,
    to: input.conversation.customer_wa_number,
    message: proofMessage(formatMoney(offer.total, input.store.currency)),
  })
  return true
}

/** They may already have paid, so a person has to take over. */
async function handOverUnavailable(store: Store, conversation: WhatsAppConversation): Promise<void> {
  await reply({
    storeId: store.id,
    conversationId: conversation.id,
    to: conversation.customer_wa_number,
    message:
      'Something in your order is not available any more, so the order is not placed. The shop team will contact you here. If you have already paid, they will sort that out with you.',
  })
  try {
    await markStaffWaiting({ channel: 'whatsapp', storeId: store.id, conversationId: conversation.id })
    await notifyWhatsAppChat({
      storeId: store.id,
      storeSlug: store.slug,
      conversationId: conversation.id,
      preview: 'Sent a payment screenshot, but an item is no longer available',
      senderLabel: conversation.customer_name?.trim() || conversation.customer_wa_number,
      customerPhone: conversation.customer_wa_number,
      title: 'Customer waiting',
    })
  } catch (err) {
    console.error('[inbox-ai] could not alert the shop', err)
  }
}

/** Returns true when the photo was handled as payment proof. */
export async function handleWhatsAppCheckoutImage(input: {
  storeId: number
  conversationId: number
  mediaId: string
}): Promise<boolean> {
  const store = await storeRepository.findStoreById(input.storeId)
  if (!store || !hasAiAccess(store) || !store.ai_auto_reply_enabled) return false

  const conversation = await whatsappChatRepository.findConversationById({
    storeId: input.storeId,
    conversationId: input.conversationId,
  })
  if (!conversation || conversation.reply_mode === 'manual') return false

  const checkout = parsePendingCheckout(conversation.pending_checkout)
  if (!checkout) return false
  if (isCheckoutExpired(checkout)) {
    await clear(store.id, conversation.id)
    return false
  }

  const offer = await loadOffer(store, checkout)
  if (offer && requiresCustomerPhotos(offer.product)) {
    await clear(store.id, conversation.id)
    await reply({
      storeId: store.id,
      conversationId: conversation.id,
      to: conversation.customer_wa_number,
      message: frameWebsiteMessage(offer.url),
    })
    return true
  }
  if (checkout.status !== 'awaiting_proof') return false
  if (!offer || !checkout.address) {
    await clear(store.id, conversation.id)
    await handOverUnavailable(store, conversation)
    return true
  }

  const amountLabel = formatMoney(offer.total, store.currency)
  let claimed = false
  let placed = false
  try {
    const downloaded = await downloadWhatsAppMedia({ storeId: store.id, mediaId: input.mediaId })
    const mimeType = proofImageMime(downloaded.buffer, downloaded.mimeType)
    if (!mimeType) {
      await reply({
        storeId: store.id,
        conversationId: conversation.id,
        to: conversation.customer_wa_number,
        message: proofMessage(amountLabel),
      })
      return true
    }
    const shot = await readPaymentScreenshot(downloaded.buffer, mimeType)
    const decision = readImageDecision({
      checkout,
      nowMs: Date.now(),
      isPaymentSuccess: shot?.isPaymentSuccess ?? false,
      amount: shot?.amount ?? null,
      catalogTotal: offer.total,
      paidOn: shot?.paidOn ?? null,
      timeZone: store.timezone,
    })
    if (decision !== 'create') {
      await reply({
        storeId: store.id,
        conversationId: conversation.id,
        to: conversation.customer_wa_number,
        message: decision === 'old_payment' && shot?.paidOn ? oldPaymentMessage(shot.paidOn, amountLabel) : proofMessage(amountLabel),
      })
      return true
    }

    const next = nextCheckoutClaim(checkout)
    if (!next) return true
    const won = await claimWhatsAppPendingCheckout({
      storeId: store.id,
      conversationId: conversation.id,
      checkout: next,
    })
    if (!won) return true
    claimed = true

    let orderNumber = ''
    let confirmSent = false
    try {
      const proofUrl = await uploadPaymentProof(store.id, {
        buffer: downloaded.buffer,
        mimetype: mimeType,
      })
      assertPaymentProofUrlForStore(proofUrl, store.id)
      const order = await createOrder(store.id, store.currency, {
        whatsapp_number: conversation.customer_wa_number,
        name: checkout.address.name,
        items: checkoutItems(checkout).map((item) => ({
          product_id: item.product_id,
          quantity: item.quantity,
          ...(item.variant_id ? { variant_id: item.variant_id } : {}),
        })),
        payment_method: 'upi',
        payment_proof_url: proofUrl,
        shipping_address: checkout.address,
        conversation_id: conversation.id,
        source: 'whatsapp',
        chat_checkout: true,
      })
      orderNumber = order.order.order_number
      placed = true
      const saved = await findOrderById(order.order.id).catch(() => null)
      confirmSent = saved ? orderWhatsAppConfirmSentAt(saved) !== null : false
    } catch (err) {
      console.error('[inbox-ai] whatsapp checkout order failed', err)
      const code = err instanceof AppError ? err.code : undefined
      if (code && UNAVAILABLE_CODES.has(code)) {
        await clear(store.id, conversation.id)
        claimed = false
        await handOverUnavailable(store, conversation)
        return true
      }
      await save(store.id, conversation.id, { ...checkout, status: 'awaiting_proof' })
      claimed = false
      await reply({
        storeId: store.id,
        conversationId: conversation.id,
        to: conversation.customer_wa_number,
        message: 'I could not place the order. Please send the payment screenshot again.',
      })
      return true
    }

    try {
      await clear(store.id, conversation.id)
    } catch (err) {
      console.error('[inbox-ai] whatsapp checkout clear failed after order', err)
    }
    await reply({
      storeId: store.id,
      conversationId: conversation.id,
      to: conversation.customer_wa_number,
      // The shop's own confirmation, with the number and items, usually went out just now.
      message: confirmSent
        ? 'The shop will check your payment and update you here.'
        : `Order ${orderNumber} is placed. The shop will confirm the payment.`,
    })
  } catch (err) {
    console.error('[inbox-ai] whatsapp checkout image failed', err)
    if (claimed && !placed) {
      try {
        await save(store.id, conversation.id, { ...checkout, status: 'awaiting_proof' })
      } catch (restoreErr) {
        console.error('[inbox-ai] whatsapp checkout restore failed', restoreErr)
      }
    }
    if (placed) return true
    await reply({
      storeId: store.id,
      conversationId: conversation.id,
      to: conversation.customer_wa_number,
      message: proofMessage(amountLabel),
    })
  }
  return true
}
