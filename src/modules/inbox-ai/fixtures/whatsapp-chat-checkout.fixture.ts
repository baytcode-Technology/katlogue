/**
 * WhatsApp pay-in-chat decisions. No model and no database.
 * Run: npx tsx src/modules/inbox-ai/fixtures/whatsapp-chat-checkout.fixture.ts
 */
import assert from 'node:assert/strict'
import { SESSION_MAX_AGE_MS, orderConfirmedAfter } from '../services/conversation-history.service.js'
import {
  addressFromCheckoutParse,
  buyQuantity,
  checkoutProductFromUrl,
  checkoutTurnKind,
  emptyAddressDraft,
  isAddressAlreadySaid,
  isBuyPhrase,
  isOldPayment,
  isQuantityReply,
  lastCheckoutProduct,
  nextAddressDraft,
  nextCheckoutClaim,
  parseCommaAddress,
  paymentAmountMatches,
  readImageDecision,
  variantForSize,
  type PendingCheckout,
} from '../pending-checkout.js'

let failed = 0

function test(name: string, fn: () => void): void {
  try {
    fn()
    console.log(`  ok ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL ${name}:`, err instanceof Error ? err.message : err)
  }
}

function waitingCheckout(amountStatus: PendingCheckout['status'] = 'awaiting_proof'): PendingCheckout {
  return {
    status: amountStatus,
    product_id: 42,
    variant_id: 9,
    quantity: 1,
    title: 'Check Shirt',
    address: {
      name: 'Amina',
      phone_number: '919876543210',
      address: '12 Beach Road',
      city: 'Kochi',
      district: 'Ernakulam',
      state: 'Kerala',
      postcode: '682001',
    },
    created_at: new Date().toISOString(),
  }
}

console.log('\n=== WhatsApp chat checkout ===')

test('product id and variant come from the store link', () => {
  const parsed = checkoutProductFromUrl('https://shop.aishopy.io/product/check-shirt-42?variant=9')
  assert.deepEqual(parsed, { productId: 42, variantId: 9 })
  assert.deepEqual(checkoutProductFromUrl('https://shop.aishopy.io/product/check-shirt-42'), {
    productId: 42,
    variantId: null,
  })
})

test('the size they said wins over the card and keeps its colour', () => {
  const rows = [
    { id: 1, name: 'S / Black', options: { Size: 'S', Color: 'Black' } },
    { id: 2, name: 'M / Black', options: { Size: 'M', Color: 'Black' } },
    { id: 3, name: 'M / White', options: { Size: 'M', Color: 'White' } },
  ]
  assert.equal(variantForSize(rows, rows[0], 'M')?.id, 2)
  assert.equal(variantForSize(rows, rows[0], 'XL'), null)
  assert.equal(variantForSize(rows, null, 'M'), null)
})

test('a number next to a quantity word is the count, not the size', () => {
  assert.equal(buyQuantity('black t shirt s size 1 quantity book cheyyahnam'), 1)
  assert.equal(buyQuantity('size 32 2 qty'), 2)
  assert.equal(buyQuantity('size 32 venam'), 1)
  assert.equal(buyQuantity('3 ennam venam'), 3)
})

test('a buy phrase uses the one product link in this visit', () => {
  assert.equal(isBuyPhrase('ok'), false)
  assert.equal(isBuyPhrase('yes'), false)
  assert.equal(isBuyPhrase('venam'), false)
  assert.equal(isBuyPhrase('order cheyyam'), true)
  assert.equal(buyQuantity('venam'), 1)
  assert.equal(buyQuantity('2 venam'), 2)

  const teeCard = {
    role: 'store' as const,
    text: 'Force Men Printed Round Neck Cotton Blend Black T-Shirt\nhttps://eatomatic.co.in/product/force-men-printed-round-neck-cotton-blend-black-t-shirt-21?variant=116',
  }
  assert.equal(isBuyPhrase('enick bood cheyyahnam ith'), true)
  assert.equal(isBuyPhrase('enick t shirt vehnam'), false)
  assert.equal(isBuyPhrase('pants vehnam'), false)
  assert.equal(isBuyPhrase('venam'), false)
  assert.equal(
    isQuantityReply('1', [
      teeCard,
      { role: 'store', text: 'Ith Force Men T-Shirt, size S undu. Ningal entha quantity venam?' },
    ]),
    true
  )
  assert.equal(isBuyPhrase('1'), false)
  assert.equal(buyQuantity('1'), 1)

  const shown = lastCheckoutProduct([
    {
      role: 'store',
      text: 'Also:\nhttps://shop.aishopy.io/product/pant-3\nhttps://shop.aishopy.io/product/shirt-4',
    },
    {
      role: 'store',
      text: 'Check Shirt\nhttps://shop.aishopy.io/product/check-shirt-42?variant=9',
    },
  ])
  assert.deepEqual(shown, {
    productId: 42,
    variantId: 9,
    url: 'https://shop.aishopy.io/product/check-shirt-42?variant=9',
  })
})

