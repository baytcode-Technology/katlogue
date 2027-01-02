import { formatMoney } from '../../../shared/utils/storefront.js'
import { storefrontShippingAddressSchema } from '../../../shared/validations/shipping-address.validation.js'
import { findLastChatOrder } from '../../orders/repositories/order.repository.js'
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
import { bestPhoto, photoOfVariant, photoOption, valueOf } from '../lib/option-photos.js'
import {
  ADDRESS_BUTTONS,
  CHANGE,
  asButtonsOrList,
  buyId,
  clip,
  nextOptionChoice,
  optionsId,
  orderTexts,
  parseOrderTap,
  type OrderTexts,
  paymentButtons,
  priceLabel,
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
import { photoWorks, sendCategory, sendMenu } from './browse-buttons.service.js'
import { getStoreHomeUrl, toMatch, type CatalogMatch } from './catalog-search.service.js'
import { fetchRecentConversationHistory, photosSeen } from './conversation-history.service.js'
import { sendAutoReplyWhatsAppImage, sendAutoReplyWhatsAppText } from './send-auto-reply-whatsapp.service.js'
import { orderDetails, sendCodSummary, sendPaymentRequest } from './whatsapp-chat-checkout.service.js'

/** Name, address, city, district, state and PIN. */
const ADDRESS_FIELDS = 6
const NEW_ADDRESS_BUTTON = ADDRESS_BUTTONS[1]
/** WhatsApp takes ten swipe cards, and ten rows in a list. */
const MAX_CARDS = 10

export type Chat = { store: Store; conversation: WhatsAppConversation }

type LastOrder = { address: PendingCheckoutAddress; cod: boolean }

/** This chat's last order. Only orders placed in this same chat count. */
async function lastChatOrder(chat: { storeId: number; conversationId: number }): Promise<LastOrder | null> {
  const last = await findLastChatOrder(chat)
  const parsed = storefrontShippingAddressSchema.safeParse(last?.shippingAddress)
  return parsed.success ? { address: parsed.data as PendingCheckoutAddress, cod: last?.provider === 'manual' } : null
}

export const lastChatAddress = async (chat: { storeId: number; conversationId: number }) =>
  (await lastChatOrder(chat))?.address ?? null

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

type Shown = NonNullable<Parameters<typeof sendAutoReplyWhatsAppText>[0]['shown']>

/** A photo with text and buttons under it. Text alone when there is no photo, or it cannot be sent. */
export async function sendPhotoOrText(
  chat: Chat,
  input: { photo: string | null; message: string; shown: Omit<Shown, 'photo'>; buttons?: ChatButton[] }
): Promise<void> {
  const target = { ...sendTo(chat), buttons: input.buttons }
  const text = input.message.slice(0, 1000)
  if (input.photo) {
    try {
      await sendAutoReplyWhatsAppImage({ ...target, imageUrl: input.photo, caption: text, shown: { ...input.shown, photo: input.photo } })
      return
    } catch (err) {
      console.error('[order-buttons] photo failed:', err instanceof Error ? err.message : err)
    }
  }
  await sendAutoReplyWhatsAppText({ ...target, message: text, shown: input.shown })
}

/**
 * One photo card per colour, so nobody picks a colour they have not seen. False when the shop
 * has no two such photos that WhatsApp can show; nothing was sent then.
 */
export async function sendOptionPhotos(
  chat: Chat,
  product: Product,
  variants: ProductVariant[],
  message: string,
  texts: OrderTexts,
  footer = ''
): Promise<boolean> {
  const choice = nextOptionChoice(product, sellableOf(product, variants), (amount) => formatMoney(amount, chat.store.currency), undefined, {
    all: variants,
  })
  if (choice.kind !== 'photos') return false
  const works = await Promise.all(choice.rows.map((row) => (row.photo ? photoWorks(row.photo) : false)))
  const cards = choice.rows.filter((_, i) => works[i]).slice(0, MAX_CARDS)
  if (cards.length < 2) return false
  try {
    await sendAutoReplyWhatsAppText({
      ...sendTo(chat),
      message: [message, `${product.name}\n${texts.swipePick(choice.what)}`, footer].filter(Boolean).join('\n\n').slice(0, 1000),
      cards: cards.map((row) => ({
        photo: row.photo!,
        text: clip(`${clip(row.title, 60)}\n${row.description}`, 160),
        button: { id: row.id, title: texts.want },
      })),
      shownMany: cards.map((row) => ({
        productId: Number(product.id),
        variantId: row.only ? Number(row.variant.id) : null,
        title: `${product.name} — ${row.title}`,
        photo: row.photo,
      })),
    })
  } catch (err) {
    console.error('[order-buttons] colour cards failed:', err instanceof Error ? err.message : err)
    return false
  }
  const rest = choice.rows.filter((row) => !cards.includes(row)).slice(0, MAX_CARDS)
  if (rest.length > 0) {
    await sendAutoReplyWhatsAppText({
      ...sendTo(chat),
      message: texts.alsoIn,
      ...asButtonsOrList(rest.map(({ id, title, description }) => ({ id, title, description: description?.replace('\n', ' · ') })), choice.what),
    })
  }
  return true
}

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
  const variants = card.activeVariants ?? []
  const sellable = sellableOf(product, variants)
  const orderThis = (variantId: number | null): ChatButton => ({ id: buyId(productId, variantId), title: texts.order })
  if (alone && !card.variant && (await sendOptionPhotos(chat, product, variants, '', texts))) return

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
    const choice = nextOptionChoice(product, sellable, (amount) => formatMoney(amount, store.currency), undefined, { all: variants, photos: false })
    const ask = choice.kind === 'pick' ? asButtonsOrList(choice.rows, choice.what) : null
    if (choice.kind === 'one') {
      buttons = [orderThis(Number(choice.variant.id))]
      caption = `${caption}\n${choice.variant.name}`
    } else if (choice.kind === 'pick' && ask && 'buttons' in ask) {
      buttons = ask.buttons
      // WhatsApp may fold long text under a photo, so the question comes first.
      caption = `${texts.pick(choice.what)}\n\n${caption}`
    } else if (!alone) buttons = [{ id: optionsId(productId), title: texts.chooseOptions }]
    else if (choice.kind === 'pick' && ask) {
      const message = [texts.pick(choice.what), choice.more ? texts.orType : ''].filter(Boolean).join('\n\n')
      after = () => sendAutoReplyWhatsAppText({ ...sendTo(chat), message, ...ask })
    }
  }

  await sendPhotoOrText(chat, {
    photo: bestPhoto(product, variants, card.variant),
    message: caption,
    shown: { productId, variantId: card.variant ? Number(card.variant.id) : null, title: product.name },
    buttons,
  })
  await after?.()
}

