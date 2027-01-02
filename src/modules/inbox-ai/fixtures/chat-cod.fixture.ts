/**
 * Cash on delivery inside WhatsApp: off by default, placed only by a tap on Confirm order, once.
 * Run: npx tsx src/modules/inbox-ai/fixtures/chat-cod.fixture.ts
 * The chat model, Meta and the database are stand-ins; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import axios from 'axios'
import type { LlmProvider } from '../../../shared/llm/types.js'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.PAYMENT_ENCRYPTION_KEY = 'test-only-key'

type Row = Record<string, any>
let tables: Record<string, Row[]> = {}
let nextId = 100
let fail: (method: string, table: string) => boolean = () => false
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function value(row: Row, key: string): any {
  const [column, field] = key.split('->>')
  return (field ? row[column]?.[field] : row[column]) ?? null
}
function matches(row: Row, key: string, raw: string): boolean {
  if (['select', 'order', 'limit', 'offset', 'columns', 'on_conflict'].includes(key)) return true
  if (key === 'or') {
    return raw.slice(1, -1).split(',').some((part) => {
      const [, name, rest] = /^(.+?)\.((?:is|eq|neq)\..*)$/.exec(part)!
      return matches(row, name, rest)
    })
  }
  const not = raw.startsWith('not.')
  const text = not ? raw.slice(4) : raw
  const at = text.indexOf('.')
  const [op, want] = [text.slice(0, at), text.slice(at + 1)]
  const have = value(row, key)
  const hit =
    op === 'eq' ? String(have) === want
    : op === 'neq' ? have !== null && String(have) !== want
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
  assert.equal(url.port, '9', `only the stand-in may be called: ${url.host}`)
  const name = url.pathname.split('/').pop()!
  const method = (init.method ?? 'GET').toUpperCase()
  const body = init.body ? JSON.parse(String(init.body)) : null
  const one = new Headers(init.headers).get('accept')?.includes('vnd.pgrst.object') ?? false
  if (fail(method, name)) return reply({ code: 'XX000', message: 'stand-in failure' }, 500)
  const all = (tables[name] ??= [])
  if (method === 'POST') {
    const rows = (Array.isArray(body) ? body : [body]).map((row) => ({ created_at: new Date().toISOString(), ...row, id: nextId++ }))
    all.push(...rows)
    return reply(one ? rows[0] : rows, 201)
  }
  let rows = all.filter((row) => [...url.searchParams].every(([key, raw]) => matches(row, key, raw)))
  if (method === 'PATCH') for (const row of rows) Object.assign(row, body)
  if (method === 'DELETE') tables[name] = all.filter((row) => !rows.includes(row))
  const order = url.searchParams.get('order')?.split(',')[0]?.split('.')
  if (order) {
    const way = order[1] === 'desc' ? -1 : 1
    rows = [...rows].sort((a, b) => (a[order[0]] < b[order[0]] ? -way : a[order[0]] > b[order[0]] ? way : 0))
  }
  rows = rows.slice(0, Number(url.searchParams.get('limit') ?? 1000)).map((row) => structuredClone(row))
  if (method === 'HEAD') return new Response(null, { headers: { 'content-range': `*/${rows.length}` } })
  if (!one) return reply(rows)
  return rows[0] ? reply(rows[0]) : reply({ code: 'PGRST116', message: 'no rows', details: '0 rows' }, 406)
}) as typeof fetch

/** What the customer received. */
let sent: Array<{ text: string; buttons: Array<{ id: string; title: string }> }> = []
axios.defaults.adapter = async (config) => {
  assert.match(String(config.url), /graph\.facebook\.com.*\/messages$/)
  const body = JSON.parse(String(config.data))
  if (body.type === 'interactive' || body.type === 'text') {
    const buttons = (body.interactive?.action.buttons ?? []).map((item: any) => item.reply)
    for (const button of buttons) assert.ok(button.title.length <= 20 && button.id.length <= 256)
    if (buttons.length) assert.ok(body.interactive.body.text.length <= 1024)
    sent.push({ text: body.text?.body ?? body.interactive.body.text, buttons })
  }
  return { data: { messages: [{ id: `wamid.${nextId++}` }] }, status: 200, statusText: 'OK', headers: {}, config }
}

const { runSalesAgent } = await import('../agent/sales-agent.js')
const { confirmCodOrder, orderDetails, sendCodSummary } = await import('../services/whatsapp-chat-checkout.service.js')
const { tappedOrderButton, toHistoryLine } = await import('../services/conversation-history.service.js')
const { withMediaNote } = await import('../services/reply-with-sales-agent.service.js')
const { parsePendingCheckout } = await import('../pending-checkout.js')
const { mergePaymentConfigUpdate, parseStoredPaymentConfig, toMerchantPaymentConfigView, toPublicPaymentMethods } = await import('../../payments/lib/payment-config.js')
const { updatePaymentConfigSchema } = await import('../../payments/validations/payment-config.validation.js')
const { handleOrderButton } = await import('../services/handle-inbound-message.service.js')
const { updateOrderStatuses } = await import('../../orders/services/update-order.service.js')

const UPI = { enabled: true, vpa: 'shop@upi' }
const COD = { enabled: true, chat_enabled: true }
function reset(payment: Row = { cod: COD, upi: UPI }, stock = 5) {
  fail = () => false
  sent = []
  tables = {
    stores: [{
      id: 1, owner_id: 'owner', slug: 'shop', name: 'Shop', currency: 'INR', country: 'India', is_active: true, timezone: 'Asia/Kolkata',
      subscription_plan: 'gold', subscription_expires_at: '2099-01-01', shop_policies: {}, ai_auto_reply_enabled: true,
      wa_access_token: 't', wa_phone_number_id: '1', whatsapp_number: '911111111111', payment_config: payment,
    }],
    products: [
      { id: 1, store_id: 1, name: 'Lamp', status: 'active', is_active: true, track_inventory: true, stock_qty: stock, base_price: 500, images: [], customer_photo_count: 0 },
      { id: 2, store_id: 1, name: 'Tee', status: 'active', is_active: true, track_inventory: true, stock_qty: 0, base_price: 300, images: [], customer_photo_count: 0 },
    ],
    product_variants: [{ id: 21, product_id: 2, name: 'Small', is_active: true, stock_qty: 4, price: 300, options: { Size: 'S' } }],
    whatsapp_conversations: [{
      id: 5, store_id: 1, customer_wa_number: '919876543210', customer_name: 'Asha', reply_mode: 'ai', ai_disclosure_sent: true,
      pending_checkout: null, last_message_at: new Date().toISOString(),
    }],
    whatsapp_messages: [{
      id: 50, store_id: 1, conversation_id: 5, direction: 'inbound', type: 'text', text_body: 'hi', from_number: '919876543210',
      timestamp: new Date().toISOString(), created_at: new Date().toISOString(),
    }],
  }
}
const chat = () => tables.whatsapp_conversations[0]
const lamp = () => tables.products[0].stock_qty
const orders = () => tables.orders ?? []
const last = () => sent[sent.length - 1]
const catalog = () =>
  tables.products.map((product) => ({
    product, category: 'Home', variants: (tables.product_variants ?? []).filter((row) => row.product_id === product.id),
  })) as any[]

type Step = [string, Record<string, unknown>]
/** One turn with a scripted model, then what the reply service sends. */
async function turn(said: string, ...steps: Step[]) {
  const outputs: any[] = []
  let system = ''
  let tools: string[] = []
  const completeWithTools: LlmProvider['completeWithTools'] = async (prompt, _messages, offered, runTool) => {
    system = prompt
    tools = offered.map((tool) => tool.name)
    for (const [name, args] of [...steps, ['send_reply', { language: 'English', message: 'Please see below.', cards: '' }] as Step]) {
      outputs.push(await runTool({ name, args }))
    }
    return ''
  }
  const store = tables.stores[0] as any
  const result = await runSalesAgent({
    store, channel: 'whatsapp', newMessages: [{ text: said }], history: [], conversationId: 5, customerPhone: '919876543210', completeWithTools,
    deps: {
      loadCatalog: async () => catalog(),
      loadCheckout: async () => parsePendingCheckout(structuredClone(chat().pending_checkout)),
      saveCheckout: async (next) => ((chat().pending_checkout = structuredClone(next)), true),
      clearCheckout: async () => ((chat().pending_checkout = null), true),
      findOrders: async () => [],
    },
  })
  if (result.payment?.checkout.confirm_id) {
    await sendCodSummary({
      store, conversationId: 5, to: '919876543210', total: result.payment.total,
      details: orderDetails(result.payment, 'INR'), confirmId: result.payment.checkout.confirm_id,
    })
  }
  return { ...result, outputs, system, tools }
}
const START: Step = ['start_checkout', { intent: 'told_us_to_book', items: '1*1' }]
const ADDRESS: Step = ['save_address', { name: 'Asha', address: 'House 1', city: 'Kochi', district: 'Ernakulam', state: 'Kerala', postcode: '682001' }]
const PAY = (method: string): Step => ['choose_payment', { method }]
const WORDS = 'book the lamp, Asha, House 1, Kochi, Ernakulam, Kerala 682001'
const tap = (button = last().buttons[0].id) => confirmCodOrder({ storeId: 1, conversationId: 5, button })

if (!process.env.SHOW_LOG) console.info = console.warn = console.error = () => {}
async function test(name: string, run: () => Promise<void>) {
  await run()
  console.log(`ok  ${name}`)
}

await test('shops that never touched the setting stay UPI only', async () => {
  for (const payment of [{ upi: UPI }, { cod: { enabled: true }, upi: UPI }, { cod: { enabled: false, chat_enabled: true }, upi: UPI }]) {
    reset(payment)
    const { payment: request, tools, system } = await turn(WORDS, START, ADDRESS)
    assert.equal(request?.checkout.status, 'awaiting_proof')
    assert.ok(!('pay' in request!.checkout) && !('confirm_id' in request!.checkout))
    assert.ok(!tools.includes('choose_payment'))
    assert.match(system, /paid by UPI only/)
    assert.doesNotMatch(system, /Confirm order/)
  }
})

await test('the setting is saved, kept by older apps, and not shown to shoppers', async () => {
  const before = parseStoredPaymentConfig({ upi: UPI })
  assert.deepEqual(before.cod, { enabled: true, chat_enabled: false, chat_max_amount: null })
  const on = mergePaymentConfigUpdate(before, updatePaymentConfigSchema.parse({ cod: { chat_enabled: true, chat_max_amount: 3000 } }))
  const old = mergePaymentConfigUpdate(parseStoredPaymentConfig(JSON.parse(JSON.stringify(on))), updatePaymentConfigSchema.parse({ cod: { enabled: true } }))
  assert.deepEqual(toMerchantPaymentConfigView(old).cod, { enabled: true, chat_enabled: true, chat_max_amount: 3000 })
  assert.deepEqual(toPublicPaymentMethods(old).cod, { enabled: true })
  assert.equal(updatePaymentConfigSchema.safeParse({ cod: { chat_max_amount: -5 } }).success, false)
  assert.equal(mergePaymentConfigUpdate(old, { cod: { chat_max_amount: null } }).cod?.chat_max_amount, null)
})

await test('with both methods the customer is asked, and nothing is sent until they choose', async () => {
  reset()
  const first = await turn(WORDS, START, ADDRESS)
  assert.equal(first.payment, null)
  assert.equal(chat().pending_checkout.status, 'need_payment')
  assert.match(first.outputs[0].next, /UPI, or cash on delivery/)
  assert.equal(sent.length, 0)
  const upi = await turn('upi', PAY('upi'))
  assert.equal(upi.payment?.checkout.status, 'awaiting_proof')
  await turn('no, cod', PAY('cash_on_delivery'))
  assert.equal(chat().pending_checkout.status, 'awaiting_confirm')
  assert.deepEqual(last().buttons.map((button) => button.title), ['Confirm order', 'Change'])
  assert.match(last().text, /Lamp × 1 = ₹500[\s\S]*House 1, Kochi[\s\S]*682001[\s\S]*Pay ₹500/)
  assert.equal(orders().length, 0)
})

await test('a shop without UPI can take the booking', async () => {
  reset({ cod: COD })
  const { tools, system } = await turn(WORDS, START, ADDRESS)
  assert.ok(!tools.includes('choose_payment'))
  assert.match(system, /cash on delivery \(COD\) only/)
  assert.equal(last().buttons.length, 2)
})

await test('a tap places one order, takes stock, and a second tap places nothing', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  const button = last().buttons[0].id
  await tap(button)
  assert.equal(orders().length, 1)
  const [order] = orders()
  assert.deepEqual([order.order_status, order.payment_status, order.source, order.total], ['confirmed', 'pending', 'whatsapp', 500])
  assert.equal(tables.payments[0].provider, 'manual')
  assert.equal(order.shipping_address.postcode, '682001')
  assert.equal(lamp(), 4)
  assert.equal(chat().pending_checkout, null)
  await tap(button)
  assert.equal(orders().length, 1)
  assert.match(last().text, /already placed/)
})

await test('two taps at the same moment place one order', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  await Promise.all([tap(), tap(), tap()])
  assert.equal(orders().length, 1)
  assert.equal(lamp(), 4)
})

await test('an old summary places nothing after a change; the new one is sent', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  const old = last().buttons[0].id
  await turn('make it 2', ['start_checkout', { intent: 'changed_open_checkout', items: '1*2' }])
  assert.notEqual(last().buttons[0].id, old)
  await tap(old)
  assert.equal(orders().length, 0)
  assert.match(last().text, /changed since[\s\S]*Lamp × 2 = ₹1,000/)
  await tap()
  assert.equal(orders()[0].total, 1000)
})

await test('a changed address needs a new confirmation; the same address does not', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  const count = sent.length
  await turn('House 1', ['save_address', { address: 'House 1' }])
  assert.equal(sent.length, count)
  await turn('House 9', ['save_address', { address: 'House 9' }])
  assert.match(last().text, /House 9/)
  assert.equal(sent.length, count + 1)
})

await test('a new price is shown before anything is ordered', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  tables.products[0].base_price = 650
  await tap()
  assert.equal(orders().length, 0)
  assert.match(last().text, /price has changed[\s\S]*₹650/)
  await tap()
  assert.equal(orders()[0].total, 650)
})

await test('sold out, also in the last moment, orders nothing', async () => {
  reset({ cod: COD }, 1)
  await turn(WORDS, START, ADDRESS)
  tables.products[0].stock_qty = 0
  await tap()
  assert.equal(orders().length, 0)
  assert.equal(chat().pending_checkout, null)
  assert.match(last().text, /not available any more/)
})

await test('when saving fails, nothing is half done and the button works again', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  const button = last().buttons[0].id
  fail = (method, table) => method === 'POST' && table === 'order_items'
  await tap(button)
  assert.equal(orders().length, 0)
  assert.equal(lamp(), 5)
  assert.match(last().text, /tap Confirm order again/)
  fail = () => false
  await tap(button)
  assert.equal(orders().length, 1)
})

await test('above the limit: UPI is offered, or the website when there is no UPI', async () => {
  reset({ cod: { ...COD, chat_max_amount: 800 }, upi: UPI })
  await turn(WORDS, START, ADDRESS, PAY('cash_on_delivery'))
  assert.equal(chat().pending_checkout.status, 'awaiting_confirm')
  const more = await turn('2 pieces', ['start_checkout', { intent: 'changed_open_checkout', items: '1*2' }])
  assert.equal(more.payment, null)
  assert.equal(chat().pending_checkout.status, 'need_payment')
  assert.match(more.outputs[0].next, /up to ₹800; this one is ₹1,000/)
  reset({ cod: { ...COD, chat_max_amount: 800 } })
  const { outputs, system } = await turn('book 2', ['start_checkout', { intent: 'told_us_to_book', items: '1*2' }])
  assert.equal(outputs[0].orderOnWebsite, true)
  assert.match(system, /in this chat, up to ₹800/)
})

await test('a limit or switch changed after the summary is respected, and staff are called', async () => {
  for (const cod of [{ ...COD, chat_max_amount: 100 }, { ...COD, chat_enabled: false }]) {
    reset({ cod: COD })
    await turn(WORDS, START, ADDRESS)
    tables.stores[0].payment_config = { cod }
    await tap()
    assert.equal(orders().length, 0)
    assert.equal(chat().reply_mode, 'manual')
  }
})

await test('a fourth open cash order in a day goes to staff', async () => {
  reset({ cod: COD }, 9)
  for (let i = 0; i < 4; i += 1) {
    await turn(WORDS, START, ADDRESS)
    await tap()
  }
  assert.equal(orders().length, 3)
  assert.equal(chat().reply_mode, 'manual')
})

await test('the tap still works after staff joined the chat, and not after many hours', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  chat().reply_mode = 'manual'
  await tap()
  assert.equal(orders().length, 1)
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  chat().pending_checkout.created_at = new Date(Date.now() - 5 * 3600_000).toISOString()
  await tap()
  assert.equal(orders().length, 0)
  assert.match(last().text, /no longer open/)
})

await test('the button works through the message queue, and a repeated delivery adds nothing', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  const message = {
    channel: 'whatsapp' as const, storeId: 1, conversationId: 5, messageId: 60, customerKey: '919876543210',
    metaMessageId: 'wamid.tap', receivedAt: new Date().toISOString(), textBody: 'Confirm order', button: last().buttons[0].id,
  }
  await handleOrderButton(message)
  for (let i = 0; i < 100 && (chat().pending_checkout || orders().length === 0); i += 1) await new Promise((done) => setTimeout(done, 20))
  await handleOrderButton({ ...message, messageId: 61 })
  await new Promise((done) => setTimeout(done, 400))
  assert.equal(orders().length, 1)
  assert.match(last().text, /already placed/)
})

await test('a restart in the middle calls staff instead of guessing', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  chat().pending_checkout.status = 'creating'
  await tap()
  assert.equal(orders().length, 0)
  assert.equal(chat().reply_mode, 'manual')
})

await test('a very long order sends its details first, then the buttons', async () => {
  reset({ cod: COD })
  tables.products[0].name = 'Lamp '.repeat(200).trim()
  await turn(WORDS, START, ADDRESS)
  assert.equal(sent.length, 2)
  assert.equal(sent[0].buttons.length, 0)
  assert.equal(last().buttons.length, 2)
})

await test('only our own buttons are acted on, and the AI sees what the tap meant', async () => {
  const line = (id: string) => ({ id: 9, direction: 'inbound', type: 'interactive', text_body: 'Confirm order', caption: null, media_id: null, timestamp: null, raw_payload: { interactive: { button_reply: { id } } } }) as any
  assert.equal(tappedOrderButton({ interactive: { button_reply: { id: 'promo_stop' } } }), null)
  assert.equal(tappedOrderButton({ button: { payload: 'Stop' } }), null)
  assert.equal(tappedOrderButton(null), null)
  assert.equal(withMediaNote(toHistoryLine(line('cod_confirm:a'))!).settled, true)
  const change = withMediaNote(toHistoryLine(line('cod_change'))!)
  assert.ok(!change.settled && /tapped Change/.test(change.text))
})

await test('cancelling an order by hand gives its stock back, once', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  await tap()
  const order = orders()[0]
  const set = (input: Row) => updateOrderStatuses('owner', 1, order.id, input as any)
  await Promise.all([set({ order_status: 'cancelled' }), set({ order_status: 'cancelled' })])
  assert.equal(order.order_status, 'cancelled')
  assert.equal(lamp(), 5)
  await set({ order_status: 'cancelled' })
  assert.equal(lamp(), 5)
  await set({ order_status: 'confirmed' })
  assert.equal(lamp(), 4)
  await set({ fulfillment_status: 'fulfilled' })
  await set({ order_status: 'cancelled' })
  assert.deepEqual([order.order_status, lamp()], ['cancelled', 4])
})

await test('an order cancelled before this change does not add stock again', async () => {
  reset({ cod: COD })
  await turn(WORDS, START, ADDRESS)
  await tap()
  Object.assign(orders()[0], { order_status: 'cancelled', stock_released_at: null })
  await updateOrderStatuses('owner', 1, orders()[0].id, { order_status: 'cancelled' } as any)
  assert.equal(lamp(), 4)
})

console.log('\nAll chat cash on delivery tests passed')
process.exit(0)
