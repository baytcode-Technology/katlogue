/**
 * Ordering by tapping: option, payment, address and order, without the AI.
 * Run: npx tsx src/modules/inbox-ai/fixtures/order-buttons.fixture.ts
 * The chat model, Meta and the database are stand-ins; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import { standIn, type Row } from './support/stand-ins.js'

process.env.INBOX_AI_AGENT = '1'
delete process.env.INBOX_AI_ENGINE

const { handleInboundInboxAi, handleOrderButton } = await import('../services/handle-inbound-message.service.js')
const { tappedOrderButton } = await import('../services/conversation-history.service.js')
const { factProblems } = await import('../agent/sales-agent-check.js')
const { nextOptionChoice, asButtonsOrList, orderButtonsOn, orderTexts } = await import('../lib/order-buttons.js')

const ADDRESS = { name: 'Asha', phone_number: '919876543210', address: 'House 1', city: 'Kochi', district: 'Ernakulam', state: 'Kerala', postcode: '682001' }
const UPI = { enabled: true, vpa: 'shop@upi' }
const COD = { enabled: true, chat_enabled: true }
const now = () => new Date().toISOString()
let person = 0
let messageId = 1000
let script: Array<[string, Row]> = []
let prompts: string[] = []
let systems: string[] = []

const product = (id: number, name: string, more: Row = {}) => ({
  id, store_id: 1, name, status: 'active', is_active: true, track_inventory: true, stock_qty: 5, base_price: 500, images: [], thumbnail_url: 'http://img.test/a.jpg', customer_photo_count: 0, category_id: null, created_at: now(), ...more,
})
let variantId = 100
const variants = (productId: number, rows: Row[]) =>
  rows.map(({ qty = 3, price = null, ...options }) => ({
    id: variantId++, product_id: productId, name: Object.values(options).join(' / '), options, price, stock_qty: qty, is_active: true,
  }))

function reset(payment: Row = { cod: COD, upi: UPI }, store: Row = {}) {
  process.env.CHAT_BUTTONS = '1'
  person += 1
  variantId = 100
  script = []
  prompts = []
  systems = []
  standIn.fail = () => false
  standIn.refuse = 0
  standIn.sent = []
  standIn.model = (body) => {
    systems.push(body.messages[0].content)
    prompts.push(body.messages[1].content)
    const [name, args] = script.shift() ?? ['send_reply', { language: 'English', message: 'Here it is.', cards: '' }]
    return { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `c${messageId++}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }] } }] }
  }
  standIn.tables = {
    stores: [{
      id: 1, owner_id: 'owner', slug: 'shop', name: 'Shop', currency: 'INR', country: 'India', is_active: true, timezone: 'Asia/Kolkata',
      subscription_plan: 'gold', subscription_expires_at: '2099-01-01', shop_policies: {}, ai_auto_reply_enabled: true,
      wa_access_token: 't', wa_phone_number_id: '1', whatsapp_number: '911111111111', payment_config: payment, ...store,
    }],
    products: [product(1, 'Lamp'), product(2, 'Tee'), product(3, 'Kurti'), product(4, 'Saree')],
    product_variants: [
      ...variants(2, [{ Size: 'S' }, { Size: 'M' }, { Size: 'L', qty: 0 }]),
      ...variants(3, ['S', 'M', 'L', 'XL'].flatMap((Size) => ['Red', 'Blue', 'Green'].map((Colour) => ({ Size, Colour })))),
      ...variants(4, ['Red', 'Blue', 'Green', 'Black', 'White'].map((Colour, i) => ({ Colour, price: 500 + i * 10 }))),
    ],
    categories: [], customers: [], orders: [], order_items: [], payments: [], inbox_ai_waiting: [],
    whatsapp_conversations: [{ id: 5, store_id: 1, customer_wa_number: `91987654${1000 + person}`, customer_name: 'Asha', reply_mode: 'ai', ai_disclosure_sent: true, staff_warned_at: null, pending_checkout: null, last_message_at: now() }],
    whatsapp_messages: [],
  }
}
const chat = () => standIn.tables.whatsapp_conversations[0]
const open = () => chat().pending_checkout
const orders = () => standIn.tables.orders
const last = () => standIn.sent[standIn.sent.length - 1]
const labels = () => last().buttons.map((button) => button.title)
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

function incoming(text: string, raw: Row = {}, type = 'text') {
  messageId += 1
  standIn.tables.whatsapp_messages.push({
    id: messageId, store_id: 1, conversation_id: 5, direction: 'inbound', type, text_body: text, caption: null, raw_payload: raw, meta_message_id: `m${messageId}`, timestamp: now(), created_at: now(),
  })
  return { channel: 'whatsapp' as const, storeId: 1, conversationId: 5, messageId, textBody: text, customerKey: `p${person}`, receivedAt: now() }
}
async function quiet(before: number) {
  for (let i = 0, same = 0, seen = -1; i < 120 && same < 6; i += 1) {
    await pause(40)
    const count = standIn.sent.length
    same = count === seen && count > before ? same + 1 : 0
    seen = count
  }
}
/** Taps what the customer sees, by its label or id. */
async function tap(label: string) {
  const button = [...standIn.sent].reverse().flatMap((item) => item.buttons).find((item) => item.title === label || item.id === label) ?? { id: label, title: label }
  const raw = { interactive: { button_reply: button } }
  const before = standIn.sent.length
  await handleOrderButton({ ...incoming(button.title, raw, 'interactive'), button: tappedOrderButton(raw)! })
  await quiet(before)
}
async function say(text: string, ...steps: Array<[string, Row]>) {
  script = steps
  const before = standIn.sent.length
  await handleInboundInboxAi(incoming(text))
  await quiet(before)
}
const show = (cards: string, message = 'Here it is.'): [string, Row] => ['send_reply', { language: 'English', message, cards }]
const SAVE: [string, Row] = ['save_address', { name: 'Asha', address: 'House 1', city: 'Kochi', district: 'Ernakulam', state: 'Kerala', postcode: '682001' }]

