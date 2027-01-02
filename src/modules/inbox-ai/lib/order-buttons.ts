import { detectLanguageAndScript } from '../../../shared/lib/detect-language-script.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'

/** WhatsApp limits. */
const MAX_BUTTONS = 3
const MAX_BUTTON_LABEL = 20
const MAX_ROWS = 10
const MAX_ROW_LABEL = 24

export type ChatButton = { id: string; title: string }
/** A product card to swipe to. */
export type ChatCard = { photo: string; text: string; button: ChatButton }
export type ChatList = { button: string; rows: Array<ChatButton & { description?: string }> }

/** CHAT_BUTTONS=all, or store ids such as "3,12". Empty keeps every shop on typed orders. */
export function orderButtonsOn(storeId: number): boolean {
  const value = (process.env.CHAT_BUTTONS ?? '').trim().toLowerCase()
  return value === 'all' || value.split(',').some((id) => id.trim() === String(storeId))
}

export type OrderTap =
  | { kind: 'buy'; productId: number; variantId: number | null }
  /** Options of a product. The first `fixed` option names are already chosen: those of this variant. */
  | { kind: 'options'; productId: number; variantId: number | null; fixed: number }
  | { kind: 'pay'; method: 'upi' | 'cod' }
  | { kind: 'address'; same: boolean }
  | { kind: 'menu'; page: number }
  | { kind: 'category'; category: string; page: number }

export const buyId = (productId: number, variantId: number | null) => `buy:${productId}:${variantId ?? ''}`
export const optionsId = (productId: number) => `opt:${productId}::0`
export const menuId = (page: number) => `menu:${page}`
export const categoryId = (category: string, page: number) => `cat:${category}:${page}`
export const SAME_ADDRESS = 'addr:same'
export const NEW_ADDRESS = 'addr:new'

export function parseOrderTap(id: string): OrderTap | null {
  const buy = /^buy:(\d+):(\d*)$/.exec(id)
  if (buy) return { kind: 'buy', productId: Number(buy[1]), variantId: buy[2] ? Number(buy[2]) : null }
  const options = /^opt:(\d+):(\d*):(\d)$/.exec(id)
  if (options) {
    return {
      kind: 'options',
      productId: Number(options[1]),
      variantId: options[2] ? Number(options[2]) : null,
      fixed: Number(options[3]),
    }
  }
  const menu = /^menu:(\d{1,3})$/.exec(id)
  if (menu) return { kind: 'menu', page: Number(menu[1]) }
  const category = /^cat:(\d+|all|none):(\d{1,3})$/.exec(id)
  if (category) return { kind: 'category', category: category[1], page: Number(category[2]) }
  if (id === 'pay:upi' || id === 'pay:cod') return { kind: 'pay', method: id === 'pay:upi' ? 'upi' : 'cod' }
  if (id === SAME_ADDRESS || id === NEW_ADDRESS) return { kind: 'address', same: id === SAME_ADDRESS }
  return null
}

