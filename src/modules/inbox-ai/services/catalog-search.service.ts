import {
  buildStorefrontOrigin,
  buildStorefrontProductUrl,
  formatMoney,
  getPublicStorefrontBaseDomain,
} from '../../../shared/utils/storefront.js'
import type { Store } from '../../stores/types/store.types.js'
import * as categoryRepository from '../../categories/repositories/category.repository.js'
import { findActiveProductsByStoreId } from '../../products/repositories/product.repository.js'
import { findVariantsByProductIds } from '../../products/repositories/product-variant.repository.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import {
  isProductSellable,
  isSimpleProductSellable,
  isVariantSellable,
} from '../../products/utils/product-inventory.js'
import type { ParsedCustomerIntent } from './parse-customer-intent.service.js'

export type VariantBoard = {
  optionKeys: string[]
  optionValues: Record<string, string[]>
  variants: Array<{
    variantId: number
    name: string
    options: Record<string, unknown>
    inStock: boolean
  }>
}

export type CatalogMatch = {
  product: Product
  variant: ProductVariant | null
  price: number
  url: string
  score: number
  /** The chosen variant (or simple product) can be bought now. */
  inStock?: boolean
  /** Some other active variant of this product can be bought now. */
  sellableVariant?: ProductVariant | null
  /** This shop's department for the product. */
  categoryName?: string | null
  variantBoard?: VariantBoard
  activeVariants?: ProductVariant[]
}

export type CatalogSearchFilters = {
  query: string
  color?: string | null
  size?: string | null
  optionValue?: string | null
  categoryName?: string | null
  /** Products already shown in this chat, left out so "another one" finds something new. */
  excludeProductIds?: number[]
}

const MAX_RESULTS = 5
export const MIN_MATCH_SCORE = 25
const CATALOG_SUMMARY_LIMIT = 12
const CATEGORY_MATCH_BOOST = 60
const CATEGORY_CONFLICT_PENALTY = 80

/** Same-item expansions only. Shirt and t-shirt stay different. */
const SAME_ITEM_SYNONYMS: Record<string, string[]> = {
  pants: ['pant', 'pants', 'trouser', 'trousers', 'jeans'],
  tshirts: ['t-shirt', 'tshirt', 'tee-shirt', 'tee', 'tees'],
  shirts: ['shirt', 'shirts'],
  dresses: ['dress', 'dresses'],
  kurtas: ['kurta', 'kurtas'],
  sarees: ['saree', 'sari', 'sarees'],
  tops: ['top', 'tops'],
  jackets: ['jacket', 'jackets'],
  shoes: ['shoe', 'shoes'],
  beanies: ['beanie', 'benny', 'beanies'],
  innerwear: ['innerwear'],
}

function isTshirtCatalogTerm(term: string): boolean {
  return /\bt[- ]?shirts?\b|\btshirts?\b|\btee[- ]?shirts?\b|\btees?\b/i.test(term)
}

function canonicalCatalogCategory(term: string | null | undefined): string | null {
  const lower = term?.toLowerCase().trim()
  if (!lower) return null
  if (lower === 'tshirts' || isTshirtCatalogTerm(lower)) return 'tshirts'
  if (lower === 'shirts') return 'shirts'
  for (const [canonical, words] of Object.entries(SAME_ITEM_SYNONYMS)) {
    if (canonical === 'tshirts' || canonical === 'shirts') continue
    if (canonical === lower || words.some((w) => lower === w)) {
      return canonical
    }
  }
  if (/\bshirts?\b/i.test(lower) && !isTshirtCatalogTerm(lower)) return 'shirts'
  return null
}

function synonymsFor(categoryName: string | null | undefined): string[] {
  const canonical = canonicalCatalogCategory(categoryName)
  if (!canonical) return []
  return SAME_ITEM_SYNONYMS[canonical] ?? []
}

function textHasCategoryWord(text: string, words: string[]): boolean {
  const lower = text.toLowerCase()
  return words.some((w) => {
    const base = w.replace('-', '[- ]?')
    return new RegExp(`\\b${base}s?\\b`, 'i').test(lower)
  })
}