/** The next thing to choose. Once a colour is chosen, its photo comes along with the sizes. */
async function sendOptions(
  chat: Chat,
  found: { product: Product; variants: ProductVariant[]; sellable: ProductVariant[] },
  chosen: { variant: ProductVariant | null; fixed: number },
  texts: OrderTexts,
  note = ''
): Promise<void> {
  const { product, variants, sellable } = found
  const productId = Number(product.id)
  const money = (amount: number) => formatMoney(amount, chat.store.currency)
  const say = (message: string, extra = {}) => sendAutoReplyWhatsAppText({ ...sendTo(chat), message, ...extra })
  if (!chosen.variant && (await sendOptionPhotos(chat, product, variants, note, texts))) return

  const choice = nextOptionChoice(product, sellable, money, chosen, { all: variants, photos: false })
  if (choice.kind === 'none') {
    // What they picked first has sold out since; start again with what is left.
    if (chosen.fixed > 0 && sellable.length > 0) {
      return sendOptions(chat, found, { variant: null, fixed: 0 }, texts, note)
    }
    return say(note || texts.gone)
  }
  if (choice.kind === 'one') {
    return sendPhotoOrText(chat, {
      photo: bestPhoto(product, variants, choice.variant),
      message: [note, `${product.name} — ${choice.variant.name}\n${priceLabel(product, [choice.variant], money)}`].filter(Boolean).join('\n\n'),
      shown: { productId, variantId: Number(choice.variant.id), title: product.name },
      buttons: [{ id: buyId(productId, Number(choice.variant.id)), title: texts.order }],
    })
  }
  if (choice.kind !== 'pick') return
  const name = photoOption(variants)
  const value = chosen.variant && chosen.fixed > 0 && name ? valueOf(chosen.variant, name) : ''
  const photo = value ? photoOfVariant(variants, chosen.variant!) : null
  const heading = value ? `${product.name} — ${value}\n${priceLabel(product, choice.left, money)}` : product.name
  const question = [texts.pick(choice.what), choice.more ? texts.orType : ''].filter(Boolean).join('\n\n')
  const ask = asButtonsOrList(choice.rows, choice.what)
  if (!photo) return say([note, `${heading}\n${question}`].filter(Boolean).join('\n\n'), ask)
  const shown = { productId, variantId: null, title: `${product.name} — ${value}` }
  if ('buttons' in ask) return sendPhotoOrText(chat, { photo, message: `${question}\n\n${heading}`, shown, buttons: ask.buttons })
  // A list cannot carry a photo.
  await sendPhotoOrText(chat, { photo, message: heading, shown })
  return say(question, ask)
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
  texts: OrderTexts,
  /** What they just chose, with its photo when they have not seen it yet. */
  picked?: { photo: string | null; shown: Omit<Shown, 'photo'> }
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
    const question = picked ? `${texts.good} ${texts.pay}` : texts.pay
    const addressKnown = missing.length === 0
    const message = [codRefused ? limit : '', details(addressKnown), question].filter(Boolean).join('\n\n')
    const buttons = [...paymentButtons(chatPayments(config, total)), ...(addressKnown ? [NEW_ADDRESS_BUTTON] : [])]
    const under = [codRefused ? limit : '', question, details(addressKnown)].filter(Boolean).join('\n\n')
    return picked?.photo ? sendPhotoOrText(chat, { ...picked, message: under, buttons }) : say(message, buttons)
  }
  if (picked?.photo) await sendPhotoOrText(chat, { ...picked, message: details(false) })
  if (missing.length > 0) {
    if (ready.address && missing.length < ADDRESS_FIELDS) return say(texts.missing(missing.join(', ')))
    const last = await lastChatAddress(scope)
    return last ? say(`${texts.sameAddress}\n\n${addressLine(last)}`, ADDRESS_BUTTONS) : say(texts.address)
  }
  const request = { store, conversationId: conversation.id, to: conversation.customer_wa_number, total, details: details(true) }
  if (ready.confirm_id) return sendCodSummary({ ...request, confirmId: ready.confirm_id, note: picked ? texts.good : undefined })
  return sendPaymentRequest(request)
}

