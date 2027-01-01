/**
 * Unfinished online payments give their stock back, and a paid plan is always switched on.
 * Run: npx tsx src/modules/orders/fixtures/unpaid-and-plans.fixture.ts
 * Uses in-memory stand-ins for the database and Razorpay; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createRequire } from 'node:module'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.PAYMENT_ENCRYPTION_KEY = 'test-only-key'
process.env.PADDLE_API_KEY = 'test-only'
process.env.PLATFORM_RAZORPAY_KEY_SECRET = 'platform-secret'

type Row = Record<string, any> & { id: number }
let tables: Record<string, Row[]> = {}
let nextId = 100
/** Return true to make this one request fail. */
let fail: (method: string, table: string, body: any) => boolean = () => false
let hasColumn = true

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function matches(row: Row, key: string, raw: string): boolean {
  if (['select', 'order', 'limit', 'offset', 'columns', 'on_conflict'].includes(key)) return true
  const not = raw.startsWith('not.')
  const value = not ? raw.slice(4) : raw
  const at = value.indexOf('.')
  const [op, want] = [value.slice(0, at), value.slice(at + 1)]
  const have = row[key] ?? null
  const hit =
    op === 'eq' ? String(have) === want
    : op === 'neq' ? String(have) !== want
    : op === 'is' ? String(have) === want
    : op === 'in' ? want.slice(1, -1).split(',').map((item) => item.replace(/"/g, '')).includes(String(have))
    : op === 'gte' ? have !== null && Date.parse(have) >= Date.parse(want)
    : op === 'lte' ? have !== null && Date.parse(have) <= Date.parse(want)
    : op === 'lt' ? have !== null && Date.parse(have) < Date.parse(want)
    : op === 'like' ? new RegExp(`^${want.replace(/%/g, '.*')}$`).test(String(have))
    : assert.fail(`stand-in does not know ${key}=${raw}`)
  return not ? !hit : hit
}

globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 3))
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.hostname.endsWith('paddle.com')) {
    return reply({ data: { id: url.pathname.split('/').pop(), status: 'completed', subscription_id: 'sub_1', custom_data: {} } })
  }
  assert.equal(url.port, '9', `only the stand-in may be called: ${url.host}`)
  const name = url.pathname.split('/').pop()!
  const method = (init.method ?? 'GET').toUpperCase()
  const body = init.body ? JSON.parse(String(init.body)) : null
  const one = new Headers(init.headers).get('accept')?.includes('vnd.pgrst.object') ?? false
  if (fail(method, name, body)) return reply({ code: 'XX000', message: 'stand-in failure' }, 500)
  if (!hasColumn && url.searchParams.has('stock_released_at')) {
    return reply({ code: '42703', message: 'column orders.stock_released_at does not exist' }, 400)
  }
  const all = (tables[name] ??= [])
  if (method === 'POST') {
    const rows = (Array.isArray(body) ? body : [body]).map((row) => ({
      created_at: new Date().toISOString(), ...row, id: nextId++,
    }))
    if (name === 'subscription_checkouts' && all.some((row) => row.provider_order_id === rows[0].provider_order_id)) {
      return reply({ code: '23505', message: 'duplicate' }, 409)
    }
    all.push(...rows)
    return reply(one ? rows[0] : rows, 201)
  }
  let rows = all.filter((row) => [...url.searchParams].every(([key, value]) => matches(row, key, value)))
  if (method === 'PATCH') for (const row of rows) Object.assign(row, body)
  if (method === 'DELETE') tables[name] = all.filter((row) => !rows.includes(row))
  const order = url.searchParams.get('order')?.split(',')[0]?.split('.')
  if (order) {
    const way = order[1] === 'desc' ? -1 : 1
    rows = [...rows].sort((a, b) => (a[order[0]] < b[order[0]] ? -way : a[order[0]] > b[order[0]] ? way : 0))
  }
  rows = rows.slice(0, Number(url.searchParams.get('limit') ?? 1000)).map((row) => ({ ...row }))
  if (method === 'HEAD') return new Response(null, { headers: { 'content-range': `*/${rows.length}` } })
  if (!one) return reply(rows)
  return rows[0] ? reply(rows[0]) : reply({ code: 'PGRST116', message: 'no rows', details: '0 rows' }, 406)
}) as typeof fetch