test('a photo with no waiting payment is ignored', () => {
  assert.equal(
    readImageDecision({
      checkout: null,
      nowMs: Date.now(),
      isPaymentSuccess: false,
      amount: null,
      catalogTotal: 999,
    }),
    'ignore'
  )
})

test('a payment screenshot with a different amount does not create an order', () => {
  assert.equal(paymentAmountMatches(999, 1000), false)
  assert.equal(
    readImageDecision({
      checkout: waitingCheckout(),
      nowMs: Date.now(),
      isPaymentSuccess: true,
      amount: 1000,
      catalogTotal: 999,
    }),
    'ask_again'
  )
})

test('a matching payment screenshot can create one order', () => {
  assert.equal(paymentAmountMatches(999.4, 999), true)
  assert.equal(
    readImageDecision({
      checkout: waitingCheckout(),
      nowMs: Date.now(),
      isPaymentSuccess: true,
      amount: 999,
      catalogTotal: 999.4,
    }),
    'create'
  )
})

test('a payment made before this order does not create an order', () => {
  const now = Date.parse('2026-12-30T07:20:00Z')
  const old = (day: number, month: number, year: number | null, at = now, zone = 'Asia/Kolkata') =>
    isOldPayment({ day, month, year }, new Date(at).toISOString(), at, zone)
  assert.equal(old(20, 11, 2026), true)
  assert.equal(old(29, 12, 2026), true)
  assert.equal(old(30, 12, 2026), false)
  assert.equal(old(20, 11, null), true)
  assert.equal(old(30, 12, null), false)
  // Just after midnight in India, yesterday is still fine, also across a new year.
  const midnight = Date.parse('2026-12-31T19:00:00Z')
  assert.equal(old(31, 12, null, midnight), false)
  assert.equal(old(31, 12, 2026, midnight), false)
  assert.equal(old(1, 1, 2027, midnight), false)
  assert.equal(old(30, 12, 2026, midnight), true)
  assert.equal(old(30, 12, 2026, now, 'not a zone'), false)
  assert.equal(isOldPayment(null, new Date(now).toISOString(), now, 'Asia/Kolkata'), false)
  const paid = { checkout: waitingCheckout(), nowMs: Date.now(), isPaymentSuccess: true, amount: 999, catalogTotal: 999 }
  assert.equal(readImageDecision({ ...paid, paidOn: { day: 1, month: 1, year: 2020 } }), 'old_payment')
  assert.equal(readImageDecision({ ...paid, paidOn: null }), 'create')
})

test('a second photo cannot claim the same checkout', () => {
  const now = Date.now()
  const first = nextCheckoutClaim(waitingCheckout(), now)
  assert.equal(first?.status, 'creating')
  assert.equal(nextCheckoutClaim(first, now), null)
  const expired = waitingCheckout()
  expired.created_at = new Date(now - SESSION_MAX_AGE_MS - 1000).toISOString()
  assert.equal(nextCheckoutClaim(expired, now), null)
})

test('an address without a PIN is not complete', () => {
  const parsed = addressFromCheckoutParse(
    {
      name: 'Amina',
      address: '12 Beach Road',
      city: 'Kochi',
      district: 'Ernakulam',
      state: 'Kerala',
    },
    '919876543210'
  )
  assert.equal(parsed.ok, false)
  if (!parsed.ok) assert.ok(parsed.missing.includes('PIN'))
})

