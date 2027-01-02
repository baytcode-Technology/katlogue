import axios from 'axios'
import { formatMoney } from '../../../shared/utils/storefront.js'
import { countSoldByProduct } from '../../orders/repositories/order.repository.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { loadCatalog, type CatalogItem } from '../agent/sales-agent-catalog.js'
import { salesCardCaption } from '../agent/sales-agent.js'
import { ALL_PRODUCTS, categoryGroups, productsToShow, sellableVariants } from '../lib/browse.js'
import { applyChatSrcToUrl } from '../lib/chat-src.js'
import {
  asButtonsOrList,
  buyId,
  categoryId,
  clip,
  menuId,
  optionsId,
  type ChatCard,
  type OrderTexts,
} from '../lib/order-buttons.js'
import { getMatchImageUrl, getStoreHomeUrl, toMatch } from './catalog-search.service.js'
import { sendProductWithButtons, sendTo, type Chat } from './order-buttons.service.js'
import { sendAutoReplyWhatsAppText } from './send-auto-reply-whatsapp.service.js'

const PAGE = 8
const MAX_CARDS = 10
const MAX_CATEGORY_ROWS = 10
const MAX_PHOTO_BYTES = 5 * 1024 * 1024

const photoChecks = new Map<string, Promise<boolean>>()

/** WhatsApp fetches card photos itself and drops the whole message when one is not a JPEG or PNG up to 5 MB. */
function photoWorks(url: string): Promise<boolean> {
  const known = photoChecks.get(url)
  if (known) return known
  const check = axios
    .head(url, { timeout: 3000 })
    .then(
      ({ headers }) =>
        /^image\/(jpe?g|png)/i.test(String(headers['content-type'] ?? '')) &&
        Number(headers['content-length'] ?? 0) <= MAX_PHOTO_BYTES
    )
    .catch(() => {
      photoChecks.delete(url)
      return false
    })
  if (photoChecks.size >= 2000) photoChecks.delete(photoChecks.keys().next().value as string)
  photoChecks.set(url, check)
  return check
}

export type ShownItem = { item: CatalogItem; variant: ProductVariant | null }

/** One tap on a product goes as far as it can: to paying when there is nothing to choose, else to its options. */
function tapId({ item, variant }: ShownItem): string {
  const id = Number(item.product.id)
  if (variant) return buyId(id, Number(variant.id))
  const sellable = sellableVariants(item)
  if (sellable.length === 0) return buyId(id, null)
  return sellable.length === 1 ? buyId(id, Number(sellable[0].id)) : optionsId(id)
}

function priceOf(chat: Chat, { item, variant }: ShownItem): string {
  const open = variant ? [variant] : sellableVariants(item)
  const prices = open.length > 0 ? open.map((row) => variantSellingPrice(item.product.base_price, row)) : [item.product.base_price]
  const lowest = Math.min(...prices)
  return `${prices.some((price) => price !== lowest) ? 'From ' : ''}${formatMoney(lowest, chat.store.currency)}`
}

const matchOf = (chat: Chat, { item, variant }: ShownItem) => {
  const home = getStoreHomeUrl(chat.store)
  const match = toMatch(chat.store.slug, item.product, variant, 100, item.variants, item.category, home)
  return { ...match, url: applyChatSrcToUrl(match.url, 'whatsapp', chat.conversation.id) }
}

/**
 * Products as photo cards to swipe, in one message. Returns those that are not in it, because
 * their photo cannot be used; all of them when there were not two good photos, or sending failed.
 */
export async function sendProductCards(
  chat: Chat,
  shown: ShownItem[],
  message: string,
  texts: OrderTexts
): Promise<ShownItem[]> {
  const photos = await Promise.all(
    shown.map(async (row) => {
      const url = getMatchImageUrl(matchOf(chat, row))
      return url && (await photoWorks(url)) ? url : null
    })
  )
  const usable = shown.flatMap((row, i) => (photos[i] ? [{ row, photo: photos[i] as string }] : [])).slice(0, MAX_CARDS)
  if (usable.length < 2) return shown
  const label = (row: ShownItem) => [row.item.product.name, row.variant?.name].filter(Boolean).join(' — ')
  const cards: ChatCard[] = usable.map(({ row, photo }) => ({
    photo,
    text: `${clip(label(row).replace(/\s+/g, ' '), 120)}\n${priceOf(chat, row)}`,
    button: { id: tapId(row), title: texts.want },
  }))
  try {
    await sendAutoReplyWhatsAppText({
      ...sendTo(chat),
      message: message.slice(0, 1000),
      cards,
      shownMany: usable.map(({ row }) => ({
        productId: Number(row.item.product.id),
        variantId: row.variant ? Number(row.variant.id) : null,
        title: label(row),
      })),
    })
  } catch (err) {
    console.error('[browse] cards failed:', err instanceof Error ? err.message : err)
    return shown
  }
  const sent = new Set(usable.map(({ row }) => row))
  return shown.filter((row) => !sent.has(row))
}