/** What Razorpay knows about each Razorpay order. 'down' means it cannot be reached. */
const razorpay = new Map<string, Array<{ id: string; status: string }> | 'down'>()
let made = 0
const axios = createRequire(createRequire(import.meta.url).resolve('razorpay'))('axios')
;(axios.default ?? axios).defaults.adapter = async (config: any) => {
  const path = String(config.url)
  const found = /orders\/(\w+)\/payments/.exec(path)
  if (found) {
    const items = razorpay.get(found[1]) ?? []
    if (items === 'down') throw new Error('Razorpay is down')
    return { data: { entity: 'collection', count: items.length, items }, status: 200, statusText: 'OK', headers: {}, config }
  }
  assert.match(path, /orders$/, path)
  const sent = typeof config.data === 'string' ? JSON.parse(config.data) : config.data
  return { data: { id: `order_${++made}`, amount: sent.amount, currency: sent.currency }, status: 200, statusText: 'OK', headers: {}, config }
}

const { encryptPaymentSecret } = await import('../../../shared/lib/payment-encryption.js')
const { createOrder } = await import('../services/create-order.service.js')
const { checkUnpaidOrders } = await import('../services/unpaid-orders.service.js')
const { updateOrderStatuses } = await import('../services/update-order.service.js')
const { verifyRazorpayPaymentForStore } = await import('../../payments/services/verify-razorpay-payment.service.js')
const { processRazorpayWebhook } = await import('../../payments/services/process-razorpay-webhook.service.js')
const { activatePaddleTransaction, activateSubscriptionFromCheckout, verifyAndActivateSubscription } = await import(
  '../../subscriptions/services/activate-subscription.service.js'
)

const WEBHOOK_SECRET = 'shop-hook'
const day = (offset: number, months = 0) => {
  const now = new Date()
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + months, now.getUTCDate() + offset)).toISOString().slice(0, 10)
}

function reset(stock = 1) {
  fail = () => false
  hasColumn = true
  razorpay.clear()
  tables = {
    stores: [{
      id: 1, owner_id: 'owner', slug: 'shop', name: 'Shop', currency: 'INR', country: 'India', is_active: true,
      subscription_plan: 'gold', subscription_expires_at: day(20), shop_policies: {}, preset_replies_enabled: false,
      payment_config: {
        cod: { enabled: true },
        razorpay: {
          enabled: true, mode: 'test', key_id: 'rzp_test_x',
          key_secret_encrypted: encryptPaymentSecret('shop-secret'),
          webhook_secret_encrypted: encryptPaymentSecret(WEBHOOK_SECRET),
        },
      },
    }],
    products: [
      { id: 1, store_id: 1, name: 'Lamp', is_active: true, track_inventory: true, stock_qty: stock, base_price: 500 },
      { id: 2, store_id: 1, name: 'Tee', is_active: true, track_inventory: true, stock_qty: 0, base_price: 300 },
    ],
    product_variants: [{ id: 21, product_id: 2, name: 'Small', is_active: true, stock_qty: 4, price: 300, options: {} }],
  }
}

const buy = (method: 'razorpay' | 'cod' = 'razorpay', phone = '919876543210', items = [{ product_id: 1, quantity: 1 }] as any[]) =>
  createOrder(1, 'INR', {
    items, payment_method: method, source: 'storefront',
    shipping_address: {
      name: 'Asha', phone_number: phone, address: 'House 1', city: 'Kochi', district: 'Ernakulam',
      state: 'Kerala', postcode: '682001', country: 'India',
    } as any,
  })
