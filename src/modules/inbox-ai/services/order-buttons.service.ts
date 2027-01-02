import { formatMoney } from '../../../shared/utils/storefront.js'
import { storefrontShippingAddressSchema } from '../../../shared/validations/shipping-address.validation.js'
import { findLastChatAddress } from '../../orders/repositories/order.repository.js'
import { parseStoredPaymentConfig } from '../../payments/lib/payment-config.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import { findVariantsByProductIds } from '../../products/repositories/product-variant.repository.js'
import { findProductById } from '../../products/repositories/product.repository.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import {
  effectiveProductStockQty,
  effectiveVariantStockQty,
  isSimpleProductSellable,
  isVariantSellable,
  shouldValidateProductStock,
  shouldValidateVariantStock,
} from '../../products/utils/product-inventory.js'
import type { Store } from '../../stores/types/store.types.js'
import type { WhatsAppConversation } from '../../whatsapp/types/whatsapp-chat.types.js'
import { applyChatSrcToUrl } from '../lib/chat-src.js'
import {
  ADDRESS_BUTTONS,
  asButtonsOrList,
  buyId,
  nextOptionChoice,
  optionsId,
  orderTexts,
  parseOrderTap,
  type OrderTexts,
  paymentButtons,
  type ChatButton,
} from '../lib/order-buttons.js'
import { chatPayments, settleCheckout } from '../lib/settle-checkout.js'
import {
  MAX_CHECKOUT_ITEMS,
  checkoutItems,
  isCheckoutExpired,
  parsePendingCheckout,
  type CheckoutItem,
  type PendingCheckout,
  type PendingCheckoutAddress,
} from '../pending-checkout.js'
import { changeWhatsAppPendingCheckout } from '../repositories/conversation-ai.repository.js'
import { sendCategory, sendMenu } from './browse-buttons.service.js'
import { getMatchImageUrl, getStoreHomeUrl, toMatch, type CatalogMatch } from './catalog-search.service.js'
import { fetchRecentConversationHistory } from './conversation-history.service.js'
import { sendAutoReplyWhatsAppImage, sendAutoReplyWhatsAppText } from './send-auto-reply-whatsapp.service.js'
import { orderDetails, sendCodSummary, sendPaymentRequest } from './whatsapp-chat-checkout.service.js'

/** Name, address, city, district, state and PIN. */
const ADDRESS_FIELDS = 6

export type Chat = { store: Store; conversation: WhatsAppConversation }

/** The address of this chat's last order. Only orders placed in this same chat count. */
export async function lastChatAddress(chat: {
  storeId: number
  conversationId: number
}): Promise<PendingCheckoutAddress | null> {
  const parsed = storefrontShippingAddressSchema.safeParse(await findLastChatAddress(chat))
  return parsed.success ? (parsed.data as PendingCheckoutAddress) : null
}

export const addressLine = (address: PendingCheckoutAddress) =>
  [address.name, address.address, address.city, address.district, address.state, address.postcode]
    .filter((part, index, all) => part && all.indexOf(part) === index)
    .join(', ')

export const sendTo = ({ store, conversation }: Chat) => ({
  storeId: store.id,
  conversationId: conversation.id,
  customerWaNumber: conversation.customer_wa_number,
})

const sellableOf = (product: Product, variants: ProductVariant[]) =>
  variants.filter((variant) => variant.is_active && isVariantSellable(product, variant))

/**
 * A product photo with buttons to order it. Without a chosen option the buttons are the options.
 * `alone` is false when several products go out together, so each keeps its options behind one button.
 */
export async function sendProductWithButtons(
  chat: Chat & { card: CatalogMatch; caption: string; alone: boolean; texts: OrderTexts }
): Promise<void> {
  const { store, card, alone, texts } = chat
  const { product } = card
  const productId = Number(product.id)
  const money = (amount: number) => formatMoney(amount, store.currency)
  const sellable = sellableOf(product, card.activeVariants ?? [])
  const orderThis = (variantId: number | null): ChatButton => ({ id: buyId(productId, variantId), title: texts.order })

  let caption = chat.caption
  let buttons: ChatButton[] | undefined
  let after: (() => Promise<void>) | null = null
  if (card.variant) {
    buttons = [
      orderThis(Number(card.variant.id)),
      ...(sellable.length > 1 ? [{ id: optionsId(productId), title: texts.otherOptions }] : []),
    ]
  } else if (sellable.length === 0) {
    buttons = [orderThis(null)]
  } else {
    const choice = nextOptionChoice(product, sellable, money)
    const ask = choice.kind === 'pick' ? asButtonsOrList(choice.rows, choice.what) : null
    if (choice.kind === 'one') buttons = [orderThis(Number(choice.variant.id))]
    else if (choice.kind === 'pick' && ask && 'buttons' in ask) {
      buttons = ask.buttons
      caption = `${caption}\n\n${texts.pick(choice.what)}`
    } else if (!alone) buttons = [{ id: optionsId(productId), title: texts.chooseOptions }]
    else after = () => sendOptions(chat, product, sellable, { variant: null, fixed: 0 }, texts)
  }

  const target = {
    ...sendTo(chat),
    shown: { productId, variantId: card.variant ? Number(card.variant.id) : null, title: product.name },
  }
  const imageUrl = getMatchImageUrl(card)
  let delivered = false
  if (imageUrl) {
    try {
      await sendAutoReplyWhatsAppImage({ ...target, imageUrl, caption: caption.slice(0, 1000), buttons })
      delivered = true
    } catch (err) {
      console.error('[order-buttons] photo failed:', err instanceof Error ? err.message : err)
    }
  }
  if (!delivered) await sendAutoReplyWhatsAppText({ ...target, message: caption.slice(0, 1000), buttons })
  await after?.()
}