function namesFuzzyMatch(ask: string, name: string): boolean {
  const a = ask.trim().toLowerCase()
  const n = name.trim().toLowerCase()
  if (!a || !n) return false
  const ac = canonicalCatalogCategory(a)
  const nc = canonicalCatalogCategory(n)
  if (ac && nc) return ac === nc
  if (a === n || n.includes(a) || a.includes(n)) return true
  const astem = a.replace(/s$/i, '')
  const nstem = n.replace(/s$/i, '')
  if (astem.length >= 4 && nstem.length >= 4 && astem.slice(0, 4) === nstem.slice(0, 4)) {
    return true
  }
  if (
    astem.length >= 4 &&
    nstem.length >= 4 &&
    Math.abs(astem.length - nstem.length) <= 2 &&
    astem.slice(0, 3) === nstem.slice(0, 3)
  ) {
    return true
  }
  return false
}

function queryTokens(query: string): string[] {
  const q = query
    .toLowerCase()
    .replace(/\bt\s+shirts?\b/g, 't-shirt')
    .replace(/\btshirts?\b/g, 't-shirt')
  return q.split(/\s+/).filter((t) => t.length > 1)
}

export function productMatchesRequestedCategory(
  product: Pick<Product, 'name' | 'description'> & { category_id?: number | null },
  categoryName: string | null | undefined,
  productCategoryName?: string | null
): boolean {
  if (!categoryName) return true
  if (productCategoryName && namesFuzzyMatch(categoryName, productCategoryName)) {
    const canonical = canonicalCatalogCategory(categoryName)
    if (canonical === 'tshirts') {
      return isTshirtCatalogTerm(`${product.name} ${product.description ?? ''}`) ||
        canonicalCatalogCategory(productCategoryName) === 'tshirts'
    }
    if (canonical === 'shirts' && canonicalCatalogCategory(productCategoryName) === 'tshirts') {
      return false
    }
    return true
  }
  const canonical = canonicalCatalogCategory(categoryName)
  const haystack = `${product.name} ${product.description ?? ''}`.toLowerCase()
  if (canonical === 'tshirts') return isTshirtCatalogTerm(haystack)
  if (canonical === 'shirts') return /\bshirts?\b/i.test(haystack) && !isTshirtCatalogTerm(haystack)
  const words = synonymsFor(categoryName)
  if (words.length === 0) {
    return namesFuzzyMatch(categoryName, haystack)
  }
  return textHasCategoryWord(haystack, words)
}

export function resolveEffectiveSearchQuery(
  query: string,
  categoryName?: string | null
): string {
  const trimmed = query.trim()
  const canonicalCategory = canonicalCatalogCategory(categoryName)
  const canonicalQuery = canonicalCatalogCategory(trimmed)
  if (canonicalCategory && canonicalQuery && canonicalCategory !== canonicalQuery) {
    if (canonicalQuery === 'tshirts' || canonicalCategory === 'tshirts') return 't-shirt'
    return canonicalCategory
  }
  if (canonicalQuery === 'tshirts') {
    return trimmed.toLowerCase().includes('t-shirt') || /\bt\s+shirt/i.test(trimmed)
      ? trimmed.replace(/\bt\s+shirts?\b/i, 't-shirt')
      : 't-shirt'
  }
  return trimmed || categoryName?.trim() || ''
}

function categoryAffinityScore(
  product: Pick<Product, 'name' | 'description'>,
  categoryName?: string | null,
  productCategoryName?: string | null
): number {
  if (!categoryName) return 0
  if (productCategoryName && namesFuzzyMatch(categoryName, productCategoryName)) {
    return CATEGORY_MATCH_BOOST
  }
  if (productCategoryName) {
    const want = canonicalCatalogCategory(categoryName)
    const got = canonicalCatalogCategory(productCategoryName)
    if (want && got && want !== got) return -CATEGORY_CONFLICT_PENALTY
  }
  const canonical = canonicalCatalogCategory(categoryName)
  if (!canonical) {
    return namesFuzzyMatch(categoryName, `${product.name} ${product.description ?? ''}`)
      ? CATEGORY_MATCH_BOOST
      : 0
  }
  const haystack = `${product.name} ${product.description ?? ''}`.toLowerCase()
  if (textHasCategoryWord(haystack, SAME_ITEM_SYNONYMS[canonical] ?? [])) {
    return CATEGORY_MATCH_BOOST
  }
  for (const [key, words] of Object.entries(SAME_ITEM_SYNONYMS)) {
    if (key === canonical) continue
    if (textHasCategoryWord(haystack, words)) return -CATEGORY_CONFLICT_PENALTY
  }
  return 0
}