/** One tap moves the order one step. Price, stock and payment settings are checked again every time. */
export async function handleOrderTap(chat: Chat & { button: string }): Promise<void> {
  const change = chat.button === CHANGE
  const tap = parseOrderTap(chat.button)
  if (!tap && !change) return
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

  if (!tap) return open ? sendChangeButtons(chat, open, texts) : say(texts.closed)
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
    return sendOptions(chat, found, { variant: chosen, fixed: chosen ? tap.fixed : 0 }, texts)
  }
  if (hasVariants && !sellable.some((row) => Number(row.id) === tap.variantId)) {
    return sendOptions(chat, found, { variant: null, fixed: 0 }, texts, chosen ? texts.soldOut(title) : '')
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
  // Someone who ordered here before gets the same address, and cash on delivery if they chose it then, to confirm in one tap.
  const price = variantSellingPrice(product.base_price, chosen) * item.quantity
  const now = chatPayments(parseStoredPaymentConfig(store.payment_config), price)
  const last = open
    ? null
    : await lastChatOrder(scope).catch((err) => {
        console.error('[order-buttons] last order unknown:', err instanceof Error ? err.message : err)
        return null
      })
  const again = last && now.cod && (last.cod || now.upi) ? last : null
  const pay = open ? open.pay : again?.cod ? 'cod' : undefined
  const [first, ...more] = items
  const photo = bestPhoto(product, variants, chosen)
  const shown = { productId: tap.productId, variantId: tap.variantId, title: product.name }
  return goOn(
    chat,
    {
      status: 'need_address',
      ...first,
      ...(more.length > 0 ? { more_items: more } : {}),
      address: open?.address ?? again?.address ?? null,
      ...(pay ? { pay } : {}),
      created_at: new Date().toISOString(),
    },
    open,
    texts,
    { shown, photo: photo && !photosSeen(history).has(photo) ? photo : null }
  )
}

/** Change, under the summary: the usual changes as buttons, and typing for the rest. */
async function sendChangeButtons(chat: Chat, open: PendingCheckout, texts: OrderTexts): Promise<void> {
  const items = checkoutItems(open)
  const found = items.length === 1 ? await loadProduct(chat.store, items[0].product_id) : null
  const pays = chatPayments(parseStoredPaymentConfig(chat.store.payment_config))
  await sendAutoReplyWhatsAppText({
    ...sendTo(chat),
    message: texts.change,
    buttons: [
      ...(found && found.sellable.length > 1 ? [{ id: optionsId(items[0].product_id), title: texts.otherOptions }] : []),
      NEW_ADDRESS_BUTTON,
      ...(pays.upi ? paymentButtons({ upi: true, cod: false }) : []),
    ],
  })
}

function withoutSummary({ confirm_id: _id, confirm_total: _total, ...rest }: PendingCheckout): PendingCheckout {
  return rest
}