async function sendOptions(
  chat: Chat,
  product: Product,
  sellable: ProductVariant[],
  chosen: { variant: ProductVariant | null; fixed: number },
  texts: OrderTexts,
  note = ''
): Promise<void> {
  const choice = nextOptionChoice(product, sellable, (amount) => formatMoney(amount, chat.store.currency), chosen)
  const say = (message: string, extra = {}) => sendAutoReplyWhatsAppText({ ...sendTo(chat), message, ...extra })
  if (choice.kind === 'none') {
    // What they picked first has sold out since; start again with what is left.
    if (chosen.fixed > 0 && sellable.length > 0) {
      return sendOptions(chat, product, sellable, { variant: null, fixed: 0 }, texts, note)
    }
    return say(note || texts.gone)
  }
  if (choice.kind === 'one') {
    const price = formatMoney(variantSellingPrice(product.base_price, choice.variant), chat.store.currency)
    return say([note, `${product.name} — ${choice.variant.name}\n${price}`].filter(Boolean).join('\n\n'), {
      buttons: [{ id: buyId(Number(product.id), Number(choice.variant.id)), title: texts.order }],
    })
  }
  const message = [note, `${product.name}\n${texts.pick(choice.what)}`, choice.more ? texts.orType : ''].filter(Boolean).join('\n\n')
  return say(message, asButtonsOrList(choice.rows, choice.what))
}

type Priced = CheckoutItem & { price: number }

/** Every item with its price now, or the title of one that cannot be sold any more. */
async function priceItems(store: Store, items: CheckoutItem[]): Promise<Priced[] | { gone: string }> {
  const rows: Priced[] = []
  for (const item of items) {
    const found = await loadProduct(store, item.product_id)
    const variant = item.variant_id ? found?.sellable.find((row) => Number(row.id) === item.variant_id) : null
    const simple = found && !item.variant_id && !found.hasVariants && isSimpleProductSellable(found.product)
    if (!found || (!variant && !simple)) return { gone: item.title }
    rows.push({ ...item, price: variantSellingPrice(found.product.base_price, variant ?? null) * item.quantity })
  }
  return rows
}

async function loadProduct(store: Store, productId: number) {
  const product = await findProductById(productId)
  if (!product || product.store_id !== store.id || !product.is_active || product.status !== 'active') return null
  const variants = ((await findVariantsByProductIds([product.id])).get(product.id) ?? []).filter((row) => row.is_active)
  return { product, variants, hasVariants: variants.length > 0, sellable: sellableOf(product, variants) }
}

/** Saves the order as it is now and sends the one thing that is still needed. */
async function goOn(
  chat: Chat,
  next: PendingCheckout,
  before: PendingCheckout | null,
  texts: OrderTexts
): Promise<void> {
  const { store, conversation } = chat
  const to = sendTo(chat)
  const say = (message: string, buttons?: ChatButton[]) => sendAutoReplyWhatsAppText({ ...to, message, buttons })
  const scope = { storeId: store.id, conversationId: conversation.id }

  const items = await priceItems(store, checkoutItems(next))
  if (!Array.isArray(items)) {
    await changeWhatsAppPendingCheckout({ ...scope, checkout: null })
    return say(texts.soldOut(items.gone))
  }
  const total = items.reduce((sum, item) => sum + item.price, 0)
  const config = parseStoredPaymentConfig(store.payment_config)
  const limit = texts.codLimit(formatMoney(config.cod?.chat_max_amount ?? 0, store.currency))
  const settled = settleCheckout({ config, next, before, total, phone: conversation.customer_wa_number })
  if (!settled) return say(`${config.cod?.chat_max_amount ? `${limit}\n\n` : ''}${texts.website(getStoreHomeUrl(store))}`)

  const { ready, missing, method, codRefused } = settled
  if (!(await changeWhatsAppPendingCheckout({ ...scope, checkout: ready }))) return say(texts.placing)
  const details = (withAddress: boolean) =>
    orderDetails({ checkout: withAddress ? ready : { address: null }, total, items }, store.currency)

  if (!method) {
    const note = codRefused ? limit : ''
    return say([note, details(false), texts.pay].filter(Boolean).join('\n\n'), paymentButtons(chatPayments(config, total)))
  }
  if (missing.length > 0) {
    if (ready.address && missing.length < ADDRESS_FIELDS) return say(texts.missing(missing.join(', ')))
    const last = await lastChatAddress(scope)
    return last ? say(`${texts.sameAddress}\n\n${addressLine(last)}`, ADDRESS_BUTTONS) : say(texts.address)
  }
  const request = { store, conversationId: conversation.id, to: conversation.customer_wa_number, total, details: details(true) }
  if (ready.confirm_id) return sendCodSummary({ ...request, confirmId: ready.confirm_id })
  return sendPaymentRequest(request)
}