export function scoreProduct(
  product: Pick<Product, 'name' | 'description'> & { category_id?: number | null },
  query: string,
  categoryName?: string | null,
  productCategoryName?: string | null
): number {
  const q = resolveEffectiveSearchQuery(query, categoryName).toLowerCase()
  const name = product.name.toLowerCase()
  const desc = (product.description ?? '').toLowerCase()
  let score = 0
  if (!q) {
    score = 10
  } else if (name === q) {
    score = 100
  } else if (isTshirtCatalogTerm(q) && !isTshirtCatalogTerm(`${name} ${desc}`)) {
    score = 0
  } else if (name.includes(q)) {
    score = 80
  } else if (desc.includes(q)) {
    score = 40
  } else {
    const tokens = queryTokens(q)
    for (const t of tokens) {
      if (t === 't-shirt') {
        if (isTshirtCatalogTerm(name) || isTshirtCatalogTerm(desc)) score += 40
        continue
      }
      if (name.includes(t)) score += 20
      if (desc.includes(t)) score += 5
    }
    if (score === 0 && queryStemsProductName(q, name)) score = 40
  }
  return score + categoryAffinityScore(product, categoryName, productCategoryName)
}

/** This shop's product title, not a global synonym list. Does not treat shirt as t-shirt. */
function queryStemsProductName(query: string, productName: string): boolean {
  const qTokens = queryTokens(query)
  const nNorm = productName
    .toLowerCase()
    .replace(/\bt\s+shirts?\b/g, 't-shirt')
    .replace(/\btshirts?\b/g, 't-shirt')
  const nTokens = nNorm.split(/[^a-z0-9-]+/).filter((t) => t.length > 1)
  for (const qt of qTokens) {
    const qs = qt.replace(/s$/i, '')
    if (qs.length < 4) continue
    for (const nt of nTokens) {
      const ns = nt.replace(/s$/i, '')
      if (ns.length < 4) continue
      if (qs.slice(0, 4) === ns.slice(0, 4)) return true
      if (Math.abs(qs.length - ns.length) <= 2 && qs.slice(0, 3) === ns.slice(0, 3)) return true
    }
  }
  return false
}

export type StoreCatalogSummary = {
  productNames: string[]
  categoryNames: string[]
}

export function filterMatchesByScore(matches: CatalogMatch[]): CatalogMatch[] {
  return matches.filter((m) => m.score >= MIN_MATCH_SCORE)
}

export function pickPrimaryCatalogMatch(
  matches: CatalogMatch[],
  categoryName?: string | null,
  categoryNamesById?: Map<number, string>
): CatalogMatch | null {
  if (matches.length === 0) return null
  const pool = categoryName
    ? matches.filter((m) =>
        productMatchesRequestedCategory(
          m.product,
          categoryName,
          m.categoryName ??
            (m.product.category_id != null ? categoryNamesById?.get(m.product.category_id) : null),
        ),
      )
    : matches
  if (pool.length === 0) return null
  return pool.reduce((best, row) => (row.score > best.score ? row : best))
}

export async function getStoreCatalogSummary(storeId: number): Promise<StoreCatalogSummary> {
  const [products, categories] = await Promise.all([
    findActiveProductsByStoreId(storeId),
    categoryRepository.findCategoriesByStoreId(storeId),
  ])

  const productNames = products
    .slice(0, CATALOG_SUMMARY_LIMIT)
    .map((p) => p.name.trim())
    .filter(Boolean)

  const categoryNames = categories
    .filter((c) => c.is_active)
    .map((c) => c.name.trim())
    .filter(Boolean)

  return { productNames, categoryNames }
}

export function formatAvailableProducts(summary: StoreCatalogSummary): string[] {
  const names = new Set<string>()
  for (const name of summary.productNames) names.add(name)
  for (const name of summary.categoryNames) names.add(name)
  return [...names]
}

export function formatShopCategories(summary: StoreCatalogSummary): string[] {
  return summary.categoryNames.filter(Boolean)
}

function unitPrice(product: Product, variant: ProductVariant | null): number {
  return variantSellingPrice(product.base_price, variant)
}

function shareOrigin(url: string): string | null {
  try {
    return new URL(url).origin
  } catch {
    return null
  }
}

