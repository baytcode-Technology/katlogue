import { detectLanguageAndScript, readsAsEnglish } from '../../../shared/lib/detect-language-script.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'

import { photoOfVariant, photoOption, valueOf } from './option-photos.js'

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
/** Under the cash on delivery summary. */
export const CHANGE = 'cod_change'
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

/** What the photos show first, size last: a size is only useful once the rest is known. */
export function optionNames(variants: ProductVariant[]): string[] {
  const names = [...new Set(variants.flatMap((variant) => Object.keys(variant.options ?? {})))]
  const photo = photoOption(variants)
  const rank = (name: string) => (name === photo ? 0 : /size/i.test(name) ? 2 : 1)
  return names.sort((a, b) => rank(a) - rank(b))
}

export type OptionRow = ChatButton & { description?: string }
export type PhotoRow = OptionRow & { photo: string | null; variant: ProductVariant; only: boolean }
export type OptionChoice =
  | { kind: 'none' }
  | { kind: 'one'; variant: ProductVariant }
  /** One card per colour, or whatever the photos show. */
  | { kind: 'photos'; what: string; rows: PhotoRow[] }
  | { kind: 'pick'; what: string; rows: OptionRow[]; more: boolean; left: ProductVariant[] }

export function priceLabel(
  product: Pick<Product, 'base_price'>,
  variants: ProductVariant[],
  money: (amount: number) => string
): string {
  const prices = variants.map((variant) => variantSellingPrice(product.base_price, variant))
  const lowest = prices.length > 0 ? Math.min(...prices) : product.base_price
  return `${prices.some((price) => price !== lowest) ? 'From ' : ''}${money(lowest)}`
}