test('comma address with Alappuzha completes in one shot', () => {
  const text = 'nuaim, mannancherry po, mannancherry, alappuzha, kerala, 688538'
  const comma = parseCommaAddress(text)
  assert.equal(comma?.district.toLowerCase(), 'alappuzha')
  const parsed = nextAddressDraft({
    text,
    previous: null,
    phone: '919876543210',
  })
  assert.equal(parsed.ok, true)
  if (parsed.ok) {
    assert.equal(parsed.address.name, 'nuaim')
    assert.equal(parsed.address.city.toLowerCase(), 'mannancherry')
    assert.equal(parsed.address.district.toLowerCase(), 'alappuzha')
    assert.equal(parsed.address.postcode, '688538')
  }
})

test('district alone merges onto a saved draft', () => {
  const draft = {
    ...emptyAddressDraft('919876543210'),
    name: 'nuaim',
    address: 'mannancherry po',
    city: 'mannancherry',
    state: 'kerala',
    postcode: '688538',
  }
  const incomplete = nextAddressDraft({
    text: 'please check my earlier message for the full home address details',
    previous: draft,
    phone: '919876543210',
    previousMissing: [],
    llmRaw: {
      name: 'nuaim',
      address: 'mannancherry po',
      city: 'mannancherry',
      state: 'kerala',
      postcode: '688538',
      district: '',
    },
  })
  assert.equal(incomplete.ok, false)
  if (!incomplete.ok) assert.ok(incomplete.missing.includes('district'))

  const second = nextAddressDraft({
    text: 'alappuzha',
    previous: draft,
    phone: '919876543210',
    previousMissing: ['district'],
  })
  assert.equal(second.ok, true)
  if (second.ok) assert.equal(second.address.district.toLowerCase(), 'alappuzha')
})

test('i already write that keeps a saved draft', () => {
  const draft = {
    name: 'nuaim',
    phone_number: '919876543210',
    address: 'mannancherry po',
    city: 'mannancherry',
    district: 'alappuzha',
    state: 'kerala',
    postcode: '688538',
  }
  const parsed = nextAddressDraft({
    text: 'i already write that',
    previous: draft,
    phone: '919876543210',
  })
  assert.equal(parsed.ok, true)
  if (parsed.ok) assert.equal(parsed.address.district.toLowerCase(), 'alappuzha')

  const incomplete = nextAddressDraft({
    text: 'i already write that',
    previous: { ...draft, district: '' },
    phone: '919876543210',
  })
  assert.equal(incomplete.ok, false)
  if (!incomplete.ok) {
    assert.ok(incomplete.missing.includes('district'))
    assert.equal(incomplete.draft.name, 'nuaim')
  }
})

test('an order confirmed after the checkout started closes it', () => {
  const started = '2026-12-03T07:46:00.000Z'
  const confirm = {
    role: 'store' as const,
    text: "Got it — order DEC26-5 for Tyzlo Men Regular Fit (S / Maroon) is in. We'll update you once it ships.",
  }
  assert.equal(orderConfirmedAfter([{ ...confirm, at: '2026-12-03T07:47:00.000Z' }], started), true)
  assert.equal(orderConfirmedAfter([{ ...confirm, at: '2026-12-03T07:40:00.000Z' }], started), false)
  assert.equal(
    orderConfirmedAfter([{ role: 'store', text: 'Yes sir, ithu nokku.', at: '2026-12-03T07:50:00.000Z' }], started),
    false
  )
})

test('already booked is not "address already sent"', () => {
  assert.equal(isAddressAlreadySaid('Njan already book cheythu ith enthina'), false)
  assert.equal(isAddressAlreadySaid('i already ordered'), false)
  assert.equal(isAddressAlreadySaid('i already write that'), true)
  assert.equal(isAddressAlreadySaid('njan ezhuthiyallo'), true)
})

test('only an explicit model "other" leaves checkout', () => {
  assert.equal(checkoutTurnKind({ kind: 'other', name: '' }), 'other')
  assert.equal(checkoutTurnKind({ kind: 'checkout', district: 'alappuzha' }), 'checkout')
  assert.equal(checkoutTurnKind({ district: 'alappuzha' }), 'checkout')
  assert.equal(checkoutTurnKind(null), 'checkout')
})

if (failed > 0) {
  console.error(`\n${failed} whatsapp checkout fixture(s) failed`)
  process.exit(1)
}
console.log('\nAll whatsapp checkout fixtures passed.')