function buildUrl(
  storeSlug: string,
  product: Product,
  variantId?: number | null,
  origin?: string | null
): string {
  return buildStorefrontProductUrl(
    storeSlug,
    getPublicStorefrontBaseDomain(),
    product,
    variantId,
    origin ? { origin } : undefined
  )
}

function normalizeOptionValue(value: unknown): string {
  return String(value ?? '').trim().toLowerCase()
}

export function buildVariantBoard(product: Product, variants: ProductVariant[]): VariantBoard {
  const active = variants.filter((row) => row.is_active)
  const optionValues: Record<string, string[]> = {}
  const rows = active.map((variant) => {
    for (const [key, value] of Object.entries(variant.options ?? {})) {
      const text = String(value ?? '').trim()
      if (!text) continue
      const bucket = optionValues[key] ?? []
      if (!bucket.some((item) => item.toLowerCase() === text.toLowerCase())) bucket.push(text)
      optionValues[key] = bucket
    }
    return {
      variantId: variant.id,
      name: variant.name,
      options: variant.options ?? {},
      inStock: isVariantSellable(product, variant),
    }
  })
  return { optionKeys: Object.keys(optionValues), optionValues, variants: rows }
}

function variantHasAskedValue(variant: ProductVariant, want: string): boolean {
  const needle = want.toLowerCase()
  if (variant.name.toLowerCase().includes(needle)) return true
  return Object.values(variant.options ?? {}).some((value) =>
    normalizeOptionValue(value).includes(needle)
  )
}

function getVariantOptions(variant: ProductVariant): { color: string | null; size: string | null } {
  const opts = variant.options ?? {}
  let color: string | null = null
  let size: string | null = null

  for (const [key, value] of Object.entries(opts)) {
    const k = key.toLowerCase()
    const v = String(value).trim()
    if (k.includes('color') || k.includes('colour')) color = v
    if (k.includes('size')) size = v.toUpperCase()
  }

  return { color, size }
}

function variantMatchesColor(variant: ProductVariant, wantColor: string): boolean {
  const want = wantColor.toLowerCase()
  const { color } = getVariantOptions(variant)
  const variantColor = color?.toLowerCase() ?? ''
  const name = variant.name.toLowerCase()
  if (variantColor === want || variantColor.includes(want) || name.includes(want)) {
    return true
  }
  return Object.values(variant.options ?? {}).some((v) =>
    normalizeOptionValue(v).includes(want)
  )
}

function productMatchesColor(
  product: Product,
  variants: ProductVariant[],
  wantColor: string
): boolean {
  const want = wantColor.toLowerCase()
  const name = product.name.toLowerCase()
  const desc = (product.description ?? '').toLowerCase()
  if (name.includes(want) || desc.includes(want)) return true
  const active = variants.filter((v) => v.is_active)
  return active.some((v) => variantMatchesColor(v, wantColor))
}

function scoreVariant(
  variant: ProductVariant,
  filters: CatalogSearchFilters
): number {
  let score = 0
  const q = filters.query.toLowerCase()
  const { color, size } = getVariantOptions(variant)

  if (filters.color) {
    const want = filters.color.toLowerCase()
    const variantColor = color?.toLowerCase() ?? ''
    const name = variant.name.toLowerCase()
    if (variantColor === want || variantColor.includes(want) || name.includes(want)) {
      score += 50
    } else if (Object.values(variant.options ?? {}).some((v) => normalizeOptionValue(v).includes(want))) {
      score += 40
    } else {
      score -= 30
    }
  }

  if (filters.size) {
    const want = filters.size.toUpperCase()
    const variantSize = size?.toUpperCase() ?? ''
    const nameTokens = variant.name.toUpperCase().split(/[^A-Z0-9]+/)
    if (variantSize === want || nameTokens.includes(want)) {
      score += 40
    } else {
      score -= 20
    }
  }

  const asked = filters.optionValue?.trim()
  if (asked) {
    if (variantHasAskedValue(variant, asked)) score += 50
    else score -= 20
  }

  if (q && variant.name.toLowerCase().includes(q)) score += 15
  if (q) {
    for (const v of Object.values(variant.options ?? {})) {
      if (normalizeOptionValue(v).includes(q)) score += 10
    }
  }

  return score
}