if (!process.env.SHOW_LOG) console.info = console.warn = console.error = () => {}
async function test(name: string, run: () => Promise<void> | void) {
  await run()
  console.log(`ok  ${name}`)
}

await test('the switch: nobody, one shop, or all', () => {
  for (const [value, one, two] of [['', false, false], ['1', true, false], ['2, 1', true, true], ['all', true, true], ['12', false, false]] as const) {
    process.env.CHAT_BUTTONS = value
    assert.deepEqual([orderButtonsOn(1), orderButtonsOn(2)], [one, two], value)
  }
})

await test('switched off, cards go out as plain photos with no buttons', async () => {
  reset()
  process.env.CHAT_BUTTONS = ''
  await say('show me the tee please', show('2:100'))
  assert.ok(standIn.sent.every((item) => item.buttons.length === 0))
  assert.doesNotMatch(systems[0], /Under each card/)
})

await test('cash on delivery from photo to order: size, payment, address, confirm', async () => {
  reset()
  await say('show me the tee please', show('2'))
  assert.equal(last().kind, 'photo')
  assert.deepEqual(labels(), ['S', 'M'])
  await tap('M')
  assert.match(last().text, /Tee — M × 1 = ₹500[\s\S]*How would you like to pay/)
  assert.deepEqual(labels(), ['Pay by UPI', 'Cash on delivery'])
  await tap('Cash on delivery')
  assert.match(last().text, /District:[\s\S]*PIN code:/)
  const calls = prompts.length
  assert.equal(calls, 1, 'taps never use the AI')
  await say('Asha, House 1, Kochi, Ernakulam, Kerala 682001', SAVE)
  assert.deepEqual(labels(), ['Confirm order', 'Change'])
  assert.match(last().text, /Tee — M[\s\S]*House 1/)
  assert.equal(orders().length, 0)
  await tap('Confirm order')
  assert.equal(orders().length, 1)
  assert.equal(standIn.tables.product_variants[1].stock_qty, 2)
  assert.equal(open(), null)
})

await test('the next order goes straight to the summary, and everything in it can be changed', async () => {
  orders()[0].conversation_id = 5
  const before = standIn.sent.length
  await tap('buy:1:')
  assert.match(last().text, /^Good choice!\n\nPlease check your order:\nLamp[\s\S]*House 1, Kochi/)
  assert.deepEqual(labels(), ['Confirm order', 'Change'])
  assert.equal(orders().length, 1, 'nothing is ordered before they confirm')
  const calls = prompts.length
  await tap('Change')
  assert.deepEqual(labels(), ['New address', 'Pay by UPI'])
  assert.equal(prompts.length, calls)
  await tap('New address')
  assert.match(last().text, /District:/)
  await tap('addr:same')
  assert.deepEqual(labels(), ['Confirm order', 'Change'])
  assert.ok(standIn.sent.length - before >= 4)
  await tap('Confirm order')
  assert.equal(orders().length, 2)
})