const lamp = () => tables.products[0].stock_qty
const row = (id: number) => tables.orders.find((order) => order.id === id)!
const age = (id: number, minutes: number) => {
  row(id).created_at = new Date(Date.now() - minutes * 60_000).toISOString()
}
const providerId = (id: number) => tables.payments.find((payment) => payment.order_id === id)!.provider_order_id as string
const state = (id: number) => `${row(id).order_status}/${row(id).payment_status}`
const sign = (secret: string, text: string) => createHmac('sha256', secret).update(text).digest('hex')
const browserPaid = (order: any, paymentId = 'pay_1') =>
  verifyRazorpayPaymentForStore(1, order.order.id, {
    checkout_token: order.checkout_token, razorpay_order_id: providerId(order.order.id), razorpay_payment_id: paymentId,
    razorpay_signature: sign('shop-secret', `${providerId(order.order.id)}|${paymentId}`),
  })
const hook = (id: number, event: string, paymentId = 'pay_1') => {
  const raw = JSON.stringify({
    event, payload: { payment: { entity: { id: paymentId, order_id: providerId(id), status: event.split('.')[1] } } },
  })
  return processRazorpayWebhook(raw, sign(WEBHOOK_SECRET, raw))
}

// Expected failures are logged by the code; SHOW_LOG=1 prints them.
if (!process.env.SHOW_LOG) console.info = console.warn = console.error = () => {}
async function test(name: string, run: () => Promise<void>) {
  await run()
  console.log(`ok  ${name}`)
}

await test('closing the payment window and ordering again gets the last piece', async () => {
  reset(1)
  const first = await buy()
  assert.equal(lamp(), 0)
  const second = await buy()
  assert.equal(state(first.order.id), 'cancelled/pending')
  assert.equal(state(second.order.id), 'pending/pending')
  assert.equal(lamp(), 0)
  await browserPaid(second)
  assert.equal(state(second.order.id), 'confirmed/paid')
  assert.equal(lamp(), 0)
})

await test('changing to cash on delivery also frees the earlier attempt', async () => {
  reset(1)
  const first = await buy()
  const second = await buy('cod')
  assert.equal(state(first.order.id), 'cancelled/pending')
  assert.equal(row(second.order.id).order_status, 'confirmed')
  assert.equal(lamp(), 0)
})

await test('another customer cannot take a piece that is being paid for', async () => {
  reset(1)
  const first = await buy()
  await assert.rejects(buy('razorpay', '919999999999'), /Insufficient stock/)
  assert.equal(state(first.order.id), 'pending/pending')
  assert.equal(lamp(), 0)
})

await test('ordering again after the bank already paid does not charge twice', async () => {
  reset(3)
  const first = await buy()
  razorpay.set(providerId(first.order.id), [{ id: 'pay_f', status: 'failed' }, { id: 'pay_1', status: 'captured' }])
  await assert.rejects(buy(), (err: any) => err.code === 'ORDER_ALREADY_PAID' && err.statusCode === 409)
  assert.equal(state(first.order.id), 'confirmed/paid')
  assert.equal(tables.orders.length, 1)
  assert.equal(lamp(), 2)
  await buy()
  assert.equal(lamp(), 1)
})

await test('unfinished payments are released after 30 minutes, once, options included', async () => {
  reset(5)
  const order = await buy('razorpay', undefined, [{ product_id: 1, quantity: 2 }, { product_id: 2, variant_id: 21, quantity: 3 }])
  age(order.order.id, 29)
  await checkUnpaidOrders()
  assert.deepEqual([lamp(), tables.product_variants[0].stock_qty], [3, 1])
  age(order.order.id, 31)
  await Promise.all([checkUnpaidOrders(), checkUnpaidOrders(), checkUnpaidOrders()])
  await checkUnpaidOrders()
  assert.deepEqual([lamp(), tables.product_variants[0].stock_qty], [5, 4])
  assert.equal(state(order.order.id), 'cancelled/pending')
})

await test('paid, cash, confirmed, table and old orders are never touched', async () => {
  reset(9)
  const ids: number[] = []
  const add = async (method: 'razorpay' | 'cod', change: object, minutes = 60) => {
    const order = await buy(method, `9198765432${ids.length}0`)
    Object.assign(row(order.order.id), change)
    age(order.order.id, minutes)
    ids.push(order.order.id)
  }
  await add('cod', { order_status: 'pending' })
  await add('razorpay', { order_status: 'confirmed' })
  await add('razorpay', { payment_status: 'paid' })
  await add('razorpay', { fulfillment_type: 'dine_in' })
  await add('razorpay', { source: 'razorpay_setup_test' })
  await add('razorpay', {}, 60 * 72)
  const before = JSON.stringify([tables.orders, lamp()])
  await checkUnpaidOrders()
  assert.equal(JSON.stringify([tables.orders, lamp()]), before)
})