export function pickBestVariant(
  product: Product,
  variants: ProductVariant[],
  filters: CatalogSearchFilters
): ProductVariant | null {
  const active = variants.filter((v) => v.is_active)
  if (active.length === 0) return null

  const eligible = filters.color
    ? active.filter((v) => variantMatchesColor(v, filters.color!))
    : active

  if (filters.color && eligible.length === 0) return null

  const pool = eligible.length > 0 ? eligible : active

  const scored = pool
    .map((variant) => ({
      variant,
      score: scoreVariant(variant, filters),
      sellable: isVariantSellable(product, variant),
    }))
    .sort((a, b) => b.score - a.score || Number(b.sellable) - Number(a.sellable))

  return scored[0]?.variant ?? null
}

export function toMatch(
  storeSlug: string,
  product: Product,
  variant: ProductVariant | null,
  score: number,
  variants: ProductVariant[] = [],
  categoryName: string | null = null,
  origin?: string | null
): CatalogMatch {
  const inStock = variant
    ? isVariantSellable(product, variant)
    : variants.length > 0
      ? isProductSellable(product, variants)
      : isSimpleProductSellable(product)
  const sellableVariant = inStock
    ? null
    : variants.find((v) => v !== variant && isVariantSellable(product, v)) ?? null
  const active = variants.filter((row) => row.is_active)
  return {
    product,
    variant,
    price: unitPrice(product, variant),
    url: buildUrl(storeSlug, product, variant?.id ?? null, origin),
    score,
    inStock,
    sellableVariant,
    categoryName,
    activeVariants: active,
    variantBoard: buildVariantBoard(product, active),
  }
}

export function matchWithVariant(
  storeSlug: string,
  match: CatalogMatch,
  variant: ProductVariant
): CatalogMatch {
  return {
    ...match,
    variant,
    price: unitPrice(match.product, variant),
    url: buildUrl(storeSlug, match.product, variant.id, shareOrigin(match.url)),
    inStock: isVariantSellable(match.product, variant),
    sellableVariant: null,
  }
}

/**
 * Drop a product that cannot be bought. If the best-scoring variant is sold out
 * but another option sells, the card and its option list use only that option.
 */
export function sellableCatalogMatch(storeSlug: string, match: CatalogMatch): CatalogMatch | null {
  const shown = withSellableVariant(storeSlug, match)
  if (shown.inStock === false) return null
  const variants = shown.activeVariants ?? []
  const selling = variants.filter((variant) => isVariantSellable(shown.product, variant))
  if (variants.length > 0 && selling.length === 0) return null
  if (selling.length === variants.length) return shown
  return {
    ...shown,
    activeVariants: selling,
    variantBoard: buildVariantBoard(shown.product, selling),
  }
}

/** Swap a sold-out variant for one that sells, keeping score and link honest. */
export function withSellableVariant(storeSlug: string, match: CatalogMatch): CatalogMatch {
  if (match.inStock !== false || !match.sellableVariant) return match
  const variant = match.sellableVariant
  return {
    ...match,
    variant,
    price: unitPrice(match.product, variant),
    url: buildUrl(storeSlug, match.product, variant.id, shareOrigin(match.url)),
    inStock: true,
    sellableVariant: null,
  }
}

function searchProducts(
  products: Product[],
  variantMap: Map<number, ProductVariant[]>,
  storeSlug: string,
  filters: CatalogSearchFilters,
  categoryNamesById?: Map<number, string>,
  origin?: string | null
): CatalogMatch[] {
  const scored = products
    .map((product) => {
      const variants = variantMap.get(product.id) ?? []
      if (filters.color && !productMatchesColor(product, variants, filters.color)) {
        return null
      }
      const productCategoryName =
        product.category_id != null ? categoryNamesById?.get(product.category_id) ?? null : null
      const productScore = scoreProduct(
        product,
        filters.query,
        filters.categoryName,
        productCategoryName,
      )
      const variant = pickBestVariant(product, variants, filters)
      if (filters.color && !variant) return null
      const variantScore = variant ? scoreVariant(variant, filters) : 0
      const total = productScore + variantScore
      return { product, variant, total }
    })
    .filter((row): row is { product: Product; variant: ProductVariant | null; total: number } => {
      if (row === null || row.total <= 0) return false
      const variants = variantMap.get(row.product.id) ?? []
      return isProductSellable(row.product, variants)
    })
    .sort((a, b) => b.total - a.total)
    .slice(0, MAX_RESULTS)

  return scored.flatMap(({ product, variant, total }) => {
    const match = sellableCatalogMatch(
      storeSlug,
      toMatch(
        storeSlug,
        product,
        variant,
        total,
        variantMap.get(product.id) ?? [],
        product.category_id != null ? categoryNamesById?.get(product.category_id) ?? null : null,
        origin
      )
    )
    return match ? [match] : []
  })
}

