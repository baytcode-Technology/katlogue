import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { isVariantSellable } from '../../products/utils/product-inventory.js'
import { bestPhoto, photoOption, valueOf } from './option-photos.js'
import { buyId, nextOptionChoice, optionNames, optionsId, priceLabel } from './order-buttons.js'

const MAX_CARDS = 10
const MAX_VALUES = 5

export type ShownItem = { item: { product: Product; variants: ProductVariant[]; category?: string | null }; variant: ProductVariant | null }

export type ProductCard = {
  id: string
  /** Product name, with the option the card is about. */
  title: string
  /** Price, and what there is to choose from. */
  text: string
  photo: string | null
  productId: number
  variantId: number | null
  /** Which of the given items this card belongs to. */
  from: number
}

const OPTION_WORDS = /\bcolou?rs?\b|\bcolers?\b|\bshades?\b|\bdesigns?\b|\bpatterns?\b|\bprints?\b|\bniram\w*|\brang\w{0,2}\b|നിറ|കളർ|रंग|நிற/iu

const asWords = (text: string) => ` ${text.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()} `
const names = (text: string, value: string) => value.trim().length > 2 && asWords(text).includes(asWords(value))

/** "M" and "34" are sizes they typed; the s in "it's" is not. */
const namesShort = (text: string, value: string) =>
  value.trim().length === 1
    ? new RegExp(`(?<![\\p{L}\\p{N}'’])${value.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\p{L}\\p{N}])`, 'u').test(text)
    : asWords(text).includes(asWords(value))

/** "any other colours": they want to see what a product comes in, whatever the photos differ by. */
export const asksForOptions = (text: string, option: string | null) =>
  OPTION_WORDS.test(text) || (option != null && (names(text, option) || names(text, `${option}s`)))

const sellableOf = ({ product, variants }: ShownItem['item']) =>
  variants.filter((variant) => variant.is_active && isVariantSellable(product, variant))

/** "Colour: Black, White · Size: S, M", so nobody has to ask. */
function optionLine(variants: ProductVariant[], all: ProductVariant[]): string {
  return optionNames(all)
    .map((name) => {
      const values = [...new Set(variants.map((variant) => valueOf(variant, name)).filter(Boolean))]
      const more = values.length > MAX_VALUES ? ` +${values.length - MAX_VALUES}` : ''
      return values.length > 0 ? `${name}: ${values.slice(0, MAX_VALUES).join(', ')}${more}` : ''
    })
    .filter(Boolean)
    .join(' · ')
}

/**
 * The cards for these products. A product gets one card per colour when they ask for colours, and the
 * card of the colour they named; otherwise one card that says what it comes in.
 */
export function productCards(shown: ShownItem[], asked: string, money: (amount: number) => string): ProductCard[] {
  const perItem = shown.map(({ item, variant }, from): ProductCard[] => {
    const { product, variants } = item
    const productId = Number(product.id)
    const sellable = sellableOf(item)
    const choice = nextOptionChoice(product, sellable, money, undefined, { all: variants })
    if (choice.kind === 'photos') {
      const pictured = photoOption(variants)!
      // A colour was picked for them, but the size on that variant is only a guess: let them choose it.
      const guessed =
        variant && optionNames(variants).some((name) => name !== pictured && valueOf(variant, name) && !namesShort(asked, valueOf(variant, name)))
      const same = guessed
        ? choice.rows.filter((row) => !row.only && valueOf(row.variant, pictured).toLowerCase() === valueOf(variant, pictured).toLowerCase())
        : []
      if (!variant || same.length > 0) {
        const named = choice.rows.filter((row) => row.photo && names(asked, row.title))
        const rows = same.length > 0 ? same : named.length > 0 ? named : asksForOptions(asked, pictured) ? choice.rows : []
        if (rows.length > 0) {
          return rows.map((row) => ({
            id: row.id,
            title: `${product.name} — ${row.title}`,
            text: row.description ?? '',
            photo: row.photo,
            productId,
            variantId: row.only ? Number(row.variant.id) : null,
            from,
          }))
        }
      }
    }
    const only = variant ?? (sellable.length === 1 ? sellable[0] : null)
    return [
      {
        id: only ? buyId(productId, Number(only.id)) : sellable.length === 0 ? buyId(productId, null) : optionsId(productId),
        title: [product.name, variant?.name].filter(Boolean).join(' — '),
        text: [priceLabel(product, variant ? [variant] : sellable, money), variant ? '' : optionLine(sellable, variants)].filter(Boolean).join('\n'),
        photo: bestPhoto(product, variants, variant),
        productId,
        variantId: variant ? Number(variant.id) : null,
        from,
      },
    ]
  })
  // Ten cards fit in one message: every product keeps its first ones.
  const kept = new Set<ProductCard>()
  for (let i = 0; kept.size < MAX_CARDS && perItem.some((cards) => cards.length > i); i += 1) {
    for (const cards of perItem) if (cards[i] && kept.size < MAX_CARDS) kept.add(cards[i])
  }
  return perItem.flat().filter((card) => kept.has(card))
}