await test('change the size from the summary: payment and address stay', async () => {
  reset()
  standIn.tables.orders = [{ id: 1, store_id: 1, conversation_id: 5, source: 'whatsapp', shipping_address: ADDRESS, created_at: now() }]
  standIn.tables.payments = [{ id: 1, order_id: 1, provider: 'manual' }]
  await tap('buy:2:100')
  await tap('Change')
  await tap('Other options')
  await tap('M')
  assert.match(last().text, /Tee — M × 1[\s\S]*House 1/)
  assert.deepEqual(labels(), ['Confirm order', 'Change'])
})

await test('who paid by UPI last time still chooses, with the address filled in', async () => {
  reset()
  standIn.tables.orders = [{ id: 1, store_id: 1, conversation_id: 5, source: 'whatsapp', shipping_address: ADDRESS, created_at: now() }]
  standIn.tables.payments = [{ id: 1, order_id: 1, provider: 'upi_manual' }]
  await tap('buy:1:')
  assert.match(last().text, /^Good choice! How would you like to pay\?[\s\S]*House 1, Kochi/)
  assert.deepEqual(labels(), ['Pay by UPI', 'Cash on delivery', 'New address'])
  await tap('Pay by UPI')
  assert.match(last().text, /shop@upi/)
})

await test('above the cash limit, a returning customer is not sent to cash on delivery', async () => {
  reset({ cod: { ...COD, chat_max_amount: 400 }, upi: UPI })
  standIn.tables.orders = [{ id: 1, store_id: 1, conversation_id: 5, source: 'whatsapp', shipping_address: ADDRESS, created_at: now() }]
  standIn.tables.payments = [{ id: 1, order_id: 1, provider: 'manual' }]
  await tap('buy:1:')
  assert.match(last().text, /same address as last time/)
})

await test('Change after the order is closed', async () => {
  reset()
  await tap('cod_change')
  assert.match(last().text, /no longer open/)
})

await test('an address is never taken from another chat or the website', async () => {
  reset()
  standIn.tables.orders = [
    { id: 1, store_id: 1, conversation_id: 9, source: 'whatsapp', shipping_address: ADDRESS, created_at: now() },
    { id: 2, store_id: 1, conversation_id: 5, source: 'storefront', shipping_address: ADDRESS, created_at: now() },
  ]
  await tap('buy:1:')
  await tap('pay:cod')
  assert.doesNotMatch(last().text, /House 1/)
  assert.equal(last().buttons.length, 0)
})

await test('UPI: the payment request comes after the address', async () => {
  reset()
  await tap('buy:1:')
  await tap('Pay by UPI')
  assert.match(last().text, /District:/)
  await say('Asha, House 1, Kochi, Ernakulam, Kerala 682001', SAVE)
  assert.match(last().text, /Lamp × 1[\s\S]*Pay ₹500 to:\nshop@upi/)
  assert.equal(open().status, 'awaiting_proof')
})

await test('a shop with one way to pay skips that question', async () => {
  reset({ upi: UPI })
  await tap('buy:1:')
  assert.match(last().text, /District:/)
  reset({ cod: COD })
  await tap('buy:1:')
  assert.match(last().text, /District:/)
})

await test('many options: colour first, then the sizes of that colour', async () => {
  reset()
  await say('do you have any kurti here', show('3'))
  assert.equal(last().kind, 'photo')
  assert.deepEqual(labels(), ['Red', 'Blue', 'Green'])
  await tap('Green')
  assert.equal(last().kind, 'list')
  assert.deepEqual(labels(), ['S', 'M', 'L', 'XL'])
})

await test('three colours fit on buttons; a sold out size is left out', async () => {
  reset()
  standIn.tables.product_variants.find((row) => row.product_id === 3 && row.name === 'S / Blue')!.stock_qty = 0
  await tap('opt:3::0')
  assert.equal(last().kind, undefined)
  await tap('Blue')
  assert.deepEqual(labels(), ['M', 'L', 'XL'])
  await tap('XL')
  assert.match(last().text, /Kurti — XL \/ Blue × 1/)
})

await test('a list shows each price, and the card says From', async () => {
  reset()
  await say('please show me the saree', show('4'))
  assert.match(standIn.sent[standIn.sent.length - 2].text, /From ₹500/)
  assert.deepEqual((last().buttons as Row[]).map((row) => row.description), ['₹500', '₹510', '₹520', '₹530', '₹540'])
})