export async function searchCatalog(
  storeId: number,
  storeSlug: string,
  currency: string,
  filters: CatalogSearchFilters | string,
  origin?: string | null
): Promise<CatalogMatch[]> {
  const normalized: CatalogSearchFilters =
    typeof filters === 'string' ? { query: filters.trim() } : filters
  const trimmed = resolveEffectiveSearchQuery(normalized.query, normalized.categoryName)
  normalized.query = trimmed
  if (!trimmed && !normalized.color && !normalized.size && !normalized.categoryName) return []

  const [allProducts, categories] = await Promise.all([
    findActiveProductsByStoreId(storeId),
    categoryRepository.findCategoriesByStoreId(storeId),
  ])
  const excluded = new Set((normalized.excludeProductIds ?? []).map(Number))
  const products =
    excluded.size > 0 ? allProducts.filter((p) => !excluded.has(Number(p.id))) : allProducts
  const variantMap = await findVariantsByProductIds(products.map((p) => p.id))
  const categoryNamesById = new Map(categories.map((c) => [c.id, c.name]))

  if (!trimmed && (normalized.color || normalized.size)) {
    const all = products
      .map((product) => {
        const variants = variantMap.get(product.id) ?? []
        if (normalized.color && !productMatchesColor(product, variants, normalized.color)) {
          return null
        }
        const variant = pickBestVariant(product, variants, normalized)
        if (normalized.color && !variant) return null
        const variantScore = variant ? scoreVariant(variant, normalized) : 0
        return variantScore > 0 ? { product, variant, total: variantScore } : null
      })
      .filter((row): row is { product: Product; variant: ProductVariant | null; total: number } =>
        row !== null
      )
    return all
      .filter((row) => row.total > 0 && isProductSellable(row.product, variantMap.get(row.product.id) ?? []))
      .sort((a, b) => b.total - a.total)
      .slice(0, MAX_RESULTS)
      .flatMap(({ product, variant, total }) => {
        const match = sellableCatalogMatch(
          storeSlug,
          toMatch(
            storeSlug,
            product,
            variant,
            total,
            variantMap.get(product.id) ?? [],
            product.category_id != null ? categoryNamesById.get(product.category_id) ?? null : null,
            origin
          )
        )
        return match ? [match] : []
      })
  }

  return searchProducts(products, variantMap, storeSlug, normalized, categoryNamesById, origin)
}

export async function searchCatalogFromIntent(
  storeId: number,
  storeSlug: string,
  currency: string,
  intent: Pick<ParsedCustomerIntent, 'searchQuery' | 'color' | 'size' | 'categoryName'>,
  origin?: string | null
): Promise<CatalogMatch[]> {
  return searchCatalog(
    storeId,
    storeSlug,
    currency,
    {
      query: resolveEffectiveSearchQuery(intent.searchQuery, intent.categoryName),
      color: intent.color,
      size: intent.size,
      categoryName: intent.categoryName,
    },
    origin
  )
}

export async function findBySku(
  storeId: number,
  storeSlug: string,
  currency: string,
  sku: string,
  origin?: string | null
): Promise<CatalogMatch | null> {
  const normalized = sku.trim().toLowerCase()
  if (!normalized) return null

  const products = await findActiveProductsByStoreId(storeId)
  const variantMap = await findVariantsByProductIds(products.map((p) => p.id))

  for (const product of products) {
    const variants = variantMap.get(product.id) ?? []
    if (product.sku?.trim().toLowerCase() === normalized) {
      const variant = pickBestVariant(product, variants, { query: '' })
      return sellableCatalogMatch(
        storeSlug,
        toMatch(storeSlug, product, variant, 100, variants, null, origin)
      )
    }
    const variant = variants.find(
      (v) => v.is_active && v.sku?.trim().toLowerCase() === normalized
    )
    if (variant) {
      if (!isVariantSellable(product, variant)) continue
      return sellableCatalogMatch(
        storeSlug,
        toMatch(storeSlug, product, variant, 100, variants, null, origin)
      )
    }
  }

  return null
}