/** Category buttons under a message. False when the shop has nothing to browse, so nothing was sent. */
export async function sendMenu(chat: Chat, message: string, texts: OrderTexts, page = 0): Promise<boolean> {
  const groups = categoryGroups(await loadCatalog(chat.store.id))
  if (groups.length === 0) return false
  const say = (extra: object) => sendAutoReplyWhatsAppText({ ...sendTo(chat), message: message.slice(0, 1000), ...extra })
  if (groups.length === 1) {
    await say({ buttons: [{ id: categoryId(ALL_PRODUCTS, 0), title: texts.seeProducts }] })
    return true
  }
  // The last row of a full list leads to the rest.
  const size = groups.length > MAX_CATEGORY_ROWS ? MAX_CATEGORY_ROWS - 1 : MAX_CATEGORY_ROWS
  const start = page * size < groups.length ? page * size : 0
  const rows = groups.slice(start, start + size).map((group) => ({ id: categoryId(group.id, 0), title: group.name }))
  if (groups.length > start + size) rows.push({ id: menuId(start / size + 1), title: texts.more })
  await say(asButtonsOrList(rows, 'category'))
  return true
}

/** The products of a category, eight at a time. */
export async function sendCategory(
  chat: Chat,
  category: string,
  page: number,
  texts: OrderTexts,
  message = texts.swipe
): Promise<void> {
  const { store } = chat
  const catalog = await loadCatalog(store.id)
  const sold = await countSoldByProduct(catalog.map((item) => Number(item.product.id))).catch((err) => {
    console.error('[browse] best sellers unknown:', err instanceof Error ? err.message : err)
    return new Map<number, number>()
  })
  const items = productsToShow(catalog, category, sold)
  const say = (text: string, extra = {}) => sendAutoReplyWhatsAppText({ ...sendTo(chat), message: text, ...extra })
  if (items.length === 0) {
    if (!(await sendMenu(chat, texts.emptyCategory, texts))) await say(texts.gone)
    return
  }
  const now = (items.slice(page * PAGE, page * PAGE + PAGE).length > 0 ? items.slice(page * PAGE, page * PAGE + PAGE) : items.slice(0, PAGE)).map(
    (item): ShownItem => ({ item, variant: null })
  )
  let hidden = 0
  if (now.length === 1) {
    const card = matchOf(chat, now[0])
    await sendProductWithButtons({ ...chat, card, caption: salesCardCaption(card, store.currency), alone: true, texts })
  } else {
    const left = await sendProductCards(chat, now, message, texts)
    if (left.length === now.length) {
      const rows = now.map((row) => ({ id: tapId(row), title: row.item.product.name, description: priceOf(chat, row) }))
      await say(message, { list: { ...listOf(rows), button: texts.seeProducts } })
    } else hidden = left.length
  }

  const more = items.length > (page + 1) * PAGE
  if (!more && hidden === 0) return
  const buttons = [
    ...(more && page === 0 ? [{ id: categoryId(category, page + 1), title: texts.more }] : []),
    ...(categoryGroups(catalog).length > 1 ? [{ id: menuId(0), title: texts.categories }] : []),
  ]
  await say(texts.moreProducts(applyChatSrcToUrl(getStoreHomeUrl(store), 'whatsapp', chat.conversation.id)), { buttons })
}

function listOf(rows: Array<{ id: string; title: string; description: string }>) {
  return {
    button: '',
    rows: rows.map((row) => ({
      id: row.id,
      title: clip(row.title, 24),
      description: clip(row.title.length > 24 ? `${row.description} · ${row.title}` : row.description, 72),
    })),
  }
}
