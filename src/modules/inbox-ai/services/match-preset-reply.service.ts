import { listReplyRules, type StoreReplyRule } from '../repositories/reply-rule.repository.js'

export function normalizeReplyMatchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function matchPresetReplyText(
  customerText: string,
  rules: Array<Pick<StoreReplyRule, 'match_text' | 'reply_text' | 'enabled' | 'sort_order' | 'id'>>
): string | null {
  const haystack = normalizeReplyMatchText(customerText)
  if (!haystack) return null

  const enabled = rules
    .filter((rule) => rule.enabled)
    .slice()
    .sort((a, b) => {
      if (a.sort_order !== b.sort_order) return a.sort_order - b.sort_order
      return b.match_text.length - a.match_text.length
    })

  for (const rule of enabled) {
    const needle = normalizeReplyMatchText(rule.match_text)
    if (!needle) continue
    if (haystack === needle || haystack.includes(needle)) {
      return rule.reply_text.trim()
    }
  }

  return null
}

export async function findPresetReplyForStore(
  storeId: number,
  customerText: string
): Promise<string | null> {
  const rules = await listReplyRules(storeId)
  return matchPresetReplyText(customerText, rules)
}
