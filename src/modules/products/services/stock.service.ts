import { AppError } from '../../../shared/errors/app.error.js'
import { changeStock, type StockTarget } from '../repositories/stock.repository.js'
import type { ProductVariant } from '../types/product-variant.types.js'
import type { Product } from '../types/product.types.js'
import {
  shouldDecrementProductStock,
  shouldDecrementVariantStock,
} from '../utils/product-inventory.js'

export type StockLine = { product: Product; variant: ProductVariant | null; quantity: number }

type Change = { target: StockTarget; quantity: number; label: string }

/** One change per item, in a fixed order, so the same item on two lines is counted together. */
function toChanges(lines: StockLine[]): Change[] {
  const changes = new Map<string, Change>()
  for (const { product, variant, quantity } of lines) {
    const tracked = variant
      ? shouldDecrementVariantStock(product, variant)
      : shouldDecrementProductStock(product)
    if (!tracked) continue
    const target: StockTarget = variant
      ? { table: 'product_variants', id: variant.id }
      : { table: 'products', id: product.id }
    const key = `${target.table}:${target.id}`
    const existing = changes.get(key)
    changes.set(key, {
      target,
      quantity: (existing?.quantity ?? 0) + quantity,
      label: variant ? `${product.name} (${variant.name})` : product.name,
    })
  }
  return [...changes.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([, change]) => change)
}

async function giveBack(changes: Change[]): Promise<void> {
  for (const change of changes) {
    try {
      await changeStock(change.target, change.quantity, true)
    } catch (err) {
      // Keep going, so one failure does not leave the other items short as well.
      console.error(
        '[stock] could not give back %d of %s %d',
        change.quantity,
        change.target.table,
        change.target.id,
        err instanceof Error ? err.message : err
      )
    }
  }
}

/**
 * Takes stock for every line or for none. Quantities may be negative, which gives stock back.
 * Returns a function that undoes it, for when a later step of the order fails.
 */
export async function takeStock(
  lines: StockLine[],
  options: { allowNegative: boolean }
): Promise<() => Promise<void>> {
  const done: Change[] = []
  try {
    for (const change of toChanges(lines)) {
      if (change.quantity === 0) continue
      const ok = await changeStock(change.target, -change.quantity, options.allowNegative)
      if (!ok) {
        throw new AppError(400, `Insufficient stock for ${change.label}`, 'INSUFFICIENT_STOCK')
      }
      done.push(change)
    }
  } catch (err) {
    await giveBack(done)
    throw err
  }
  return () => giveBack(done)
}