await test('an option they named gets Order this and Other options', async () => {
  reset()
  await say('is the tee there in M size', show('2:101'))
  assert.deepEqual(labels(), ['Order this', 'Other options'])
  await tap('Other options')
  assert.deepEqual(labels(), ['S', 'M'])
})

await test('several products without good photos each keep their options behind one button', async () => {
  reset()
  for (const row of standIn.tables.products) row.thumbnail_url = null
  await say('show me the saree and lamp', show('4,1'))
  assert.deepEqual(standIn.sent.slice(-2).map((item) => item.buttons.map((button) => button.title)), [['Choose option'], ['Order this']])
})

await test('another size replaces, another product adds, the same one does not double', async () => {
  reset()
  await tap('buy:2:100')
  await tap('buy:2:101')
  assert.match(last().text, /^Tee — M × 1 = ₹500/)
  await tap('buy:2:101')
  assert.equal(open().quantity, 1)
  await tap('buy:1:')
  assert.match(last().text, /Tee — M × 1[\s\S]*Lamp × 1[\s\S]*Total: ₹1,000/)
})

await test('sold out since: says so and offers what is left', async () => {
  reset()
  await tap('buy:2:102')
  assert.match(last().text, /Tee — L just sold out/)
  assert.deepEqual(labels(), ['S', 'M'])
  for (const row of standIn.tables.product_variants) row.stock_qty = 0
  await tap('buy:2:100')
  assert.match(last().text, /just sold out/)
  assert.equal(last().buttons.length, 0)
  await tap('buy:99:')
  assert.match(last().text, /not available now/)
  assert.equal(open(), null)
})

await test('an item that sells out before payment closes the order', async () => {
  reset()
  await tap('buy:1:')
  standIn.tables.products[0].stock_qty = 0
  await tap('pay:cod')
  assert.match(last().text, /Lamp just sold out/)
  assert.equal(open(), null)
})

await test('old payment and address buttons, and a changed price', async () => {
  reset()
  await tap('pay:cod')
  assert.match(last().text, /no longer open/)
  await tap('buy:1:')
  standIn.tables.products[0].base_price = 650
  await tap('buy:1:')
  assert.match(last().text, /₹650/)
  open().created_at = new Date(Date.now() - 5 * 3600_000).toISOString()
  await tap('pay:cod')
  assert.match(last().text, /no longer open/)
})

await test('after the address: one message with a thank you and the summary', async () => {
  for (const [pay, wanted] of [['pay:cod', /^Thank you Asha!\n\nPlease check your order:\nLamp/], ['pay:upi', /^Thank you Asha!\n\nLamp × 1[\s\S]*shop@upi/]] as const) {
    reset()
    await tap('buy:1:')
    await tap(pay)
    const before = standIn.sent.length
    await say('Asha, House 1, Kochi, Ernakulam, Kerala 682001', SAVE, show('', 'Thank you Asha!'))
    assert.equal(standIn.sent.length, before + 1)
    assert.match(last().text, wanted)
  }
})

await test('above the cash limit: only UPI is offered, or the website', async () => {
  reset({ cod: { ...COD, chat_max_amount: 400 }, upi: UPI })
  await tap('buy:1:')
  assert.match(last().text, /District:/)
  reset({ cod: { ...COD, chat_max_amount: 800 }, upi: UPI })
  await tap('buy:1:')
  open().quantity = 2
  await tap('pay:cod')
  assert.match(last().text, /only for orders up to ₹800/)
  assert.deepEqual(labels(), ['Pay by UPI'])
  reset({ cod: { ...COD, chat_max_amount: 400 } })
  await tap('buy:1:')
  assert.match(last().text, /on our website/)
})

await test('products that need photos, and shops without chat payment, go to the website', async () => {
  reset()
  standIn.tables.products[0].customer_photo_count = 2
  await tap('buy:1:')
  assert.match(last().text, /website:\nhttps?:.*lamp-1/)
  reset({ cod: { enabled: true }, upi: { enabled: false } })
  await say('show me the lamp please', show('1'))
  assert.equal(last().buttons.length, 0)
})

await test('no answer while staff have the chat, while an order is being placed, or with AI off', async () => {
  reset()
  chat().reply_mode = 'manual'
  await tap('buy:1:')
  assert.equal(standIn.sent.length, 0)
  reset({ cod: COD }, { ai_auto_reply_enabled: false })
  await tap('buy:1:')
  assert.equal(standIn.sent.length, 0)
  reset()
  await tap('buy:1:')
  open().status = 'creating'
  await tap('pay:cod')
  assert.match(last().text, /being placed/)
  assert.equal(open().status, 'creating')
})

