import { isSimpleProductSellable, isVariantSellable } from '../../products/utils/product-inventory.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import type { CatalogItem } from '../agent/sales-agent-catalog.js'

/** Products without a category, and the whole shop. */
export const NO_CATEGORY = 'none'
export const ALL_PRODUCTS = 'all'

export type CategoryGroup = { id: string; name: string; items: CatalogItem[] }

export const sellableVariants = ({ product, variants }: CatalogItem): ProductVariant[] =>
  variants.filter((variant) => variant.is_active && isVariantSellable(product, variant))

const inStock = (item: CatalogItem) =>
  item.variants.length > 0 ? sellableVariants(item).length > 0 : isSimpleProductSellable(item.product)

/** Categories that have something to sell now, the fullest first. Products without one come last. */
export function categoryGroups(catalog: CatalogItem[]): CategoryGroup[] {
  const groups = new Map<string, CategoryGroup>()
  for (const item of catalog.filter(inStock)) {
    const id = item.category && item.product.category_id != null ? String(item.product.category_id) : NO_CATEGORY
    const group = groups.get(id) ?? { id, name: id === NO_CATEGORY ? 'Others' : item.category!, items: [] }
    group.items.push(item)
    groups.set(id, group)
  }
  return [...groups.values()].sort(
    (a, b) => Number(a.id === NO_CATEGORY) - Number(b.id === NO_CATEGORY) || b.items.length - a.items.length
  )
}

/** What can be sold in a category, best sellers first, then the newest. */
export function productsToShow(catalog: CatalogItem[], category: string, sold: Map<number, number>): CatalogItem[] {
  const groups = categoryGroups(catalog)
  const items = category === ALL_PRODUCTS ? groups.flatMap((group) => group.items) : groups.find((group) => group.id === category)?.items ?? []
  const count = (item: CatalogItem) => sold.get(Number(item.product.id)) ?? 0
  return [...items].sort(
    (a, b) => count(b) - count(a) || String(b.product.created_at ?? '').localeCompare(String(a.product.created_at ?? ''))
  )
}