await test('an order Razorpay has money for is confirmed, not cancelled', async () => {
  reset(2)
  const order = await buy()
  age(order.order.id, 40)
  razorpay.set(providerId(order.order.id), [{ id: 'pay_1', status: 'authorized' }])
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'pending/pending')
  razorpay.set(providerId(order.order.id), [{ id: 'pay_1', status: 'captured' }])
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'confirmed/paid')
  assert.equal(lamp(), 1)
})

await test('when Razorpay is down the order waits, but not longer than a day', async () => {
  reset(2)
  const order = await buy()
  razorpay.set(providerId(order.order.id), 'down')
  age(order.order.id, 60)
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'pending/pending')
  age(order.order.id, 60 * 25)
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'cancelled/pending')
  assert.equal(lamp(), 2)
})

await test('a late payment is honoured and takes the stock once, from browser and webhook together', async () => {
  reset(2)
  const order = await buy()
  age(order.order.id, 40)
  await checkUnpaidOrders()
  assert.equal(lamp(), 2)
  await Promise.all([browserPaid(order), hook(order.order.id, 'payment.captured')])
  assert.equal(state(order.order.id), 'confirmed/paid')
  assert.equal(lamp(), 1)
  assert.equal(row(order.order.id).stock_released_at, null)
})

await test('a late payment for a piece sold meanwhile is confirmed and shows below zero', async () => {
  reset(1)
  const order = await buy()
  age(order.order.id, 40)
  await checkUnpaidOrders()
  await buy('cod', '919999999999')
  await browserPaid(order)
  assert.equal(state(order.order.id), 'confirmed/paid')
  assert.equal(lamp(), -1)
})

await test('a payment that first failed and then succeeded with the same id is accepted', async () => {
  reset(1)
  const order = await buy()
  await hook(order.order.id, 'payment.failed')
  assert.equal(state(order.order.id), 'pending/pending')
  await hook(order.order.id, 'payment.captured')
  assert.equal(state(order.order.id), 'confirmed/paid')
})

await test('stopping between the payment and the order update is repaired', async () => {
  reset(1)
  const order = await buy()
  fail = (method, table) => method === 'PATCH' && table === 'orders'
  await assert.rejects(browserPaid(order))
  fail = () => false
  assert.equal(state(order.order.id), 'pending/pending')
  razorpay.set(providerId(order.order.id), [{ id: 'pay_1', status: 'captured' }])
  age(order.order.id, 40)
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'confirmed/paid')
  assert.equal(lamp(), 0)
})

await test('a database error while giving back is tried again', async () => {
  reset(3)
  const order = await buy()
  age(order.order.id, 40)
  fail = (method, table) => method === 'PATCH' && table === 'products'
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'pending/pending')
  fail = () => false
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'cancelled/pending')
  assert.equal(lamp(), 3)
})

await test('staff bringing a cancelled order back takes the stock again, once', async () => {
  reset(3)
  const order = await buy()
  age(order.order.id, 40)
  await checkUnpaidOrders()
  await updateOrderStatuses('owner', 1, order.order.id, { order_status: 'confirmed' })
  await updateOrderStatuses('owner', 1, order.order.id, { payment_status: 'paid' })
  assert.equal(lamp(), 2)
})

await test('before migration 077 orders and payments work as before', async () => {
  reset(2)
  hasColumn = false
  const order = await buy()
  age(order.order.id, 40)
  await checkUnpaidOrders()
  assert.equal(state(order.order.id), 'pending/pending')
  await buy()
  await browserPaid(order)
  assert.equal(state(order.order.id), 'confirmed/paid')
  assert.equal(lamp(), 0)
})

