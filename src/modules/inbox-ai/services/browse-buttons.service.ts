import axios from 'axios'
import { formatMoney } from '../../../shared/utils/storefront.js'
import { countSoldByProduct } from '../../orders/repositories/order.repository.js'
import { loadCatalog } from '../agent/sales-agent-catalog.js'
import { salesCardCaption } from '../agent/sales-agent.js'
import { ALL_PRODUCTS, categoryGroups, productsToShow } from '../lib/browse.js'
import { applyChatSrcToUrl } from '../lib/chat-src.js'
import { productCards, type ShownItem } from '../lib/product-cards.js'
import {
  asButtonsOrList,
  categoryId,
  clip,
  menuId,
  type ChatCard,
  type OrderTexts,
} from '../lib/order-buttons.js'
import { getStoreHomeUrl, toMatch } from './catalog-search.service.js'
import { sendProductWithButtons, sendTo, type Chat } from './order-buttons.service.js'
import { sendAutoReplyWhatsAppText } from './send-auto-reply-whatsapp.service.js'

const PAGE = 8
const MAX_CATEGORY_ROWS = 10
const MAX_PHOTO_BYTES = 5 * 1024 * 1024

const photoChecks = new Map<string, Promise<boolean>>()

/** WhatsApp fetches card photos itself and drops the whole message when one is not a JPEG or PNG up to 5 MB. */
export function photoWorks(url: string): Promise<boolean> {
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

const matchOf = (chat: Chat, { item, variant }: ShownItem) => {
  const home = getStoreHomeUrl(chat.store)
  const match = toMatch(chat.store.slug, item.product, variant, 100, item.variants, item.category ?? null, home)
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
  texts: OrderTexts,
  /** What the customer wrote, to show the colours they ask about. */
  asked = ''
): Promise<ShownItem[]> {
  const all = productCards(shown, asked, (amount) => formatMoney(amount, chat.store.currency))
  const works = await Promise.all(all.map((card) => (card.photo ? photoWorks(card.photo) : false)))
  const usable = all.filter((_, i) => works[i])
  if (usable.length < 2) return shown
  const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim()
  const cards: ChatCard[] = usable.map((card) => ({
    photo: card.photo!,
    text: clip(`${clip(oneLine(card.title), 80)}\n${card.text}`, 160),
    button: { id: card.id, title: texts.want },
  }))
  try {
    await sendAutoReplyWhatsAppText({
      ...sendTo(chat),
      message: message.slice(0, 1000),
      cards,
      shownMany: usable.map(({ productId, variantId, title, photo }) => ({ productId, variantId, title, photo })),
    })
  } catch (err) {
    console.error('[browse] cards failed:', err instanceof Error ? err.message : err)
    return shown
  }
  const sent = new Set(usable.map((card) => card.from))
  // Colours without a photo of their own, of products that are in the swipe.
  const rest = all.filter((card) => !usable.includes(card) && sent.has(card.from))
  if (rest.length > 0) {
    const rows = rest.map((card) => ({ id: card.id, title: card.title.split(' — ').pop()!, description: oneLine(card.title) }))
    await sendAutoReplyWhatsAppText({ ...sendTo(chat), message: texts.alsoIn, list: { ...listOf(rows), button: texts.chooseOptions } })
  }
  return shown.filter((_, i) => !sent.has(i))
}

/** The shop's website, for those who would rather look around and order there. */
export const siteLine = (chat: Chat, texts: OrderTexts) =>
  texts.site(applyChatSrcToUrl(getStoreHomeUrl(chat.store), 'whatsapp', chat.conversation.id))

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
  const choices = asButtonsOrList(rows, 'category')
  await say('list' in choices ? { list: { ...choices.list, button: texts.seeProducts } } : choices)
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
    await sendProductWithButtons({ ...chat, card, caption: salesCardCaption(card, store.currency, false), alone: true, texts })
  } else {
    const left = await sendProductCards(chat, now, message, texts)
    if (left.length === now.length) {
      const rows = productCards(now, '', (amount) => formatMoney(amount, store.currency)).map(({ id, title, text }) => ({ id, title, description: text.split('\n')[0] }))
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
