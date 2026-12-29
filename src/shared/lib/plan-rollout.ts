import { supabaseAdmin } from '../../config/supabase.js'

const CACHE_MS = 30_000

let cachedReady: boolean | null = null
let cachedAt = 0

function isMissingSilverGoldSchema(message: string): boolean {
  const text = message.toLowerCase()
  return (
    text.includes('preset_replies_enabled') ||
    text.includes('store_reply_rules') ||
    text.includes('schema cache') ||
    text.includes('does not exist')
  )
}

/** Silver/Gold writes stay off until migration 075 is applied. */
export async function areSilverGoldPlansReady(): Promise<boolean> {
  const now = Date.now()
  if (cachedReady != null && now - cachedAt < CACHE_MS) return cachedReady

  const { error } = await supabaseAdmin.from('stores').select('preset_replies_enabled').limit(1)
  cachedReady = !error
  cachedAt = now

  if (error && !isMissingSilverGoldSchema(error.message ?? '')) {
    console.warn('[plans] Silver/Gold schema check failed', error.message)
  }

  return cachedReady
}

export function resetSilverGoldPlanCache(): void {
  cachedReady = null
  cachedAt = 0
}
