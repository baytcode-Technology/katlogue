import { supabaseAdmin } from '../../../config/supabase.js'
import { AppError } from '../../../shared/errors/app.error.js'

export type StockTarget = { table: 'products' | 'product_variants'; id: number }

const MAX_TRIES = 40

/**
 * Adds `delta` to a stock number without losing another order's change: the row is only
 * written while it still holds the number that was read, otherwise it is read again.
 * Returns false, changing nothing, when there is not enough stock.
 */
export async function changeStock(
  target: StockTarget,
  delta: number,
  allowNegative: boolean
): Promise<boolean> {
  for (let attempt = 0; attempt < MAX_TRIES; attempt += 1) {
    const { data: row, error: readError } = await supabaseAdmin
      .from(target.table)
      .select('stock_qty')
      .eq('id', target.id)
      .maybeSingle()
    if (readError) throw new AppError(400, readError.message, 'STOCK_UPDATE_FAILED')
    if (!row) throw new AppError(404, 'Product not found', 'PRODUCT_NOT_FOUND')

    const current = Number(row.stock_qty)
    const next = current + delta
    if (delta < 0 && next < 0 && !allowNegative) return false

    const { data: written, error } = await supabaseAdmin
      .from(target.table)
      .update({
        stock_qty: next,
        ...(target.table === 'products' ? { updated_at: new Date().toISOString() } : {}),
      })
      .eq('id', target.id)
      .eq('stock_qty', current)
      .select('id')
    if (error) throw new AppError(400, error.message, 'STOCK_UPDATE_FAILED')
    if (written && written.length > 0) return true

    await new Promise((resolve) => setTimeout(resolve, Math.random() * 25))
  }
  throw new AppError(409, 'This item is very busy right now. Please try again.', 'STOCK_BUSY')
}