export const clip = (text: string, max: number) => (text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`)
const valueOf = (variant: ProductVariant, key: string) => String(variant.options?.[key] ?? '').trim()

/** Colour and the like first, size last: a size is only useful once the rest is known. */
function optionNames(variants: ProductVariant[]): string[] {
  const names = [...new Set(variants.flatMap((variant) => Object.keys(variant.options ?? {})))]
  const size = (name: string) => (/size/i.test(name) ? 1 : 0)
  return names.sort((a, b) => size(a) - size(b))
}

export type OptionChoice =
  | { kind: 'none' }
  | { kind: 'one'; variant: ProductVariant }
  | { kind: 'pick'; what: string; rows: Array<ChatButton & { description?: string }>; more: boolean }

/** What to ask next. One question when everything fits in one list, else one option name at a time. */
export function nextOptionChoice(
  product: Pick<Product, 'id' | 'base_price'>,
  sellable: ProductVariant[],
  money: (amount: number) => string,
  chosen: { variant: ProductVariant | null; fixed: number } = { variant: null, fixed: 0 }
): OptionChoice {
  const names = optionNames(chosen.variant ? [...sellable, chosen.variant] : sellable)
  const fixed = chosen.variant ? names.slice(0, chosen.fixed) : []
  const left = sellable.filter((variant) =>
    fixed.every((name) => valueOf(variant, name).toLowerCase() === valueOf(chosen.variant!, name).toLowerCase())
  )
  if (left.length === 0) return { kind: 'none' }
  if (left.length === 1) return { kind: 'one', variant: left[0] }

  const open = names.slice(fixed.length)
  const price = (variant: ProductVariant) => money(variantSellingPrice(product.base_price, variant))
  const next = open.find((name) => new Set(left.map((variant) => valueOf(variant, name).toLowerCase())).size > 1)
  if (left.length <= MAX_ROWS || !next || open.length === 1) {
    return {
      kind: 'pick',
      what: open.length === 1 ? open[0].toLowerCase() : 'option',
      rows: left.slice(0, MAX_ROWS).map((variant) => ({
        id: buyId(Number(product.id), Number(variant.id)),
        title: open.map((name) => valueOf(variant, name)).filter(Boolean).join(' / ') || variant.name,
        description: price(variant),
      })),
      more: left.length > MAX_ROWS,
    }
  }
  const groups = new Map<string, ProductVariant>()
  for (const variant of left) {
    const key = valueOf(variant, next).toLowerCase()
    if (!groups.has(key)) groups.set(key, variant)
  }
  return {
    kind: 'pick',
    what: next.toLowerCase(),
    rows: [...groups.values()].slice(0, MAX_ROWS).map((variant) => ({
      id: `opt:${product.id}:${variant.id}:${names.indexOf(next) + 1}`,
      title: valueOf(variant, next) || 'Other',
    })),
    more: groups.size > MAX_ROWS,
  }
}

/** Buttons when they fit, because they need one tap less than a list. */
export function asButtonsOrList(
  rows: Array<ChatButton & { description?: string }>,
  what: string
): { buttons: ChatButton[] } | { list: ChatList } {
  const unique = new Set(rows.map((row) => row.title.toLowerCase())).size === rows.length
  if (rows.length <= MAX_BUTTONS && unique && rows.every((row) => row.title.length <= MAX_BUTTON_LABEL)) {
    return { buttons: rows.map(({ id, title }) => ({ id, title })) }
  }
  return {
    list: {
      button: clip(`Choose ${what}`, MAX_BUTTON_LABEL),
      rows: rows.map((row) => ({
        id: row.id,
        title: clip(row.title, MAX_ROW_LABEL),
        ...(row.title.length > MAX_ROW_LABEL || row.description
          ? { description: clip([row.title.length > MAX_ROW_LABEL ? row.title : '', row.description].filter(Boolean).join(' · '), 72) }
          : {}),
      })),
    },
  }
}

const EN = {
  order: 'Order this',
  otherOptions: 'Other options',
  chooseOptions: 'Choose option',
  upi: 'Pay by UPI',
  cod: 'Cash on delivery',
  same: 'Same address',
  new: 'New address',
  want: 'I want this',
  more: 'Show more',
  categories: 'All categories',
  seeProducts: 'See products',
  browse: 'What would you like to see? Tap one, or just type what you want.',
  swipe: 'Swipe to see them all, and tap the one you like.',
  emptyCategory: 'Nothing is left there right now. Please pick another one, or just type what you want.',
  moreProducts: (url: string) => `There is more. You can also see everything with photos on our website:\n${url}`,
  pick: (what: string) => `Please choose your ${what}.`,
  orType: 'Not in the list? Just type the one you want.',
  pay: 'How would you like to pay?',
  sameAddress: 'Deliver to the same address as last time?',
  address:
    'Please send your delivery address in one message:\n\nName:\nAddress:\nCity:\nDistrict:\nState:\nPIN code:\nLandmark (if any):',
  missing: (fields: string) => `Please also send: ${fields}.`,
  soldOut: (title: string) => `Sorry, ${title} just sold out.`,
  gone: 'Sorry, that product is not available now. Tell us here what you are looking for.',
  closed: 'That order is no longer open. Tell us here what you would like to buy.',
  placing: 'The order is being placed. Please wait a moment.',
  codLimit: (limit: string) => `Cash on delivery is only for orders up to ${limit}.`,
  website: (url: string) => `Please order this one on our website:\n${url}`,
  tooMany: 'This order already has the most items we can take here. Please finish it first.',
}
export type OrderTexts = typeof EN

const MANGLISH: OrderTexts = {
  ...EN,
  browse: 'Enthaanu kaanendath? Onnu tap cheyyu, allenkil vendath type cheytholu.',
  swipe: 'Swipe cheythu nokku, ishtappettath tap cheytholu.',
  emptyCategory: 'Athil ippol onnum illa. Vere onnu nokkamo, allenkil vendath type cheytholu.',
  moreProducts: (url) => `Iniyum undu. Ellaam photo sahitham website-il kaanaam:\n${url}`,
  pick: (what) => `Ethu ${what} aanu vendath?`,
  orType: 'List-il illenkil vendath type cheytholu.',
  pay: 'Engane pay cheyyum?',
  sameAddress: 'Kazhinja thavanathe address-il thanne ayakkatte?',
  address:
    'Delivery address oru message-il ayakkamo:\n\nName:\nAddress:\nCity:\nDistrict:\nState:\nPIN code:\nLandmark (undenkil):',
  missing: (fields) => `Ithu koodi ayakkamo: ${fields}.`,
  soldOut: (title) => `Sorry, ${title} ippol theernnu poyi.`,
  gone: 'Sorry, aa product ippol illa. Enthaanu vendath ennu parayamo?',
  closed: 'Aa order ippol open alla. Enthaanu vendath ennu parayamo?',
  placing: 'Order place cheyyukayaanu. Oru minute.',
  codLimit: (limit) => `Cash on delivery ${limit} vare ulla order-inu mathrame ullu.`,
  website: (url) => `Ithu website-il order cheyyamo:\n${url}`,
}

const MALAYALAM: OrderTexts = {
  ...EN,
  browse: 'എന്താണ് കാണേണ്ടത്? ഒന്ന് ടാപ്പ് ചെയ്യൂ, അല്ലെങ്കിൽ വേണ്ടത് ടൈപ്പ് ചെയ്താൽ മതി.',
  swipe: 'സ്വൈപ്പ് ചെയ്ത് നോക്കൂ, ഇഷ്ടപ്പെട്ടത് ടാപ്പ് ചെയ്താൽ മതി.',
  emptyCategory: 'അതിൽ ഇപ്പോൾ ഒന്നും ഇല്ല. വേറെ ഒന്ന് നോക്കാമോ, അല്ലെങ്കിൽ വേണ്ടത് ടൈപ്പ് ചെയ്താൽ മതി.',
  moreProducts: (url) => `ഇനിയും ഉണ്ട്. എല്ലാം ഫോട്ടോ സഹിതം വെബ്സൈറ്റിൽ കാണാം:\n${url}`,
  pick: () => 'ഏതാണ് വേണ്ടത്? താഴെ നിന്ന് തിരഞ്ഞെടുക്കൂ.',
  orType: 'ലിസ്റ്റിൽ ഇല്ലെങ്കിൽ വേണ്ടത് ടൈപ്പ് ചെയ്താൽ മതി.',
  pay: 'എങ്ങനെ പേ ചെയ്യും?',
  sameAddress: 'കഴിഞ്ഞ തവണത്തെ അഡ്രസിൽ തന്നെ അയക്കട്ടെ?',
  address:
    'ഡെലിവറി അഡ്രസ് ഒറ്റ മെസ്സേജിൽ അയക്കാമോ:\n\nName:\nAddress:\nCity:\nDistrict:\nState:\nPIN code:\nLandmark (ഉണ്ടെങ്കിൽ):',
  missing: (fields) => `ഇതുകൂടി അയക്കാമോ: ${fields}.`,
  soldOut: (title) => `ക്ഷമിക്കണം, ${title} ഇപ്പോൾ തീർന്നുപോയി.`,
  gone: 'ക്ഷമിക്കണം, ആ പ്രൊഡക്ട് ഇപ്പോൾ ഇല്ല. എന്താണ് വേണ്ടതെന്ന് പറയാമോ?',
  closed: 'ആ ഓർഡർ ഇപ്പോൾ ഓപ്പൺ അല്ല. എന്താണ് വേണ്ടതെന്ന് പറയാമോ?',
  placing: 'ഓർഡർ പ്ലേസ് ചെയ്യുകയാണ്. ഒരു മിനിറ്റ്.',
  codLimit: (limit) => `Cash on delivery ${limit} വരെയുള്ള ഓർഡറിന് മാത്രമേ ഉള്ളൂ.`,
  website: (url) => `ഇത് വെബ്സൈറ്റിൽ ഓർഡർ ചെയ്യാമോ:\n${url}`,
}

/** Texts in the language the customer last typed in. Newest line first. */
export function orderTexts(typedLines: string[]): OrderTexts {
  for (const line of typedLines) {
    const { language, scriptStyle } = detectLanguageAndScript(line)
    if (language === 'Malayalam') return scriptStyle === 'malayalam_script' ? MALAYALAM : MANGLISH
    // A size, a name or "ok" has no language of its own.
    if (line.trim().split(/\s+/).length >= 3) return EN
  }
  return EN
}

export function paymentButtons(methods: { upi: boolean; cod: boolean }): ChatButton[] {
  return [
    ...(methods.upi ? [{ id: 'pay:upi', title: EN.upi }] : []),
    ...(methods.cod ? [{ id: 'pay:cod', title: EN.cod }] : []),
  ]
}

export const ADDRESS_BUTTONS: ChatButton[] = [
  { id: SAME_ADDRESS, title: EN.same },
  { id: NEW_ADDRESS, title: EN.new },
]