const shop = () => tables.stores[0]
function checkout(plan = 'gold', id = 1) {
  ;(tables.subscription_checkouts ??= []).push({
    id, store_id: 1, owner_id: 'owner', provider: 'razorpay', provider_order_id: `order_p${id}`, provider_payment_id: null,
    plan, status: 'pending', period_expires_at: null, paid_at: null, created_at: new Date().toISOString(),
  })
}
const pay = (id = 1) => activateSubscriptionFromCheckout({ checkoutId: id, providerPaymentId: `pay_${id}` })
const due = () => shop().subscription_expires_at
function freshPlan(plan = 'starter', until: string | null = null) {
  reset()
  Object.assign(shop(), { subscription_plan: plan, subscription_expires_at: until })
}
const month = (from: string, count = 1) => {
  const date = new Date(`${from}T00:00:00Z`)
  date.setUTCMonth(date.getUTCMonth() + count)
  return date.toISOString().slice(0, 10)
}

await test('a normal plan payment switches the plan on for a month', async () => {
  freshPlan()
  checkout('silver')
  await verifyAndActivateSubscription({
    ownerId: 'owner', checkoutId: 1, razorpayOrderId: 'order_p1', razorpayPaymentId: 'pay_1',
    razorpaySignature: sign('platform-secret', 'order_p1|pay_1'),
  })
  assert.deepEqual([shop().subscription_plan, due()], ['silver', month(day(0))])
  assert.equal(tables.subscription_checkouts[0].status, 'paid')
})

await test('a failure at any step is finished by the next try, with exactly one month', async () => {
  const steps: Array<[string, typeof fail]> = [
    ['fixing the date', (method, table, body) => method === 'PATCH' && table === 'subscription_checkouts' && !body.status],
    ['switching the plan on', (method, table) => method === 'PATCH' && table === 'stores'],
    ['marking it paid', (method, table, body) => method === 'PATCH' && table === 'subscription_checkouts' && body.status === 'paid'],
  ]
  for (const [step, broken] of steps) {
    freshPlan('gold', day(10))
    checkout()
    fail = broken
    await assert.rejects(pay(), /stand-in failure/, step)
    await assert.rejects(pay(), /stand-in failure/, step)
    assert.notEqual(tables.subscription_checkouts[0].status, 'paid', step)
    fail = () => false
    await pay()
    await pay()
    assert.deepEqual([shop().subscription_plan, due()], ['gold', month(day(10))], step)
    assert.equal(tables.subscription_checkouts[0].status, 'paid', step)
  }
})

await test('the app and the webhook at the same moment give one month', async () => {
  for (let round = 0; round < 25; round += 1) {
    freshPlan('gold', day(10))
    checkout()
    await Promise.all([pay(), pay(), pay()])
    assert.equal(due(), month(day(10)))
  }
})

await test('an owner who pays again after a failure gets both months', async () => {
  freshPlan()
  checkout('gold', 1)
  fail = (method, table) => method === 'PATCH' && table === 'stores'
  await assert.rejects(pay(1))
  fail = () => false
  checkout('gold', 2)
  await pay(2)
  assert.equal(due(), month(month(day(0))))
  await pay(1)
  assert.equal(due(), month(month(day(0))))
  assert.deepEqual(tables.subscription_checkouts.map((item) => item.status), ['paid', 'paid'])
})

await test('a Paddle renewal that fails halfway is finished and keeps its plan', async () => {
  for (const plan of ['silver', 'gold', 'business']) {
    for (const table of ['stores', 'subscription_checkouts']) {
      freshPlan(plan, day(0))
      shop().paddle_subscription_id = 'sub_1'
      fail = (method, name) => method === 'PATCH' && name === table
      await assert.rejects(activatePaddleTransaction('txn_1'))
      fail = () => false
      await activatePaddleTransaction('txn_1')
      await activatePaddleTransaction('txn_1')
      assert.deepEqual([shop().subscription_plan, due()], [plan, month(day(0))])
      assert.deepEqual(tables.subscription_checkouts.map((item) => item.status), ['paid'])
    }
  }
})

console.log('\nAll unpaid order and plan tests passed')
process.exit(0)
