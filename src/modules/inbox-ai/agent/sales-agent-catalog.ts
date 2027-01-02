import * as categoryRepository from '../../categories/repositories/category.repository.js'
import { findActiveProductsByStoreId } from '../../products/repositories/product.repository.js'
import { findVariantsByProductIds } from '../../products/repositories/product-variant.repository.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'

/** One product of this shop with only its active variants. */
export type CatalogItem = {
  product: Product
  variants: ProductVariant[]
  category: string | null
}

const RESULTS_PER_PAGE = 8
/** Weaker hits are dropped once something clearly better matched. */
const KEEP_RATIO = 0.4

export async function loadCatalog(storeId: number): Promise<CatalogItem[]> {
  const [products, categories] = await Promise.all([
    findActiveProductsByStoreId(storeId),
    categoryRepository.findCategoriesByStoreId(storeId),
  ])
  const live = products.filter((product) => product.is_active !== false)
  const variants = await findVariantsByProductIds(live.map((product) => product.id))
  const names = new Map(categories.map((row) => [Number(row.id), row.name.trim()]))
  const inUse = new Set(live.map((product) => Number(product.category_id)))
  const open = categories.filter((row) => row.is_active !== false).map((row) => ({ id: Number(row.id), name: row.name.trim(), used: inUse.has(Number(row.id)) }))
  return live.map((product) => {
    const own = product.category_id != null ? names.get(Number(product.category_id)) ?? null : null
    const guess = own ? null : categoryFromName(product.name, open)
    return {
      product: guess ? { ...product, category_id: guess.id } : product,
      variants: (variants.get(product.id) ?? []).filter((variant) => variant.is_active),
      category: own ?? guess?.name ?? null,
    }
  })
}

/**
 * The category an uncategorised product belongs to by its name, so "Striped Casual Shirt" is not missing
 * from Shirt. Categories with products come first, then the word nearest the end, which names the thing itself.
 */
export function categoryFromName<T extends { name: string; used: boolean }>(productName: string, categories: T[]): T | null {
  const words = searchWords(productName)
  const hits = categories.flatMap((category) => {
    const wanted = searchWords(category.name)
    const at = wanted.map((word) => words.lastIndexOf(word))
    return wanted.length > 0 && at.every((index) => index >= 0) ? [{ category, at: Math.max(...at), size: wanted.length }] : []
  })
  hits.sort((a, b) => Number(b.category.used) - Number(a.category.used) || b.at - a.at || b.size - a.size)
  return hits[0]?.category ?? null
}

function singular(word: string): string {
  if (word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2)
  if (word.length > 3 && word.endsWith('s') && !word.endsWith('ss')) return word.slice(0, -1)
  return word
}

/** Words of any trade and script. "T Shirt" is one word, so it is never the same as "shirt". */
export function searchWords(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/(\d)\s+(kg|gm|g|ml|l|gb|tb|mm|cm|inch|w)\b/g, '$1$2')
    .replace(/(^|[^\p{L}\p{N}])([b-hj-z])[\s-]+(\p{L}{3,})/gu, '$1$2$3')
    .split(/[^\p{L}\p{M}\p{N}.]+/u)
    .map((word) => singular(word.replace(/^\.+|\.+$/g, '')))
    .filter(Boolean)
}

function oneEditApart(a: string, b: string): boolean {
  // Typos rarely change the first letter, and "tshirt" is not a typo of "shirt".
  if (a[0] !== b[0] || Math.abs(a.length - b.length) > 1) return false
  const [short, long] = a.length <= b.length ? [a, b] : [b, a]
  let i = 0
  while (i < short.length && short[i] === long[i]) i += 1
  return short.slice(short.length === long.length ? i + 1 : i) === long.slice(i + 1)
}

function wordMatch(asked: string, word: string): number {
  if (asked === word) return 1
  if (asked.length >= 4 && word.startsWith(asked)) return 0.5
  if (asked.length >= 5 && word.length >= 5 && oneEditApart(asked, word)) return 0.6
  return 0
}

function fieldsOf(item: CatalogItem): Array<{ weight: number; words: string[] }> {
  const options = item.variants.flatMap((variant) => [
    variant.name,
    ...Object.values(variant.options ?? {}).map((value) => String(value ?? '')),
  ])
  const skus = [item.product.sku, ...item.variants.map((variant) => variant.sku)].filter(Boolean)
  return [
    { weight: 4, words: skus.map((sku) => String(sku).toLowerCase()) },
    { weight: 3, words: searchWords(item.product.name) },
    { weight: 3, words: searchWords(item.category ?? '') },
    { weight: 2, words: [...new Set(searchWords(options.join(' ')))] },
    { weight: 1, words: searchWords(item.product.description ?? '') },
  ]
}

export type CatalogSearch = {
  items: CatalogItem[]
  total: number
  /** Words that no product in this shop matches. */
  unmatched: string[]
}

/** Ranks this shop's products by the words asked. An empty query browses everything. */
export function searchItems(catalog: CatalogItem[], query: string, page = 1): CatalogSearch {
  const start = (Math.max(1, page) - 1) * RESULTS_PER_PAGE
  // A SKU like "AB-12" is also matched whole, before it is split into words.
  const whole = query.trim().toLowerCase()
  const sku = /[-/]/.test(whole) ? whole : null
  const words = [...new Set([...searchWords(query), ...(sku ? [sku] : [])])]
  if (words.length === 0) {
    return {
      items: catalog.slice(start, start + RESULTS_PER_PAGE),
      total: catalog.length,
      unmatched: [],
    }
  }

  const scores = catalog.map((item) => {
    const fields = fieldsOf(item)
    return words.map((asked) =>
      Math.max(
        0,
        ...fields.map(
          (field) => field.weight * Math.max(0, ...field.words.map((word) => wordMatch(asked, word)))
        )
      )
    )
  })
  // A word few products share ("linen") says more than one they all share ("shirt").
  const rarity = words.map((_, index) => {
    const hits = scores.filter((row) => row[index] > 0).length
    return hits > 0 ? 1 + Math.log(catalog.length / hits) : 0
  })
  const ranked = catalog
    .map((item, row) => ({
      item,
      score: scores[row].reduce((sum, score, index) => sum + score * rarity[index], 0),
    }))
    .filter((row) => row.score > 0)
    .sort((a, b) => b.score - a.score)
  const kept = ranked.filter((row) => row.score >= ranked[0].score * KEEP_RATIO)
  return {
    items: kept.slice(start, start + RESULTS_PER_PAGE).map((row) => row.item),
    total: kept.length,
    unmatched: words.filter((word, index) => rarity[index] === 0 && word !== sku),
  }
}
