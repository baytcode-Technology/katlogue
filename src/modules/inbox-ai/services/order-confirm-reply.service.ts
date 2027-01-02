import { detectLanguageAndScript } from '../../../shared/lib/detect-language-script.js'
import { completeWithFallback, FALLBACK_MESSAGE } from '../../../shared/llm/index.js'
import { formatMoney } from '../../../shared/utils/storefront.js'
import type { Order, OrderItem } from '../../orders/types/order.types.js'
import type { Store } from '../../stores/types/store.types.js'
import { hasAiAccess } from '../../../shared/lib/subscription.js'
import { parseOrderItemSnapshot } from './build-order-reply.service.js'
import { readStoreOrderConfirmReply } from '../lib/order-confirm-persist.js'

export const DEFAULT_ORDER_CONFIRM_REPLY =
  'Got it — order {order_number} is in. {items}. Total {total}. {fulfillment}'

const PLACEHOLDER_PATTERN = /\{(order_number|items|total|fulfillment)\}/g

const PLACEHOLDER_TO_FACT = {
  order_number: 'orderNumber',
  items: 'items',
  total: 'total',
  fulfillment: 'fulfillment',
} as const

export type OrderConfirmFacts = {
  orderNumber: string
  items: string
  total: string
  fulfillment: string
}

export function formatOrderConfirmItems(items: OrderItem[]): string {
  if (items.length === 0) return 'your items'
  return items
    .map((item) => {
      const parsed = parseOrderItemSnapshot(item)
      const name = parsed.variantName
        ? `${parsed.productName} (${parsed.variantName})`
        : parsed.productName
      return item.quantity > 1 ? `${item.quantity}x ${name}` : name
    })
    .join(', ')
}

export function formatOrderConfirmFulfillment(order: Order): string {
  const type = order.fulfillment_type ?? order.shipping_method
  if (type === 'pickup') return "We'll keep it ready for pickup."
  if (type === 'local_delivery') return "We'll deliver to your address."
  if (type === 'dine_in') {
    const table =
      order.shipping_address && typeof order.shipping_address === 'object'
        ? String((order.shipping_address as Record<string, unknown>).table_number ?? '').trim()
        : ''
    return table ? `We'll prepare it for table ${table}.` : "We'll prepare it for dine-in."
  }
  // The day the shop's own delivery settings gave this order.
  const by = /^\d{4}-\d{2}-\d{2}/.test(order.promised_by ?? '') ? new Date(`${order.promised_by!.slice(0, 10)}T00:00:00Z`) : null
  const date = by && !Number.isNaN(by.getTime()) ? by.toLocaleDateString('en-GB', { day: 'numeric', month: 'long', timeZone: 'UTC' }) : ''
  return `${date ? `Expected delivery by ${date}. ` : ''}We'll update you once it ships.`
}

export function buildOrderConfirmFacts(
  order: Order,
  items: OrderItem[],
  currency?: string | null
): OrderConfirmFacts {
  return {
    orderNumber: order.order_number,
    items: formatOrderConfirmItems(items),
    total: formatMoney(Number(order.total) || 0, currency ?? undefined),
    fulfillment: formatOrderConfirmFulfillment(order),
  }
}

export function fillOrderConfirmReply(
  template: string | null | undefined,
  facts: OrderConfirmFacts
): string {
  const source = template?.trim() || DEFAULT_ORDER_CONFIRM_REPLY
  const hasPlaceholder = /\{(order_number|items|total|fulfillment)\}/.test(source)
  const filled = source.replace(
    PLACEHOLDER_PATTERN,
    (_, key: keyof typeof PLACEHOLDER_TO_FACT) => facts[PLACEHOLDER_TO_FACT[key]]
  )
  if (hasPlaceholder) return filled.replace(/\s+/g, ' ').trim()
  return `${filled} Order ${facts.orderNumber}: ${facts.items}. Total ${facts.total}. ${facts.fulfillment}`
    .replace(/\s+/g, ' ')
    .trim()
}

function resolveConfirmLanguage(input: {
  customerText?: string | null
  storeLanguage?: string | null
}): string {
  const detected = input.customerText?.trim()
    ? detectLanguageAndScript(input.customerText).language
    : 'English'
  if (detected !== 'English') return detected
  return input.storeLanguage?.trim() || 'English'
}

export async function buildLocalizedOrderConfirmReply(input: {
  store: Store
  order: Order
  items: OrderItem[]
  customerText?: string | null
}): Promise<string> {
  const facts = buildOrderConfirmFacts(input.order, input.items, input.store.currency)
  const filled = fillOrderConfirmReply(readStoreOrderConfirmReply(input.store), facts)
  if (!hasAiAccess(input.store)) return filled

  const language = resolveConfirmLanguage({
    customerText: input.customerText,
    storeLanguage: input.store.ai_language,
  })
  if (language === 'English') return filled

  const rewritten = await completeWithFallback(
    [
      'Rewrite the shop order confirmation in the requested language.',
      'Keep every fact exactly: order number, item names, quantities, total, and fulfillment line.',
      'Do not add products, prices, or promises that are not in the source text.',
      'Return only the rewritten confirmation, with no quotes or labels.',
    ].join(' '),
    [
      {
        role: 'user',
        content: `Language: ${language}\nSource:\n${filled}`,
      },
    ]
  )

  const text = rewritten.trim()
  if (!text || text === FALLBACK_MESSAGE) return filled
  return text
}