/** What to ask next. Photos first, then one question when everything fits in one list, else one option at a time. */
export function nextOptionChoice(
  product: Pick<Product, 'id' | 'base_price'>,
  sellable: ProductVariant[],
  money: (amount: number) => string,
  chosen: { variant: ProductVariant | null; fixed: number } = { variant: null, fixed: 0 },
  /** `all` holds the sold out ones too, so an option keeps its place while stock changes. */
  options: { all?: ProductVariant[]; photos?: boolean } = {}
): OptionChoice {
  const all = options.all ?? sellable
  const names = optionNames(chosen.variant ? [...all, chosen.variant] : all)
  const fixed = chosen.variant ? names.slice(0, chosen.fixed) : []
  const left = sellable.filter((variant) =>
    fixed.every((name) => valueOf(variant, name).toLowerCase() === valueOf(chosen.variant!, name).toLowerCase())
  )
  if (left.length === 0) return { kind: 'none' }
  if (left.length === 1) return { kind: 'one', variant: left[0] }

  const open = names.slice(fixed.length)
  const groupBy = (name: string) => {
    const groups = new Map<string, ProductVariant[]>()
    for (const variant of left) {
      const value = valueOf(variant, name).toLowerCase()
      groups.set(value, [...(groups.get(value) ?? []), variant])
    }
    return [...groups.values()]
  }
  const optId = (variant: ProductVariant, name: string) => `opt:${product.id}:${variant.id}:${names.indexOf(name) + 1}`

  const pictured = options.photos === false ? null : photoOption(all)
  if (pictured && open[0] === pictured) {
    const groups = groupBy(pictured)
    const rest = open.slice(1)
    const rows = groups.map((group): PhotoRow => {
      const values = rest.length === 1 ? [...new Set(group.map((variant) => valueOf(variant, rest[0])).filter(Boolean))] : []
      return {
        id: group.length === 1 ? buyId(Number(product.id), Number(group[0].id)) : optId(group[0], pictured),
        title: valueOf(group[0], pictured) || 'Other',
        description: [priceLabel(product, group, money), values.length > 0 ? `${rest[0]}: ${values.join(', ')}` : ''].filter(Boolean).join('\n'),
        photo: photoOfVariant(all, group[0]),
        variant: group[0],
        only: group.length === 1,
      }
    })
    if (rows.filter((row) => row.photo).length > 1) return { kind: 'photos', what: pictured.toLowerCase(), rows }
  }

  const next = open.find((name) => groupBy(name).length > 1)
  if (left.length <= MAX_ROWS || !next || open.length === 1) {
    return {
      kind: 'pick',
      what: open.length === 1 ? open[0].toLowerCase() : 'option',
      rows: left.slice(0, MAX_ROWS).map((variant) => ({
        id: buyId(Number(product.id), Number(variant.id)),
        title: open.map((name) => valueOf(variant, name)).filter(Boolean).join(' / ') || variant.name,
        description: priceLabel(product, [variant], money),
      })),
      more: left.length > MAX_ROWS,
      left,
    }
  }
  const groups = groupBy(next)
  return {
    kind: 'pick',
    what: next.toLowerCase(),
    rows: groups.slice(0, MAX_ROWS).map(([variant]) => ({ id: optId(variant, next), title: valueOf(variant, next) || 'Other' })),
    more: groups.length > MAX_ROWS,
    left,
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
  browse: 'What are you looking for? Just type it, or tap to see what we have.',
  site: (url: string) => `You can also see everything and order on our website:\n${url}`,
  swipe: 'Swipe to see them all, and tap the one you like.',
  emptyCategory: 'Nothing is left there right now. Please pick another one, or just type what you want.',
  moreProducts: (url: string) => `There is more. You can also see everything with photos on our website:\n${url}`,
  pick: (what: string) => (what === 'option' ? 'Which one would you like?' : `Which ${what} would you like?`),
  swipePick: (what: string) => `Which ${what} do you like? Swipe to see each one.`,
  alsoIn: 'We also have these:',
  good: 'Good choice!',
  orType: 'Not in the list? Just type the one you want.',
  pay: 'How would you like to pay?',
  sameAddress: 'Deliver to the same address as last time?',
  change: 'What would you like to change? Tap one, or just type it.',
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
  browse: 'Enthaanu nokkunnath? Type cheytholu, allenkil thazhe tap cheythu nokku.',
  site: (url) => `Website-il ellaam kaanaam, avide ninnum order cheyyaam:\n${url}`,
  swipe: 'Swipe cheythu nokku, ishtappettath tap cheytholu.',
  emptyCategory: 'Athil ippol onnum illa. Vere onnu nokkamo, allenkil vendath type cheytholu.',
  moreProducts: (url) => `Iniyum undu. Ellaam photo sahitham website-il kaanaam:\n${url}`,
  pick: (what) => (what === 'option' ? 'Ethaanu vendath?' : `Ethu ${what} aanu vendath?`),
  swipePick: (what) => `Ethu ${what} aanu ishtam? Swipe cheythu nokku.`,
  alsoIn: 'Ithum undu:',
  good: 'Nalla choice!',
  orType: 'List-il illenkil vendath type cheytholu.',
  pay: 'Engane pay cheyyum?',
  change: 'Enthaanu maattendath? Onnu tap cheyyu, allenkil type cheytholu.',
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
  browse: 'എന്താണ് നോക്കുന്നത്? ടൈപ്പ് ചെയ്താൽ മതി, അല്ലെങ്കിൽ താഴെ ടാപ്പ് ചെയ്ത് നോക്കൂ.',
  site: (url) => `വെബ്സൈറ്റിൽ എല്ലാം കാണാം, അവിടെനിന്നും ഓർഡർ ചെയ്യാം:\n${url}`,
  swipe: 'സ്വൈപ്പ് ചെയ്ത് നോക്കൂ, ഇഷ്ടപ്പെട്ടത് ടാപ്പ് ചെയ്താൽ മതി.',
  emptyCategory: 'അതിൽ ഇപ്പോൾ ഒന്നും ഇല്ല. വേറെ ഒന്ന് നോക്കാമോ, അല്ലെങ്കിൽ വേണ്ടത് ടൈപ്പ് ചെയ്താൽ മതി.',
  moreProducts: (url) => `ഇനിയും ഉണ്ട്. എല്ലാം ഫോട്ടോ സഹിതം വെബ്സൈറ്റിൽ കാണാം:\n${url}`,
  pick: () => 'ഏതാണ് വേണ്ടത്? താഴെ നിന്ന് തിരഞ്ഞെടുക്കൂ.',
  swipePick: () => 'ഏതാണ് ഇഷ്ടം? സ്വൈപ്പ് ചെയ്ത് നോക്കൂ.',
  alsoIn: 'ഇതും ഉണ്ട്:',
  good: 'നല്ല ചോയ്സ്!',
  orType: 'ലിസ്റ്റിൽ ഇല്ലെങ്കിൽ വേണ്ടത് ടൈപ്പ് ചെയ്താൽ മതി.',
  pay: 'എങ്ങനെ പേ ചെയ്യും?',
  change: 'എന്താണ് മാറ്റേണ്ടത്? ഒന്ന് ടാപ്പ് ചെയ്യൂ, അല്ലെങ്കിൽ ടൈപ്പ് ചെയ്താൽ മതി.',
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
    // "black t shirt M" has no language of its own, so it does not end a chat in Manglish.
    if (language !== 'English' || readsAsEnglish(line, 2)) return EN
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
