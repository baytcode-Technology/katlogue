import { formatMoney } from '../../../shared/utils/storefront.js'
import { formatShopPolicyFacts, parseShopPolicies } from '../../../shared/lib/shop-policies.js'
import { getFallbackProvider, getLlmProvider } from '../../../shared/llm/index.js'
import type { LlmProvider, LlmToolCall, LlmToolDefinition } from '../../../shared/llm/types.js'
import { chatCodAllowed, parseStoredPaymentConfig, toPublicPaymentMethods } from '../../payments/lib/payment-config.js'
import {
  effectiveProductStockQty,
  effectiveVariantStockQty,
  isSimpleProductSellable,
  isVariantSellable,
  shouldValidateProductStock,
  shouldValidateVariantStock,
} from '../../products/utils/product-inventory.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import type { Store } from '../../stores/types/store.types.js'
import type { OrderWithDetails } from '../../orders/repositories/order.repository.js'
import { applyChatSrcToUrl } from '../lib/chat-src.js'
import {
  checkoutItems,
  emptyAddressDraft,
  MAX_CHECKOUT_ITEMS,
  mergeAddressDraft,
  missingAddressFields,
  type CheckoutItem,
  type PendingCheckout,
  type PendingCheckoutAddress,
} from '../pending-checkout.js'
import {
  formatOrderFactCard,
  orderHasCourierDetails,
  selectOrdersForScope,
} from '../services/build-order-reply.service.js'
import { getStoreHomeUrl, toMatch, type CatalogMatch } from '../services/catalog-search.service.js'
import type { InboxAiChannel } from '../services/conversation-history.service.js'
import type {
  ConversationHistoryLine,
  OrderScope,
  ParsedCustomerIntent,
} from '../services/parse-customer-intent.service.js'
import { orderIntent, paymentFacts } from './inbox-agent-tools.js'
import { searchItems, searchWords, type CatalogItem } from './sales-agent-catalog.js'
import { factProblems, hasEnglishSentence, plainMessage, wordingProblems } from './sales-agent-check.js'
import { asksForOptions, productCards } from '../lib/product-cards.js'
import { ALL_PRODUCTS, categoryGroups, productsToShow } from '../lib/browse.js'
import { photoOfVariant, photoOption, photoShows, photosFor } from '../lib/option-photos.js'
import { chatPayments, sameItems, settleCheckout } from '../lib/settle-checkout.js'
import { buildSalesAgentPrompt, voiceNoteRules } from './sales-agent-prompt.js'

const MAX_ROUNDS = 8
/** Look things up for this many rounds, then answer with what is known. */
const ANSWER_AFTER = 5
const MAX_SEARCHES = 3
const MAX_CARDS = 4
const MAX_VARIANTS = 40
const MAX_QUANTITY = 20
const HISTORY_LINES = 24
const STEPS: Partial<Record<PendingCheckout['status'], string>> = {
  awaiting_proof: 'Payment request already sent. Waiting for the payment screenshot.',
  need_payment: 'Waiting for them to choose UPI or cash on delivery.',
  awaiting_confirm: 'Order summary already sent. Nothing is ordered until they tap Confirm order under it.',
}
const BLANK_VALUE = /^(?:n\/?a|unknown|none|null|not given|-+)$/i

export type SalesAgentDeps = {
  loadCatalog: () => Promise<CatalogItem[]>
  loadCheckout: () => Promise<PendingCheckout | null>
  /** False when a payment is being turned into an order right now. */
  saveCheckout: (checkout: PendingCheckout) => Promise<boolean>
  clearCheckout: () => Promise<boolean>
  /** Where this chat's last order went. */
  lastAddress?: () => Promise<PendingCheckoutAddress | null>
  findOrders: (intent: ParsedCustomerIntent) => Promise<OrderWithDetails[]>
}

type Payment = { checkout: PendingCheckout; total: number; items: (CheckoutItem & { price: number })[] }

export type SalesAgentAsk =
  | { kind: 'payment'; upi: boolean; cod: boolean }
  | { kind: 'address'; address: PendingCheckoutAddress }

export type SalesAgentResult = {
  /** Null when no trustworthy reply could be written. */
  message: string | null
  cards: CatalogMatch[]
  helpline: boolean
  /** Send the payment request, or the cash on delivery summary, for this checkout after the message. */
  payment: Payment | null
  /** What they chose in this turn. */
  picked: CatalogMatch[]
  /** Buttons to put under the message. */
  ask: SalesAgentAsk | null
  /** Send product cards with order buttons. */
  cardButtons: boolean
  /** Show the category buttons, or the products of one category, with the message. */
  browse: { category: string | null } | null
}

export type SalesAgentInput = {
  store: Store
  channel: InboxAiChannel
  /** Newest customer messages that have no answer yet, oldest first. */
  newMessages: Pick<ConversationHistoryLine, 'text' | 'repliedTo' | 'voice'>[]
  history: ConversationHistoryLine[]
  conversationId: number | null
  customerPhone: string | null
  /** The shop's welcome message goes out right before this reply. */
  welcomed?: boolean
  /** The customer can order by tapping buttons under a product. */
  orderButtons?: boolean
  deps: SalesAgentDeps
  completeWithTools?: LlmProvider['completeWithTools']
}

const LANGUAGES = [
  'English',
  'Malayalam in English letters',
  'Malayalam script',
  'Hindi in English letters',
  'Hindi script',
  'Tamil in English letters',
  'Tamil script',
  'another language',
]

const SEARCH: LlmToolDefinition = {
  name: 'search_products',
  description:
    "Search this shop's products. Returns every option with its price and stock. An empty query browses the whole shop.",
  parameters: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description:
          'What to find, in the words the shop would use: item, category, brand, material, colour, size, weight or SKU',
      },
      page: { type: 'integer', description: '2 or more for further results' },
    },
    required: ['query'],
  },
}

const ORDERS: LlmToolDefinition = {
  name: 'get_my_orders',
  description: 'Look up orders this customer has already placed, using the phone number of this chat.',
  parameters: {
    type: 'object',
    properties: {
      scope: { type: 'string', enum: ['latest', 'all', 'specific', 'product'] },
      orderNumber: { type: 'string', description: 'For specific' },
      productHint: { type: 'string', description: 'For product' },
    },
    required: ['scope'],
  },
}

const HELPLINE: LlmToolDefinition = {
  name: 'connect_helpline',
  description:
    'Hand the chat to shop staff: cancel, refund or change a placed order, a complaint, or a request for a person.',
  parameters: {
    type: 'object',
    properties: { reason: { type: 'string' } },
    required: ['reason'],
  },
}