await test('typed orders use the same buttons', async () => {
  reset()
  const book: [string, Row] = ['start_checkout', { intent: 'told_us_to_book', items: '2:101*1' }]
  await say('book the tee in M size please', book, ['send_reply', { language: 'English', message: 'Tee in M. How would you like to pay?', cards: '' }])
  assert.match(last().text, /How would you like to pay/)
  assert.deepEqual(labels(), ['Pay by UPI', 'Cash on delivery'])
  assert.equal(standIn.sent.length, 1)
  standIn.tables.orders = [{ id: 1, store_id: 1, conversation_id: 5, source: 'whatsapp', shipping_address: ADDRESS, created_at: now() }]
  await say('cash on delivery is good', ['choose_payment', { method: 'cash_on_delivery' }], ['send_reply', { language: 'English', message: 'Should it go to the same address?', cards: '' }])
  assert.match(last().text, /same address\?\n\nAsha, House 1/)
  await tap('Same address')
  assert.deepEqual(labels(), ['Confirm order', 'Change'])
})

await test('the AI knows what was tapped, and answers questions in between', async () => {
  reset()
  await tap('buy:1:')
  await say('how many days for delivery?', show('', 'It takes a few days.'))
  assert.match(prompts[0], /tapped the button/)
  assert.match(prompts[0], /OPEN CHECKOUT\n\{"items":\[\{"item":"Lamp"/)
  await tap('pay:cod')
  assert.match(last().text, /District:/)
})

await test('a photo that cannot be sent goes as text with the same buttons', async () => {
  reset()
  standIn.tables.products[1].thumbnail_url = 'http://broken.test/x.jpg'
  await say('show me the tee please', show('2'))
  assert.equal(last().kind, undefined)
  assert.deepEqual(labels(), ['S', 'M'])
})

await test('WhatsApp limits: long and equal names, more than ten, and colours before sizes', () => {
  const money = (amount: number) => `₹${amount}`
  const row = (id: number, options: Row) => ({ id, name: Object.values(options).join(' / '), options, price: null, is_active: true }) as any
  const item = { id: 9, base_price: 100 } as any
  const long = nextOptionChoice(item, [row(1, { Model: 'Extra long model name number one' }), row(2, { Model: 'Extra long model name number two' })], money)
  assert.ok(long.kind === 'pick' && 'list' in asButtonsOrList(long.rows, long.what))
  const many = nextOptionChoice(item, Array.from({ length: 14 }, (_, i) => row(i + 1, { Size: String(28 + i) })), money)
  assert.ok(many.kind === 'pick' && many.rows.length === 10 && many.more)
  const mixed = nextOptionChoice(item, Array.from({ length: 12 }, (_, i) => row(i + 1, { Size: String(i % 4), Colour: ['Red', 'Blue', 'Green'][i % 3] })), money)
  assert.ok(mixed.kind === 'pick' && mixed.what === 'colour' && mixed.rows.length === 3)
  assert.equal(nextOptionChoice(item, [row(1, {})], money).kind, 'one')
})

await test('texts follow the language they type in', () => {
  assert.match(orderTexts(['ok', 'ee shirt undo sir']).pay, /Engane/)
  assert.match(orderTexts(['ഈ ഷർട്ട് ഉണ്ടോ']).pay, /എങ്ങനെ/)
  assert.match(orderTexts(['do you have this shirt']).pay, /How would/)
  assert.match(orderTexts([]).pay, /How would/)
})

await test('"book cheythathu" is not said before an order exists', () => {
  const check = (message: string) => factProblems({ message, facts: '', links: '', cards: [], knowsOrder: false, checkoutOpen: true }).length
  assert.equal(check('34 Beige Cotton Trousers aanu book cheythathu.'), 1)
  assert.equal(check('Book cheyyan size select cheyyane.'), 0)
})

await test('only our own ids are acted on', () => {
  for (const id of ['promo_stop', 'buy:', 'buy:x:1', 'pay:card', 'addr:x']) assert.equal(tappedOrderButton({ interactive: { button_reply: { id } } }), null, id)
  assert.equal(tappedOrderButton({ interactive: { list_reply: { id: 'buy:1:2' } } }), 'buy:1:2')
})

console.log('\nAll order button tests passed')
process.exit(0)
