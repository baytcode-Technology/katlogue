import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { isVariantSellable } from '../../products/utils/product-inventory.js'

export const valueOf = (variant: ProductVariant, name: string) => String(variant.options?.[name] ?? '').trim()
const key = (variant: ProductVariant, name: string) => valueOf(variant, name).toLowerCase()
const ownPhoto = (variant: ProductVariant) => variant.image_url?.trim() || null

/** The option the photos differ by, such as colour. Null when the shop has no photos of single options. */
export function photoOption(variants: ProductVariant[]): string | null {
  const names = [...new Set(variants.flatMap((variant) => Object.keys(variant.options ?? {})))]
  const size = (name: string) => (/size/i.test(name) ? 1 : 0)
  const differing = names
    .sort((a, b) => size(a) - size(b))
    .map((name) => {
      const photos = new Map<string, Set<string>>()
      for (const variant of variants) {
        const photo = ownPhoto(variant)
        if (photo && valueOf(variant, name)) photos.set(key(variant, name), (photos.get(key(variant, name)) ?? new Set()).add(photo))
      }
      const sets = [...photos.values()]
      return {
        name,
        differs: sets.length > 1 && new Set(sets.flatMap((set) => [...set])).size > 1,
        /** One photo per value: this option is exactly what the photos are about. */
        exact: sets.every((set) => set.size === 1),
      }
    })
    .filter((row) => row.differs)
  return (differing.find((row) => row.exact) ?? differing[0])?.name ?? null
}

/** Photo of this variant, or of another size in the same colour. Never one of another colour. */
export function photoOfVariant(variants: ProductVariant[], variant: ProductVariant): string | null {
  const own = ownPhoto(variant)
  const name = own ? null : photoOption(variants)
  if (!name || !valueOf(variant, name)) return own
  const same = variants.find((row) => ownPhoto(row) && key(row, name) === key(variant, name))
  return same ? ownPhoto(same) : null
}

/** The photo to send for a product, or for one variant of it. */
export function bestPhoto(product: Product, variants: ProductVariant[], variant: ProductVariant | null): string | null {
  const main = product.thumbnail_url?.trim() || product.images?.[0]?.trim() || null
  if (variant) return photoOfVariant(variants, variant) ?? main
  const name = photoOption(variants)
  const left = name ? variants.filter((row) => row.is_active && isVariantSellable(product, row)) : []
  // Only one colour is left: its photo, not the main one that may show another.
  return name && left.length > 0 && new Set(left.map((row) => key(row, name))).size === 1
    ? photoOfVariant(variants, left[0]) ?? main
    : main
}

/** What a photo we sent shows, for the AI, which cannot see it. Undefined when it makes no difference. */
export function photoShows(variants: ProductVariant[], photo: string | null | undefined): string | undefined {
  const name = photoOption(variants)
  if (!photo || !name) return undefined
  const values = [...new Set(variants.filter((row) => ownPhoto(row) === photo).map((row) => valueOf(row, name)))]
  return values.length > 0 ? `${name} ${values.join(', ')}` : `main photo only, not a particular ${name}`
}

/** Values that have a photo of their own, such as "Colour: Black, White". */
export function photosFor(variants: ProductVariant[]): string | undefined {
  const name = photoOption(variants)
  if (!name) return undefined
  return `${name}: ${[...new Set(variants.filter(ownPhoto).map((row) => valueOf(row, name)).filter(Boolean))].join(', ')}`
}