/** One tap moves the order one step. Price, stock and payment settings are checked again every time. */
export async function handleOrderTap(chat: Chat & { button: string }): Promise<void> {
  const tap = parseOrderTap(chat.button)
  if (!tap) return
  const { store, conversation } = chat
  const scope = { storeId: store.id, conversationId: conversation.id }
  const history = await fetchRecentConversationHistory({ channel: 'whatsapp', ...scope })
  const typed = history.filter((line) => line.role === 'customer' && !line.button && (!line.media || line.voice))
  const texts = orderTexts(typed.map((line) => line.text).reverse())
  const say = (message: string) => sendAutoReplyWhatsAppText({ ...sendTo(chat), message })

  const saved = parsePendingCheckout(conversation.pending_checkout)
  if (saved?.status === 'creating') return say(texts.placing)
  const classic = saved?.status === 'choosing' || saved?.status === 'need_variant'
  const open = saved && !classic && !isCheckoutExpired(saved) ? saved : null

  if (tap.kind === 'menu') {
    if (!(await sendMenu(chat, texts.browse, texts, tap.page))) await say(texts.gone)
    return
  }
  if (tap.kind === 'category') return sendCategory(chat, tap.category, tap.page, texts)

  if (tap.kind === 'pay' || tap.kind === 'address') {
    if (!open) return say(texts.closed)
    if (tap.kind === 'pay') return goOn(chat, { ...open, pay: tap.method }, open, texts)
    const address = tap.same ? await lastChatAddress(scope) : null
    if (address) return goOn(chat, { ...open, address }, open, texts)
    await changeWhatsAppPendingCheckout({
      ...scope,
      checkout: { ...withoutSummary(open), status: 'need_address', address: null },
    })
    return say(texts.address)
  }

  const found = await loadProduct(store, tap.productId)
  if (!found) return say(texts.gone)
  const { product, variants, sellable, hasVariants } = found
  const chosen = variants.find((row) => Number(row.id) === tap.variantId) ?? null
  const title = chosen ? `${product.name} — ${chosen.name}` : product.name
  if (hasVariants ? sellable.length === 0 : !isSimpleProductSellable(product)) return say(texts.soldOut(product.name))
  if (tap.kind === 'options') {
    return sendOptions(chat, product, sellable, { variant: chosen, fixed: chosen ? tap.fixed : 0 }, texts)
  }
  if (hasVariants && !sellable.some((row) => Number(row.id) === tap.variantId)) {
    return sendOptions(chat, product, sellable, { variant: null, fixed: 0 }, texts, chosen ? texts.soldOut(title) : '')
  }

  const pays = chatPayments(parseStoredPaymentConfig(store.payment_config))
  if ((product.customer_photo_count ?? 0) > 0 || (!pays.upi && !pays.cod)) {
    const { url } = toMatch(store.slug, product, chosen, 100, variants, null, getStoreHomeUrl(store))
    return say(texts.website(applyChatSrcToUrl(url, 'whatsapp', conversation.id)))
  }

  const list = open ? checkoutItems(open) : []
  const same = list.find((item) => item.product_id === tap.productId && item.variant_id === tap.variantId)
  const others = list.filter((item) => item.product_id === tap.productId && item !== same)
  const counted = chosen ? shouldValidateVariantStock(product, chosen) : shouldValidateProductStock(product)
  const left = !counted ? Infinity : chosen ? effectiveVariantStockQty(product, chosen) : effectiveProductStockQty(product)
  const item: CheckoutItem = {
    product_id: tap.productId,
    variant_id: tap.variantId,
    quantity: Math.min(same?.quantity ?? 1, Math.max(1, left)),
    title,
  }
  // Another size of the one piece they chose is a change of mind; another product is one more item.
  const items = same
    ? list.map((row) => (row === same ? item : row))
    : others.length === 1
      ? list.map((row) => (row === others[0] ? { ...item, quantity: Math.min(row.quantity, Math.max(1, left)) } : row))
      : [...list, item]
  if (items.length > MAX_CHECKOUT_ITEMS) return say(texts.tooMany)
  const [first, ...more] = items
  return goOn(
    chat,
    {
      status: 'need_address',
      ...first,
      ...(more.length > 0 ? { more_items: more } : {}),
      address: open?.address ?? null,
      ...(open?.pay ? { pay: open.pay } : {}),
      created_at: new Date().toISOString(),
    },
    open,
    texts
  )
}

function withoutSummary({ confirm_id: _id, confirm_total: _total, ...rest }: PendingCheckout): PendingCheckout {
  return rest
}