const CHECKOUT: LlmToolDefinition[] = [
  {
    name: 'start_checkout',
    description:
      'Set everything the customer is buying, in one order. Use it to start, and again to add, remove or change an item. Always send the full list, because it replaces the old one.',
    parameters: {
      type: 'object',
      properties: {
        intent: {
          type: 'string',
          enum: ['told_us_to_book', 'accepted_our_offer', 'changed_open_checkout', 'only_asking'],
          description:
            'What the newest message really does. "X undo?", "is X available", a price, total or size question is only_asking, also while a checkout is open; you then get the total and nothing is started. changed_open_checkout: they said they want to add, remove or swap an item, or a different quantity.',
        },
        items: {
          type: 'string',
          description:
            'Every item in the order, as productId:variantId*pieces separated by commas, such as "18:84*1, 20:107*2". Use productId*pieces when it has no options. Include items already in the open checkout that they still want.',
        },
      },
      required: ['intent', 'items'],
    },
  },
  {
    name: 'save_address',
    description:
      'Save delivery details the customer gave for the open checkout. Send only the fields you know. Earlier fields are kept.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Receiver name' },
        address: { type: 'string', description: 'House, street, place or landmark' },
        city: { type: 'string', description: 'City or town' },
        district: { type: 'string' },
        state: { type: 'string' },
        postcode: { type: 'string', description: 'PIN exactly as the customer typed it' },
      },
      required: [],
    },
  },
  {
    name: 'send_payment_details',
    description: 'Send the payment request again when the customer asks for the QR or UPI id.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
  {
    name: 'cancel_checkout',
    description: 'The customer no longer wants the open checkout. Nothing has been ordered yet.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
]

const CHOOSE_PAYMENT: LlmToolDefinition = {
  name: 'choose_payment',
  description:
    'Save how the customer wants to pay for the open checkout, now or after they change their mind. Only when they said it themselves.',
  parameters: {
    type: 'object',
    properties: { method: { type: 'string', enum: ['upi', 'cash_on_delivery'] } },
    required: ['method'],
  },
}

/** Same name as for UPI, so both kinds of shop share one flow. */
const SEND_AGAIN: LlmToolDefinition = {
  name: 'send_payment_details',
  description:
    'Send the last step again: the UPI payment details, or for cash on delivery the order summary with its Confirm order button.',
  parameters: { type: 'object', properties: {}, required: [] },
}

const REPLY: LlmToolDefinition = {
  name: 'send_reply',
  description: 'Send your final answer to the customer. Call it once, last.',
  parameters: {
    type: 'object',
    properties: {
      language: {
        type: 'string',
        enum: LANGUAGES,
        description: 'Language of the newest customer message. Your message must be in the same one.',
      },
      message: { type: 'string', description: 'Exactly what the customer will read, in that language' },
      cards: {
        type: 'string',
        description:
          'Product cards to attach, as productId:variantId separated by commas, such as "18:84". Use productId alone when it has no options. Empty for none.',
      },
    },
    required: ['language', 'message', 'cards'],
  },
}

const MAX_SWIPE_CARDS = 10

/** "any other shirt", "only these?", "vere undo", "ithu mathre ullo". */
const MORE_ASK = /\b(?:other|others|another|more|else|different)\b|\bonly (?:have |got )?(?:this|these)\b|\bvere\b|\bmathra?m?e?\b|\baur\b|വേറെ|മാത്ര|और/i

/** "Too expensive", "vila kooduthal", "kurakkumo", "last price". */
const PRICE_HIGH =
  /\b(?:expensive|costly|too (?:high|much)|(?:price|rate) (?:is )?(?:too )?high|discount|last price|best price|cheaper|reduce|kooduthal|koodutha?l\w*|kura(?:k+|y)\w*|kurach\w* (?:kura\w*|tharu\w*)|mehnga|kam kar\w*)\b|വില കൂടുതൽ|കുറയ്ക്ക|കുറക്ക|महंगा/i

/** They want the shop's website, whatever the language. */
const WEBSITE_ASK = /\b(?:web ?site|web ?page|online (?:store|shop)|site link|shop link)\w*|വെബ്സൈറ്റ്|वेबसाइट/i

/** "photo kaanikku", "pic please", "image ayakk". */
const PHOTO_ASK = /\b(?:photos?|phot+os?|fotos?|images?|pics?|pictures?)(?:inte|um|o)?\b|ഫോട്ടോ|ചിത്രം|फोटो|போட்டோ/i
/** Nothing but "no" or "not there". */
const NOT_THERE = /^[\s.,!?]*(?:no|illa+|illallo|kitt?i(?:yi)?lla|vannilla|ka+nunnilla|ഇല്ല|കിട്ടിയില്ല)[\s.,!?]*$/iu
const CLEAR_CANCEL =
  /\bcancel|\bve(?:h)?nda+\b|\bdo(?:n['’]?t| not) (?:want|need)|\bno(?:t)? (?:longer|interested|need)|\bstop\b|\bleave it\b|\bforget it\b|\bnahi+n? cha?hi|വേണ്ട|नहीं चाहिए|வேண்டாம்/i

const REPLY_WITH_BUTTONS: LlmToolDefinition = {
  ...REPLY,
  parameters: {
    ...REPLY.parameters,
    properties: {
      ...(REPLY.parameters as { properties: Record<string, unknown> }).properties,
      cards: {
        type: 'string',
        description:
          'Product cards to attach, up to 10, separated by commas. productId:variantId such as "18:84" when the customer named that exact option. Otherwise productId alone such as "18": buttons under the card then let them pick. Empty for none.',
      },
      browse: {
        type: 'string',
        description:
          'Use instead of cards when they ask generally. "categories" puts a button for each category under your message. The exact name of one category shows its products as photo cards to swipe. Empty otherwise.',
      },
    },
  },
}

function textArg(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
  return BLANK_VALUE.test(text) ? '' : text
}

function idArg(value: unknown): number | null {
  const id = Number(value)
  return Number.isInteger(id) && id > 0 ? id : null
}

function digits(text: string): string {
  return text.normalize('NFKC').replace(/\D/g, '')
}

/**
 * In a village the place name is the whole address. Once the PIN is there, a customer
 * who named one place is not asked for a street or a city again.
 */
function fillSmallPlace(address: PendingCheckoutAddress): PendingCheckoutAddress {
  if (!address.postcode.trim()) return address
  const street = address.address.trim() || address.city.trim()
  const city = address.city.trim() || address.district.trim()
  return { ...address, address: street, city }
}

const MEASURE = /^\d+(?:\.\d+)?(?:kg|gm|g|ml|l|gb|tb|mm|cm|inch|w)$/

/** The option the customer measured out ("5 kg"), when another one was picked. */
function missedMeasure(text: string, item: CatalogItem, picked: ProductVariant): ProductVariant | null {
  const wordsOf = (variant: ProductVariant) =>
    searchWords([variant.name, ...Object.values(variant.options ?? {}).map(String)].join(' '))
  const asked = searchWords(text).filter((word) => MEASURE.test(word))
  const has = (variant: ProductVariant) => wordsOf(variant).some((word) => asked.includes(word))
  if (asked.length === 0 || has(picked)) return null
  return item.variants.find(has) ?? null
}

function itemKey(productId: number, variantId: number | null): string {
  return `${productId}:${variantId ?? ''}`
}

/** Pieces that can be sold, or null when the shop does not count them. */
function stockLeft(product: CatalogItem['product'], variant: ProductVariant | null): number | null {
  if (variant) {
    return shouldValidateVariantStock(product, variant) ? effectiveVariantStockQty(product, variant) : null
  }
  return shouldValidateProductStock(product) ? effectiveProductStockQty(product) : null
}

type PhotoLabel = (shown: { productId: number; photo?: string }) => string | undefined

function describeLine(line: ConversationHistoryLine, photoOf: PhotoLabel): Record<string, unknown> {
  if (line.role === 'customer') {
    const said = { customer: line.text, ...(line.voice ? { voice: true } : {}) }
    if (!line.repliedTo) return said
    const { role, text, shown } = line.repliedTo
    return { ...said, repliedTo: describeLine({ role, text, shown }, photoOf) }
  }
  if (line.shownMany) return { shop: line.text, cards: line.shownMany.map((row) => {
    const photo = photoOf(row)
    return `${itemKey(row.productId, row.variantId).replace(/:$/, '')}${photo ? ` (photo shows ${photo})` : ''}`
  }) }
  if (!line.shown) return { shop: line.text }
  const photo = photoOf(line.shown)
  return {
    shop: line.text,
    ...(photo ? { photoShows: photo } : {}),
    card: line.shown.variantId ? `${line.shown.productId}:${line.shown.variantId}` : `${line.shown.productId}`,
  }
}

/** True when the customer typed at least one word of this. Another script cannot be compared, so it passes. */
function wasTyped(value: string, typed: string): boolean {
  if (/[^\p{Script=Latin}\p{Script=Common}\p{Script=Inherited}]/u.test(typed + value)) return /\p{L}/u.test(typed)
  const words = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []
  const known = words(typed).map((word) => word.slice(0, 4))
  const wanted = words(value)
  return wanted.length === 0 || wanted.some((word) => known.includes(word.slice(0, 4)))
}

/** One turn: the model decides what is meant and offered, this code owns every fact. */
export async function runSalesAgent(input: SalesAgentInput): Promise<SalesAgentResult> {
  const { store, deps } = input
  const chatCheckout = input.channel === 'whatsapp' && Boolean(input.conversationId)
  const homeUrl = getStoreHomeUrl(store)
  const currency = store.currency
  const catalog = await deps.loadCatalog()
  const byId = new Map(catalog.map((item) => [Number(item.product.id), item]))
  const categories = [...new Set(catalog.map((item) => item.category).filter((name): name is string => !!name))]
  const paymentConfig = parseStoredPaymentConfig(store.payment_config)
  const methods = toPublicPaymentMethods(paymentConfig)
  const paysInChat = Boolean(methods.upi.enabled && methods.upi.vpa?.trim())
  const codInChat = chatCheckout && chatCodAllowed(paymentConfig)
  const buttonsOn = input.orderButtons === true && chatCheckout && (paysInChat || codInChat)
  const codMax = codInChat ? paymentConfig.cod?.chat_max_amount ?? null : null
  const codFact = `COD: available for an order in this chat${codMax == null ? '' : `, up to ${formatMoney(codMax, currency)}`}`
  const payFacts = codInChat ? paymentFacts(store).replace(/^COD: available.*$/m, codFact) : paymentFacts(store)
  const shopFacts = [
    formatShopPolicyFacts(parseShopPolicies(store.shop_policies), currency),
    chatCheckout
      ? payFacts.replace(/^(COD|Cards): available(?! for an order in this chat).*$/gm, '$1: only for orders placed on the website, never for an order in this chat')
      : payFacts,
  ].join('\n')
  const history = input.history.slice(-HISTORY_LINES)
  const customerText = input.newMessages.map((line) => line.text).join('\n')
  const customerSaid = [
    ...history.filter((line) => line.role === 'customer').map((line) => line.text),
    customerText,
  ].join('\n')
  const customerLines = [...history.filter((line) => line.role === 'customer'), ...input.newMessages]
  const heardVoice = customerLines.some((line) => line.voice)
  const newVoice = input.newMessages.some((line) => line.voice)
  const typedLines = customerLines.filter((line) => !line.voice).map((line) => line.text.replace(/^\[[^\]]*\]/, ''))
  const customerTyped = typedLines.join('\n')
  const shopSaid = history.filter((line) => line.role === 'store').map((line) => line.text).join('\n')

  const checkoutTools = codInChat
    ? [
        ...CHECKOUT.map((tool) => (tool.name === SEND_AGAIN.name ? SEND_AGAIN : tool)),
        ...(paysInChat ? [CHOOSE_PAYMENT] : []),
      ]
    : CHECKOUT
  const tools = [SEARCH, ORDERS, HELPLINE, ...(chatCheckout ? checkoutTools : []), buttonsOn ? REPLY_WITH_BUTTONS : REPLY]

  let checkout = chatCheckout ? await deps.loadCheckout() : null
  const facts: string[] = []
  let sent: { message: string; cards: CatalogMatch[]; browse: SalesAgentResult['browse'] } | null = null
  let helpline = false
  let payment: Payment | null = null
  let ask: SalesAgentAsk | null = null
  let picked: CatalogMatch[] = []
  let cancelQuestioned = false
  let photoQuestioned = false
  let unpicturedQuestioned = false
  const askedBefore = history.filter((line) => line.role === 'customer').pop()?.text ?? ''
  /** They ask for a photo, or say it did not come. */
  const wantsPhoto = PHOTO_ASK.test(customerText) || (NOT_THERE.test(customerText) && PHOTO_ASK.test(askedBefore))
  let foundOrder = /\b[A-Z]{3}\d{2}-\d+\b/.test(shopSaid)
  let wordingChecked = false
  let helplineRefused = false
  let changeQuestioned = false
  let selectionQuestioned = false
  let whichQuestioned = false
  const lastSaid = history.map((line) => line.role).lastIndexOf('customer')
  const justShown = new Set(history.slice(lastSaid + 1).flatMap((line) => [...(line.shown ? [line.shown] : []), ...(line.shownMany ?? [])].map((row) => row.productId)))
  /** Photos in the shop's last turn, which the customer is looking at now. */
  const onScreen = new Set(
    history.slice(lastSaid + 1).flatMap((line) => [line.shown, ...(line.shownMany ?? [])]).flatMap((shown) => (shown?.photo ? [shown.photo] : []))
  )
  let repeatQuestioned = false
  let linkQuestioned = false
  let cheaperQuestioned = false
  let moreQuestioned = false
  /** Cards of the last shop turn that had any. */
  const lastCards = new Set<string>()
  for (const line of [...history].reverse()) {
    if (line.role === 'customer' && lastCards.size > 0) break
    for (const row of [...(line.shown ? [line.shown] : []), ...(line.shownMany ?? [])]) lastCards.add(itemKey(row.productId, row.variantId))
  }
  const selectedNothing = !input.newMessages.some((line) => line.repliedTo)
  const selectedCards = input.newMessages
    .map((line) => line.repliedTo?.shown)
    .filter((shown): shown is NonNullable<typeof shown> => shown != null)
  let addressGiven = false
  const lastShopText = history.filter((line) => line.role === 'store' && !line.shown).pop()?.text ?? ''
  let measureQuestioned = false
  const searched = new Set<string>()

  const sellable = (item: CatalogItem, variant: ProductVariant | null) =>
    variant ? isVariantSellable(item.product, variant) : isSimpleProductSellable(item.product)

  function describeVariants({ product, variants }: CatalogItem) {
    return variants.slice(0, MAX_VARIANTS).map((variant) => ({
      variantId: Number(variant.id),
      options: Object.keys(variant.options ?? {}).length > 0 ? variant.options : variant.name,
      price: formatMoney(variantSellingPrice(product.base_price, variant), currency),
      inStock: isVariantSellable(product, variant),
    }))
  }

  const photoOf: PhotoLabel = (shown) => photoShows(byId.get(shown.productId)?.variants ?? [], shown.photo)

  function describe(item: CatalogItem) {
    const { product, variants } = item
    return {
      productId: Number(product.id),
      name: product.name,
      category: item.category,
      description: product.description?.trim().slice(0, 400) || undefined,
      price: formatMoney(variantSellingPrice(product.base_price, null), currency),
      ...(variants.length > 0
        ? {
            variants: describeVariants(item),
          }
        : { inStock: sellable(item, null) }),
      deliveryBusinessDays: product.delivery_business_days ?? undefined,
      restockNote: product.restock_note?.trim() || undefined,
      photosFor: photosFor(variants),
      needsCustomerPhotos: (product.customer_photo_count ?? 0) > 0 || undefined,
    }
  }

  function describeSelected(shown: { productId: number; variantId: number | null; title: string }) {
    const item = byId.get(shown.productId)
    if (!item) return { selected: shown.title, note: 'No longer sold in this shop.' }
    const variant = item.variants.find((row) => Number(row.id) === shown.variantId)
    return {
      selectedCard: variant ? `${shown.productId}:${shown.variantId}` : `${shown.productId}`,
      selectedOption: variant?.name,
      ...describe(item),
    }
  }

  /**
   * Items from a voice note the customer has not yet seen exactly as they will be ordered: their card,
   * and the number of pieces when it is more than one.
   */
  function unconfirmedBySight(items: CheckoutItem[], open: CheckoutItem[], added: CheckoutItem[]): CheckoutItem[] {
    const key = (item: CheckoutItem) => itemKey(item.product_id, item.variant_id)
    const picked = new Set(selectedCards.map((shown) => itemKey(shown.productId, shown.variantId)))
    const listed = new Set(items.map(key))
    const onlyThese = [...lastCards].every((card) => listed.has(card))
    return items.filter((item) => {
      const before = open.find((row) => key(row) === key(item))
      const seen = !added.includes(item) || picked.has(key(item)) || (onlyThese && lastCards.has(key(item)))
      const counted =
        item.quantity === (before?.quantity ?? 1) || new RegExp(`(?<!\\d)${item.quantity}(?!\\d)`).test(lastShopText)
      return !seen || !counted
    })
  }

  /** They used a word that, of the products just shown, only this one has in its name. */
  function namedOnly(productId: number): boolean {
    const nameOf = (id: number) => searchWords(byId.get(id)?.product.name ?? '')
    const others = new Set([...justShown].filter((id) => id !== productId).flatMap(nameOf))
    const said = new Set(searchWords(customerText))
    return nameOf(productId).some((word) => said.has(word) && !others.has(word))
  }

  /** Resolves ids the model sent to something that can really be bought. */
  function resolveItem(
    productId: number | null,
    variantId: number | null
  ): { item: CatalogItem; variant: ProductVariant | null } | { error: string } {
    const item = productId ? byId.get(productId) : undefined
    if (!item) return { error: `Product ${productId ?? ''} is not in this shop. Use an id from search_products.` }
    if (item.variants.length === 0) {
      return sellable(item, null) ? { item, variant: null } : { error: `${item.product.name} is out of stock.` }
    }
    const variant = item.variants.find((row) => Number(row.id) === variantId)
    if (!variant) {
      return { error: `Choose a variantId of ${item.product.name}: ${JSON.stringify(describeVariants(item))}` }
    }
    if (!sellable(item, variant)) return { error: `${item.product.name} ${variant.name} is out of stock.` }
    return { item, variant }
  }

  function toCard(item: CatalogItem, variant: ProductVariant | null): CatalogMatch {
    const card = toMatch(store.slug, item.product, variant, 100, item.variants, item.category, homeUrl)
    return { ...card, url: applyChatSrcToUrl(card.url, input.channel, input.conversationId) }
  }

  function describeCheckout(open: PendingCheckout) {
    const total = checkoutTotal(open)
    const missing = missingAddressFields(open.address ?? emptyAddressDraft(input.customerPhone ?? ''))
    return {
      items: describeItems(checkoutItems(open)),
      total: total == null ? 'an item is no longer available' : formatMoney(total, currency),
      address: open.address,
      stillNeeded: missing,
      ...(codInChat && paysInChat
        ? { payment: open.pay === 'cod' ? 'cash on delivery' : open.pay === 'upi' ? 'UPI' : 'not chosen yet' }
        : {}),
      step: STEPS[open.status] ?? 'Collecting the delivery address.',
    }
  }

  function describeItems(items: CheckoutItem[]) {
    return items.map((item) => {
      const price = itemTotal(item)
      return {
        item: item.title,
        productId: item.product_id,
        variantId: item.variant_id,
        quantity: item.quantity,
        price: price == null ? 'no longer available' : formatMoney(price, currency),
      }
    })
  }

  function itemTotal(item: CheckoutItem): number | null {
    const found = resolveItem(item.product_id, item.variant_id)
    if ('error' in found) return null
    return variantSellingPrice(found.item.product.base_price, found.variant) * item.quantity
  }

  function itemsTotal(items: CheckoutItem[]): number | null {
    let sum = 0
    for (const item of items) {
      const price = itemTotal(item)
      if (price == null) return null
      sum += price
    }
    return sum
  }

  const toPayment = (open: PendingCheckout, total: number): Payment => ({
    checkout: open,
    total,
    items: checkoutItems(open).map((item) => ({ ...item, price: itemTotal(item) ?? 0 })),
  })

  const checkoutTotal = (open: PendingCheckout) => itemsTotal(checkoutItems(open))

  /** Reads "18:84*1, 20:107*2" into items that can all be bought now. */
  function readItems(text: string): CheckoutItem[] | { error: string } | { orderOnWebsite: true; next: string } {
    const items = new Map<string, CheckoutItem>()
    for (const part of text.split(',').map((row) => row.trim()).filter(Boolean)) {
      const match = /^(\d+)(?::(\d+))?\s*(?:[*x×]\s*(\d+))?$/i.exec(part)
      if (!match) return { error: `"${part}" is not productId:variantId*pieces.` }
      const found = resolveItem(idArg(match[1]), idArg(match[2]))
      if ('error' in found) return found
      const { product } = found.item
      const { variant } = found
      if ((product.customer_photo_count ?? 0) > 0 || !(paysInChat || codInChat)) {
        return {
          orderOnWebsite: true,
          next: `${product.name} is ordered on the website. Attach its card and tell them to order from the link.`,
        }
      }
      const key = itemKey(Number(product.id), variant ? Number(variant.id) : null)
      const quantity = (items.get(key)?.quantity ?? 0) + Number(match[3] ?? 1)
      const title = variant ? `${product.name} — ${variant.name}` : product.name
      if (quantity < 1 || quantity > MAX_QUANTITY) {
        return { error: `Each item can be 1 to ${MAX_QUANTITY} pieces here.` }
      }
      const left = stockLeft(product, variant)
      if (left != null && quantity > left) {
        return { error: `Only ${left} left of ${title}. Tell the customer and ask if ${left} is fine.` }
      }
      items.set(key, {
        product_id: Number(product.id),
        variant_id: variant ? Number(variant.id) : null,
        quantity,
        title,
      })
    }
    if (items.size === 0) return { error: 'List the items they want. To drop everything, use cancel_checkout.' }
    if (items.size > MAX_CHECKOUT_ITEMS) return { error: `At most ${MAX_CHECKOUT_ITEMS} different items per order.` }
    return [...items.values()]
  }

  /** Stores the checkout. A complete address moves it to payment. */
  async function putCheckout(next: PendingCheckout, before: PendingCheckout | null): Promise<unknown> {
    const total = checkoutTotal(next)
    if (total == null) {
      const gone = checkoutItems(next).filter((item) => itemTotal(item) == null).map((item) => item.title)
      return { error: `No longer available: ${gone.join(', ')}. Tell them, and call start_checkout with the rest if they still want it.` }
    }
    const codLimit = `Cash on delivery here is only for orders up to ${formatMoney(codMax ?? 0, currency)}; this one is ${formatMoney(total, currency)}.`
    const settled = settleCheckout({ config: paymentConfig, next, before, total, phone: input.customerPhone ?? '' })
    if (!settled) {
      return { orderOnWebsite: true, next: `${codLimit} Tell them, and that they can order it on the website. Attach the product card for its link.` }
    }
    const { ready, missing, method, codRefused, sameSummary } = settled
    const { status } = ready
    const askPay = codRefused
      ? `${codLimit} Tell them, and ask if UPI is fine.`
      : 'Ask if they want to pay now by UPI, or cash on delivery.'
    if (!(await deps.saveCheckout(ready))) {
      return { error: 'The last payment is being turned into an order now. Nothing can be changed.' }
    }
    checkout = ready
    ask = null
    if (buttonsOn && !method) {
      payment = null
      ask = { kind: 'payment', ...chatPayments(paymentConfig, total) }
      return {
        ...describeCheckout(ready),
        next: `${codRefused ? `${codLimit} Tell them that. ` : ''}Buttons to choose how to pay are sent under your message. In one short line name the item and ask how they want to pay. Do not ask for the address yet.`,
      }
    }
    if (buttonsOn && !ready.address) {
      const last = await deps.lastAddress?.()
      if (last) {
        payment = null
        ask = { kind: 'address', address: last }
        return {
          ...describeCheckout(ready),
          next: 'The address of their last order is added under your message, with the buttons Same address and New address. In one short line name the item and ask if it goes to the same address. Do not write the address and do not ask for it.',
        }
      }
    }
    if (missing.length > 0) {
      payment = null
      return {
        ...describeCheckout(ready),
        next: [`Ask for all of these together in one message: ${missing.join(', ')}.`, method ? '' : askPay].filter(Boolean).join(' '),
      }
    }
    if (status === 'need_payment') {
      payment = null
      return { ...describeCheckout(ready), next: `${askPay} Then call choose_payment.` }
    }
    if (status === 'awaiting_confirm') {
      if (!sameSummary || payment) payment = toPayment(ready, total)
      return {
        ...describeCheckout(ready),
        next: sameSummary
          ? 'Saved. The order summary they already have is still right. Nothing is ordered until they tap Confirm order under it.'
          : buttonsOn
            ? 'The order summary with its Confirm order button is put under your message, in the same message. Write one short warm line, such as thanks for the address, and answer anything they asked. Do not mention the summary or the button.'
            : 'The order summary with a Confirm order button is sent automatically after your message. Ask them to check it and tap the button.',
      }
    }
    const alreadyAsked = before?.status === 'awaiting_proof' && sameItems(before, ready) && checkoutTotal(before) === total
    if (!alreadyAsked || payment) payment = toPayment(ready, total)
    return {
      ...describeCheckout(ready),
      next: alreadyAsked
        ? 'Saved. The payment request they already have is still right.'
        : 'The payment QR, items and amount are sent automatically after your message.',
    }
  }

  async function runTool(name: string, args: Record<string, unknown>): Promise<unknown> {
    if (name === 'search_products') {
      const page = idArg(args.page) ?? 1
      const query = textArg(args, 'query')
      const key = `${searchWords(query).sort().join(' ')}|${page}`
      if (searched.has(key) || searched.size >= MAX_SEARCHES) {
        return { error: 'You already have the results above. Answer from them now with send_reply.' }
      }
      searched.add(key)
      const found = searchItems(catalog, query, page)
      return {
        products: found.items.map(describe),
        total: found.total,
        ...(found.unmatched.length > 0 ? { noProductMatches: found.unmatched } : {}),
        ...(found.items.length === 0
          ? { shopSells: catalog.slice(0, 60).map((item) => `${item.product.name} (${item.category ?? 'other'})`) }
          : {}),
      }
    }

    if (name === 'get_my_orders') {
      if (!input.customerPhone) {
        return { orders: [], note: 'Orders can only be checked on WhatsApp from the number used to order.' }
      }
      const asked = textArg(args, 'scope') as OrderScope
      const scope: OrderScope = ['all', 'specific', 'product'].includes(asked) ? asked : 'latest'
      const number = textArg(args, 'orderNumber')
      const intent = {
        ...orderIntent(scope, number, textArg(args, 'productHint')),
        orderNumberHint: number.match(/\d+$/)?.[0] ?? null,
      }
      const orders = selectOrdersForScope(await deps.findOrders(intent), intent)
      if (orders.length > 0) foundOrder = true
      const { courier_tracking } = parseShopPolicies(store.shop_policies)
      return {
        orders: orders.map((order) =>
          formatOrderFactCard(order, currency, {
            includeCourier: courier_tracking || orderHasCourierDetails(order),
          })
        ),
        ...(orders.length === 0
          ? {
              note: checkout
                ? 'No placed order. They have an open checkout that is not finished; tell them its step.'
                : 'No order from this WhatsApp number. Ask for the order number if they have one.',
            }
          : {}),
      }
    }

    if (name === 'connect_helpline') {
      if (checkout && !foundOrder && !helplineRefused) {
        helplineRefused = true
        return {
          error:
            'Nothing is ordered yet. If they just do not want it, use cancel_checkout. Call this again only if they need a person.',
        }
      }
      helpline = true
      return { ok: true, next: 'Tell them in one line that the shop team will contact them in this chat.' }
    }

    if (chatCheckout && name === 'start_checkout') {
      const items = readItems(textArg(args, 'items'))
      if (textArg(args, 'intent') === 'only_asking') {
        const total = Array.isArray(items) ? itemsTotal(items) : null
        return {
          error: 'Not started: they only asked. Answer the question with send_reply.',
          ...(Array.isArray(items) && total != null
            ? { items: describeItems(items), totalIfTheyBuy: formatMoney(total, currency) }
            : {}),
        }
      }
      if (!Array.isArray(items)) return items

      const open = checkout ? checkoutItems(checkout) : []
      const inList = (list: CheckoutItem[], item: CheckoutItem) =>
        list.some((row) => itemKey(row.product_id, row.variant_id) === itemKey(item.product_id, item.variant_id))
      const added = items.filter((item) => !inList(open, item))
      const removed = open.filter((item) => !inList(items, item))

      if (!measureQuestioned) {
        for (const item of added) {
          const row = byId.get(item.product_id)
          const picked = row?.variants.find((variant) => Number(variant.id) === item.variant_id)
          const meant = row && picked ? missedMeasure(customerText, row, picked) : null
          if (!meant) continue
          measureQuestioned = true
          return {
            error: `Not started. The customer asked for ${meant.name}, which exists: variantId ${Number(meant.id)}. You picked ${picked?.name}. Call start_checkout with the right one.`,
          }
        }
      }
      if (selectedNothing && added.length === 1 && justShown.size > 1 && justShown.has(added[0].product_id) && !whichQuestioned && !namedOnly(added[0].product_id)) {
        whichQuestioned = true
        return {
          error: `Not started. You just showed ${justShown.size} different products and they selected none. If their words do not tell which one they mean, ask, naming the choices. If they do, call start_checkout again with the same list.`,
        }
      }
      const card = selectedCards.length === 1 ? selectedCards[0] : null
      const cardChosen = items.some(
        (item) => item.product_id === card?.productId && (card.variantId == null || item.variant_id === card.variantId)
      )
      if (card && byId.has(card.productId) && added.length > 0 && !cardChosen && !selectionQuestioned) {
        selectionQuestioned = true
        const option = byId.get(card.productId)?.variants.find((row) => Number(row.id) === card.variantId)?.name ?? ''
        return {
          error: `Not started. They replied to the card of ${card.title} ${option} (${itemKey(card.productId, card.variantId)}), but it is not in your list. Use that one, unless their words ask for another item or option; then call start_checkout again with the same list.`,
        }
      }
      const paying = checkout?.status === 'awaiting_proof' || checkout?.status === 'awaiting_confirm'
      if (!changeQuestioned && (removed.length > 0 || (paying && added.length > 0))) {
        changeQuestioned = true
        const names = (list: CheckoutItem[]) => list.map((item) => item.title).join(', ')
        return {
          error: [
            'Not changed yet.',
            paying ? `They were already asked to ${checkout?.status === 'awaiting_confirm' ? 'confirm' : 'pay for'} ${names(open)}.` : '',
            'If the newest message only asks whether an item, size or option exists, answer it with send_reply and ask if they want it.',
            removed.length > 0
              ? `Your list drops ${names(removed)}. If they still want that too, call start_checkout again with it included. Leave it out only if they no longer want it or are swapping it.`
              : `If they said they want ${names(added)} as well, call start_checkout again now with the same list. Do not ask them to confirm.`,
          ]
            .filter(Boolean)
            .join(' '),
        }
      }
      const unconfirmed = newVoice ? unconfirmedBySight(items, open, added) : []
      if (unconfirmed.length > 0) {
        return {
          error: `Not started. They said this in a voice note, which may be misheard. Send a reply that asks if this is right, with the card of each item attached and the pieces of each in digits: ${unconfirmed.map((item) => `${item.title} (${itemKey(item.product_id, item.variant_id)}) × ${item.quantity}`).join(', ')}. Do not ask for the address yet. When they say yes, call start_checkout.`,
        }
      }
      picked = added.flatMap((item) => {
        const found = resolveItem(item.product_id, item.variant_id)
        return 'error' in found ? [] : [toCard(found.item, found.variant)]
      })
      const [first, ...more] = items
      return putCheckout(
        {
          status: 'need_address',
          ...first,
          ...(more.length > 0 ? { more_items: more } : {}),
          address: checkout?.address ?? null,
          ...(checkout?.pay ? { pay: checkout.pay } : {}),
          created_at: new Date().toISOString(),
        },
        checkout
      )
    }

    if (chatCheckout && name === 'save_address') {
      if (!checkout) return { error: 'No open checkout. Call start_checkout first.' }
      addressGiven = true
      const patch: Partial<PendingCheckoutAddress> = {}
      for (const key of ['name', 'address', 'city', 'district', 'state', 'postcode'] as const) {
        const value = textArg(args, key)
        if (value) patch[key] = value
      }
      const spoken = heardVoice
        ? (['name', 'address'] as const).filter((key) => patch[key] && !wasTyped(patch[key], customerTyped))
        : []
      if (spoken.length > 0) {
        return {
          error: `Nothing saved. The customer never typed the ${spoken.join(', ')}; a voice note is not safe for an address. Save only what they typed, and ask them kindly to type their name, full address and PIN code here.`,
        }
      }
      if (patch.postcode && !digits(customerTyped).includes(digits(patch.postcode))) {
        return { error: 'The customer never typed that PIN. Save the rest without it and ask for the PIN.' }
      }
      const address = fillSmallPlace(mergeAddressDraft(checkout.address, patch, input.customerPhone ?? ''))
      return putCheckout({ ...checkout, address }, checkout)
    }

    if (codInChat && paysInChat && name === 'choose_payment') {
      if (!checkout) return { error: 'No open checkout. Call start_checkout first.' }
      const method = textArg(args, 'method')
      if (method !== 'upi' && method !== 'cash_on_delivery') return { error: 'method is upi or cash_on_delivery.' }
      return putCheckout({ ...checkout, pay: method === 'upi' ? 'upi' : 'cod' }, checkout)
    }

    if (chatCheckout && name === 'send_payment_details') {
      if (checkout?.status === 'awaiting_confirm') return putCheckout(checkout, null)
      const total = checkout ? checkoutTotal(checkout) : null
      if (!checkout || checkout.status !== 'awaiting_proof' || total == null) {
        return { error: 'There is no checkout waiting for payment.' }
      }
      payment = toPayment(checkout, total)
      ask = null
      return { ok: true, next: 'The payment request is sent right after your message.' }
    }

    if (chatCheckout && name === 'cancel_checkout') {
      if (!cancelQuestioned && !CLEAR_CANCEL.test(customerText)) {
        cancelQuestioned = true
        return {
          error:
            'Not cancelled yet: their newest message does not clearly say they no longer want it. "no" or "illa" may only answer your last message, and "no, I want to order" means they want it. Answer what they need. Call this again only if they really drop the order.',
        }
      }
      if (!(await deps.clearCheckout())) {
        return { error: 'The payment is being turned into an order now. Use connect_helpline to cancel it.' }
      }
      checkout = null
      payment = null
      ask = null
      picked = []
      return { ok: true, next: 'Nothing was ordered. Acknowledge it kindly.' }
    }

    if (name === 'send_reply') {
      return acceptReply(textArg(args, 'message'), textArg(args, 'cards'), textArg(args, 'language'), buttonsOn ? textArg(args, 'browse') : '')
    }
    return { error: `Unknown tool ${name}` }
  }

  /** A speech model picks its own script, so what they typed decides how to write back. */
  const typedNew = input.newMessages.filter((line) => !line.voice).map((line) => line.text).join('\n')
  const scripts = /\p{L}/u.test(heardVoice ? customerTyped : customerSaid)
    ? { customerText: heardVoice ? customerTyped : customerSaid, newestText: typedNew }
    : { customerText: customerSaid, newestText: customerText }

  function readBrowse(text: string): SalesAgentResult['browse'] | { error: string } {
    if (!text) return null
    const groups = categoryGroups(catalog)
    if (groups.length === 0) return { error: 'Nothing is in stock, so there is nothing to browse. Leave browse empty.' }
    if (/^categor(?:y|ies)$/i.test(text)) return { category: groups.length === 1 ? ALL_PRODUCTS : null }
    const group = groups.find((row) => row.name.trim().toLowerCase() === text.toLowerCase())
    return group ? { category: group.id } : { error: `browse is "categories" or one of: ${groups.map((row) => row.name).join(', ')}.` }
  }

  const lowestPrice = (item: CatalogItem): number | null => {
    const open = item.variants.filter((variant) => sellable(item, variant))
    if (item.variants.length > 0) {
      return open.length > 0 ? Math.min(...open.map((variant) => variantSellingPrice(item.product.base_price, variant))) : null
    }
    return sellable(item, null) ? item.product.base_price : null
  }

  /** In stock, of the same category as what they were last shown, and not sent to them in this visit. */
  function unseenOfKind(): CatalogItem[] {
    const idOf = (item: CatalogItem) => Number(item.product.id)
    const last = new Set([...lastCards].map((card) => Number(card.split(':')[0])))
    const kinds = new Set(catalog.filter((item) => last.has(idOf(item))).map((item) => item.category).filter(Boolean))
    const seen = new Set(history.flatMap((line) => [line.shown, ...(line.shownMany ?? [])]).flatMap((shown) => (shown ? [shown.productId] : [])))
    return catalog.filter((item) => kinds.has(item.category) && !seen.has(idOf(item)) && lowestPrice(item) != null)
  }

  /** The best one in the same category that costs less than everything they were last shown. */
  function cheaperThanShown(): CatalogItem | null {
    const shown = [...lastCards].flatMap((card) => byId.get(Number(card.split(':')[0])) ?? [])
    const prices = shown.flatMap((item) => lowestPrice(item) ?? [])
    const kinds = new Set(shown.map((item) => item.category).filter(Boolean))
    if (prices.length === 0) return null
    const limit = Math.min(...prices)
    return (
      catalog
        .filter((item) => kinds.has(item.category) && (lowestPrice(item) ?? Infinity) < limit)
        .sort((a, b) => lowestPrice(b)! - lowestPrice(a)!)[0] ?? null
    )
  }

  /** True when every photo this reply would send is already on their screen. */
  function repeatsCards(cards: CatalogMatch[], browse: SalesAgentResult['browse'] | { error: string }): boolean {
    const inCategory =
      browse && 'category' in browse && browse.category
        ? productsToShow(catalog, browse.category, new Map()).map((item) => ({ item, variant: null }))
        : []
    const shown = [
      ...inCategory,
      ...cards.map((card) => ({ item: { product: card.product, variants: card.activeVariants ?? [] }, variant: card.variant })),
    ]
    // One product alone comes with the buttons to choose from, which is the next step and no repeat.
    if (shown.length === 0 || (shown.length === 1 && !shown[0].variant)) return false
    return productCards(shown, customerText, String).every((card) => card.photo && onScreen.has(card.photo))
  }

  function acceptReply(rawMessage: string, rawCards: string, language = '', rawBrowse = ''): unknown {
    const message = plainMessage(rawMessage)
    if (!message) return { error: 'The message is empty.' }
    const cards: CatalogMatch[] = []
    const problems: string[] = []
    const browse = readBrowse(rawBrowse)
    if (browse && 'error' in browse) problems.push(browse.error)
    for (const part of rawCards.split(',').map((row) => row.trim()).filter(Boolean).slice(0, buttonsOn ? MAX_SWIPE_CARDS : MAX_CARDS)) {
      const [productId, variantId] = part.split(':').map(idArg)
      const open = buttonsOn && !variantId && productId ? byId.get(productId) : undefined
      if (open?.variants.some((variant) => isVariantSellable(open.product, variant))) {
        cards.push(toCard(open, null))
        continue
      }
      const found = resolveItem(productId ?? null, variantId ?? null)
      if ('error' in found) problems.push(found.error)
      else cards.push(toCard(found.item, found.variant))
    }
    problems.push(
      ...factProblems({
        message,
        facts: [shopFacts, store.description, store.ai_system_prompt, shopSaid, ...facts].join('\n'),
        links: [homeUrl, shopSaid, shopFacts, store.description, store.ai_system_prompt].join('\n'),
        cards,
        knowsOrder: foundOrder,
        checkoutOpen: checkout != null,
      })
    )
    const unpictured = cards.find(
      (card) => card.variant && photoOption(card.activeVariants ?? []) && !photoOfVariant(card.activeVariants ?? [], card.variant)
    )
    if (wantsPhoto && unpictured && !unpicturedQuestioned) {
      unpicturedQuestioned = true
      problems.push(
        `There is no photo of ${unpictured.variant?.name}; its card shows the main photo, which may be another ${photoOption(unpictured.activeVariants ?? [])?.toLowerCase()}. Say honestly that there is no separate photo of it, and do not call the attached photo that. If your message already says so, send it again.`
      )
    }
    if (!photoQuestioned && cards.length === 0 && !browse && wantsPhoto) {
      photoQuestioned = true
      problems.push(
        'They seem to ask for a photo and you attached no card. If they want to see a product, attach the card of the exact option they mean, also when it was sent before or an order is open. If not, send the same reply again.'
      )
    }
    const more = browse || moreQuestioned ? [] : unseenOfKind()
    if (
      more.length > 0 &&
      !cards.some((card) => more.some((item) => item.product.id === card.product.id)) &&
      ((MORE_ASK.test(customerText) && !asksForOptions(customerText, null)) || (cards.length > 1 && repeatsCards(cards, browse)))
    ) {
      moreQuestioned = true
      repeatQuestioned = true
      problems.push(
        `There are more of the same kind in stock that they have not seen: ${more.slice(0, MAX_SWIPE_CARDS).map((item) => `${item.product.name} (productId ${Number(item.product.id)})`).join(', ')}. Never say you have shown everything. Attach these now. If they asked for something else, send the same reply.`
      )
    }
    const cheaper = cards.length === 0 && !browse && !cheaperQuestioned && PRICE_HIGH.test(customerText) ? cheaperThanShown() : null
    if (cheaper) {
      cheaperQuestioned = true
      problems.push(
        `They find the price high, and ${cheaper.product.name} (productId ${Number(cheaper.product.id)}) is a cheaper one of the same kind. Attach its card and offer it kindly. If they did not mean the price, send the same reply.`
      )
    }
    const missingLink = WEBSITE_ASK.test(customerText) && !message.includes(homeUrl.replace(/^https?:\/\//, '')) && cards.length === 0
    if (missingLink && !linkQuestioned) {
      linkQuestioned = true
      problems.push(`They ask about the website and your message has no link. Give it: ${homeUrl}. If they meant something else, send the same reply.`)
    }
    if (/\bsize (?:chart|guide)\b/i.test(message) && !/\bsize (?:chart|guide)\b/i.test([shopFacts, store.description, store.ai_system_prompt, ...facts].join('\n'))) {
      problems.push('No size chart is known here. Ask which size they usually wear instead.')
    }
    if (buttonsOn && !repeatQuestioned && !wantsPhoto && !checkout && !newVoice && repeatsCards(cards, browse)) {
      repeatQuestioned = true
      problems.push(
        'They are looking at exactly these photos now, so sending them again helps nobody. Answer in words, with no cards and no browse: say honestly if this is all there is, recommend the one that suits them best with a real reason, such as its price, its colour or what they asked for (never just that it has options), and offer the next step, such as its sizes. Attach cards only for something they have not seen. If they asked to see these again, send the same reply.'
      )
    }
    if (!wordingChecked) {
      wordingChecked = true
      // An address has no language of its own, but its labels look English.
      const wasEnglish = hasEnglishSentence(lastShopText)
      if (addressGiven && lastShopText && wasEnglish !== hasEnglishSentence(message)) {
        problems.push(
          `They only sent an address. Keep the language of your last message, which was ${wasEnglish ? 'English' : 'not English'}: ${JSON.stringify(lastShopText)}`
        )
      }
      problems.push(...wordingProblems({ message, ...scripts, language, cards }))
    }
    if (problems.length > 0) {
      console.info('[sales-agent] reply sent back: %s', problems.join(' | '))
      return { error: 'Not sent. Fix this and call send_reply again.', problems }
    }
    sent = { message, cards: browse ? [] : cards, browse: browse && 'category' in browse ? browse : null }
    return { ok: true }
  }

  const system = buildSalesAgentPrompt({
    storeName: store.name,
    homeUrl,
    categories,
    description: store.description,
    ownerNotes: store.ai_system_prompt,
    shopFacts,
    chatCheckout,
    chatCod: codInChat ? (paysInChat ? 'with_upi' : 'only') : null,
    orderButtons: buttonsOn,
  })

  async function attempt(complete: NonNullable<LlmProvider['completeWithTools']>): Promise<void> {
    const state = checkout ? describeCheckout(checkout) : null
    const selected = selectedCards.map(describeSelected)
    facts.push(...selected.map((item) => JSON.stringify(item)))
    if (state) facts.push(JSON.stringify(state))
    const user = [
      history.length > 0
        ? `CHAT SO FAR, oldest first\n${history.map((line) => JSON.stringify(describeLine(line, photoOf))).join('\n')}`
        : 'This is the start of the chat.',
      chatCheckout ? `OPEN CHECKOUT\n${state ? JSON.stringify(state) : 'none'}` : '',
      `NEWEST CUSTOMER MESSAGES, answer these\n${input.newMessages.map((line) => JSON.stringify(describeLine({ ...line, role: 'customer' }, photoOf))).join('\n')}`,
      input.welcomed
        ? 'The shop has just welcomed them with its name and website link. Do not greet, welcome or give the website link again; go straight to the answer.'
        : '',
      heardVoice ? voiceNoteRules(/\p{L}/u.test(customerTyped)) : '',
      selected.length > 0
        ? `PRODUCTS THEY SELECTED TO REPLY TO, current facts\n${selected.map((item) => JSON.stringify(item)).join('\n')}`
        : '',
    ]
      .filter(Boolean)
      .join('\n\n')
    const loose = await complete(
      system,
      [{ role: 'user', content: user }],
      tools,
      async (call: LlmToolCall) => {
        if (sent) return { error: 'The reply is already sent.' }
        console.info('[sales-agent] tool %s', call.name)
        const output = await runTool(call.name, call.args)
        if (call.name !== 'send_reply') facts.push(JSON.stringify(output))
        return output
      },
      { maxRounds: MAX_ROUNDS, requireTool: true, isDone: () => sent != null, temperature: 0.2, finalTool: REPLY.name, finalAfter: ANSWER_AFTER }
    )
    // Some models answer with text even when told to use a tool.
    if (!sent && loose.trim()) acceptReply(loose, '')
  }

  if (input.completeWithTools) {
    await attempt(input.completeWithTools).catch(logFailure)
  } else {
    for (const pick of [getLlmProvider, getFallbackProvider]) {
      try {
        const provider = pick()
        if (provider?.completeWithTools) await attempt(provider.completeWithTools.bind(provider))
      } catch (err) {
        logFailure(err)
      }
      if (sent) break
    }
  }

  const final = sent as { message: string; cards: CatalogMatch[]; browse: SalesAgentResult['browse'] } | null
  return { message: final?.message ?? null, cards: final?.cards ?? [], helpline, payment, picked, ask, cardButtons: buttonsOn, browse: final?.browse ?? null }
}

function logFailure(err: unknown): void {
  console.error('[sales-agent] model failed:', err instanceof Error ? err.message : err)
}

/** Name, price, every option the owner set, and the link. */
export function salesCardCaption(card: CatalogMatch, currency: string, link = true): string {
  const options = Object.entries(card.variant?.options ?? {})
    .filter(([, value]) => String(value ?? '').trim())
    .map(([key, value]) => `${key}: ${String(value).trim()}`)
  const detail = options.length > 0 ? options.join(' | ') : card.variant?.name ?? ''
  const open = card.variant ? [] : (card.activeVariants ?? []).filter((variant) => isVariantSellable(card.product, variant))
  const prices = open.map((variant) => variantSellingPrice(card.product.base_price, variant))
  const lowest = prices.length > 0 ? Math.min(...prices) : card.price
  const price = `${prices.some((amount) => amount !== lowest) ? 'From ' : ''}${formatMoney(lowest, currency)}`
  return [card.product.name, price, detail, ...(link ? ['', card.url] : [])]
    .filter((line, index) => line || index === 3)
    .join('\n')
}

/** On with the inbox agent. INBOX_AI_ENGINE=classic goes back to the previous reply code. */
export function salesAgentEnabled(): boolean {
  const provider = (process.env.LLM_PROVIDER ?? '').toLowerCase()
  return (
    process.env.INBOX_AI_AGENT === '1' &&
    (provider === 'openai' || provider === 'gemini') &&
    (process.env.INBOX_AI_ENGINE ?? '').trim().toLowerCase() !== 'classic'
  )
}
