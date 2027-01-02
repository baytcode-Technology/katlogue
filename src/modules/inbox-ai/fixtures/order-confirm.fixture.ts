/**
 * Validates storefront WhatsApp confirmation detection, reply fill, and 24h window.
 * Run: npx tsx src/modules/inbox-ai/fixtures/order-confirm.fixture.ts
 */
import assert from 'node:assert/strict'
import { isCustomerMessagingWindowOpen } from '../../../shared/lib/session-window.js'
import {
  DEFAULT_ORDER_CONFIRM_REPLY,
  fillOrderConfirmReply,
  formatOrderConfirmFulfillment,
  formatOrderConfirmItems,
} from '../services/order-confirm-reply.service.js'
import { isStorefrontOrderConfirmMessage } from '../services/storefront-order-confirm.service.js'
import type { Order, OrderItem } from '../../orders/types/order.types.js'

assert.equal(
  isStorefrontOrderConfirmMessage('Hi, I just placed order JAN26-5. Please confirm.'),
  true
)
assert.equal(isStorefrontOrderConfirmMessage('I just placed order FEB26-12 please confirm'), true)
assert.equal(isStorefrontOrderConfirmMessage('status of order JAN26-5 please'), false)
assert.equal(isStorefrontOrderConfirmMessage('Hi, I just placed an order. Please confirm.'), false)
assert.equal(
  isStorefrontOrderConfirmMessage(
    [
      '*JAN26-5*',
      '*1× Linen Shirt*',
      '  ↳ Md / Green',
      'Item total: ₹566.00 (Qty: 1)',
      'Delivery: ₹0.00',
      'Total: ₹566.00',
      'Customer: Muhammed Nuaim 7736230788',
      'Service: Local delivery',
      'Payment: Cash on delivery (Pending)',
      '',
      'Hi, I just placed order JAN26-5. Please confirm.',
    ].join('\n'),
  ),
  true
)

const items: OrderItem[] = [
  {
    id: 1,
    order_id: 10,
    product_id: 2,
    variant_id: 3,
    quantity: 2,
    unit_price: 100,
    total_price: 200,
    snapshot: { product: { name: 'Shirt' }, variant: { name: 'M' } },
  },
]

assert.equal(formatOrderConfirmItems(items), '2x Shirt (M)')

const pickupOrder = {
  order_number: 'JAN26-5',
  fulfillment_type: 'pickup',
  shipping_method: null,
  shipping_address: {},
} as Order
assert.equal(formatOrderConfirmFulfillment(pickupOrder), "We'll keep it ready for pickup.")
const shipped = { ...pickupOrder, fulfillment_type: null, shipping_method: null } as Order
assert.equal(formatOrderConfirmFulfillment({ ...shipped, promised_by: '2027-01-07' }), "Expected delivery by 7 January. We'll update you once it ships.")
assert.equal(formatOrderConfirmFulfillment({ ...shipped, promised_by: null }), "We'll update you once it ships.")

const filled = fillOrderConfirmReply(DEFAULT_ORDER_CONFIRM_REPLY, {
  orderNumber: 'JAN26-5',
  items: '2x Shirt (M)',
  total: '₹200',
  fulfillment: "We'll keep it ready for pickup.",
})
assert.equal(
  filled,
  "Got it — order JAN26-5 is in. 2x Shirt (M). Total ₹200. We'll keep it ready for pickup."
)

const custom = fillOrderConfirmReply('Thanks from our shop.', {
  orderNumber: 'JAN26-5',
  items: '2x Shirt (M)',
  total: '₹200',
  fulfillment: "We'll keep it ready for pickup.",
})
assert.match(custom, /Thanks from our shop/)
assert.match(custom, /JAN26-5/)
assert.match(custom, /2x Shirt \(M\)/)
assert.match(custom, /₹200/)

assert.equal(isCustomerMessagingWindowOpen(null), false)
assert.equal(isCustomerMessagingWindowOpen(new Date().toISOString()), true)
assert.equal(
  isCustomerMessagingWindowOpen(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString()),
  false
)

console.log('order-confirm fixture ok')