export async function findByCategoryName(
  storeId: number,
  storeSlug: string,
  currency: string,
  categoryName: string,
  origin?: string | null
): Promise<CatalogMatch[]> {
  const name = categoryName.trim().toLowerCase()
  if (!name) return []

  const categories = await categoryRepository.findCategoriesByStoreId(storeId)
  const category = categories.find(
    (c) => c.is_active && namesFuzzyMatch(name, c.name)
  )
  if (!category) return []

  const products = await findActiveProductsByStoreId(storeId)
  const inCategory = products.filter((p) => p.category_id === category.id)
  const variantMap = await findVariantsByProductIds(inCategory.map((p) => p.id))

  return inCategory
    .filter((product) => isProductSellable(product, variantMap.get(product.id) ?? []))
    .slice(0, MAX_RESULTS)
    .flatMap((product, index) => {
      const variants = variantMap.get(product.id) ?? []
      const variant = pickBestVariant(product, variants, { query: '' })
      const match = sellableCatalogMatch(
        storeSlug,
        toMatch(storeSlug, product, variant, 50 - index, variants, category.name, origin)
      )
      return match ? [match] : []
    })
}

export function getMatchImageUrl(match: CatalogMatch): string | null {
  return (
    match.variant?.image_url?.trim() ||
    match.product.thumbnail_url?.trim() ||
    match.product.images?.[0]?.trim() ||
    null
  )
}

const CAPTION_COLOUR_WORDS = [
  'black',
  'white',
  'beige',
  'cream',
  'grey',
  'gray',
  'blue',
  'green',
  'red',
  'yellow',
  'maroon',
  'purple',
  'brown',
  'pink',
  'navy',
]

export function captionListingTitle(match: CatalogMatch): string {
  const color = match.variant ? getVariantOptions(match.variant).color : null
  let name = match.product.name
  if (color) {
    const shown = color.toLowerCase()
    name = name
      .replace(new RegExp(`\\b(${CAPTION_COLOUR_WORDS.join('|')})\\b`, 'gi'), (word) => {
        const lower = word.toLowerCase()
        if (shown === lower || shown.includes(lower) || lower.includes(shown)) return word
        return ''
      })
      .replace(/\s{2,}/g, ' ')
      .trim()
  }
  if (!match.variant) return name
  const { color: optionColor, size } = getVariantOptions(match.variant)
  const optionBits = [optionColor, size].filter(Boolean)
  if (optionBits.length > 0) return `${name} — ${optionBits.join(' / ')}`
  return `${name} — ${match.variant.name}`
}

function formatVariantDetails(match: CatalogMatch): string {
  const parts: string[] = []
  const { color, size } = match.variant ? getVariantOptions(match.variant) : { color: null, size: null }
  if (color) parts.push(`Color: ${color}`)
  if (size) parts.push(`Size: ${size}`)
  return parts.join(' | ')
}

export function formatProductCaption(match: CatalogMatch, currency: string): string {
  const title = captionListingTitle(match)
  const lines = [title, formatMoney(match.price, currency)]

  const variantDetails = formatVariantDetails(match)
  if (variantDetails) lines.push(variantDetails)

  const sku = match.variant?.sku?.trim() || match.product.sku?.trim()
  if (sku) lines.push(`SKU: ${sku}`)

  lines.push('', match.url)
  return lines.join('\n')
}

export function formatOtherMatches(
  matches: CatalogMatch[],
  currency: string,
  header = 'I also found these:'
): string {
  if (matches.length === 0) return ''

  const lines = matches.map((m) => {
    const title = captionListingTitle(m)
    return `• ${title} — ${formatMoney(m.price, currency)}\n  ${m.url}`
  })

  return `${header}\n\n${lines.join('\n\n')}`
}

export function getStoreHomeUrl(
  storeOrSlug: string | Pick<Store, 'slug' | 'custom_domain' | 'custom_domain_status' | 'public_link_host'>
): string {
  if (typeof storeOrSlug === 'string') {
    return buildStorefrontOrigin({ slug: storeOrSlug })
  }
  return buildStorefrontOrigin({
    slug: storeOrSlug.slug,
    customDomain: storeOrSlug.custom_domain,
    customDomainStatus: storeOrSlug.custom_domain_status,
    publicLinkHost: storeOrSlug.public_link_host,
  })
}
