/**
 * Browsing by tapping: categories, photo cards to swipe, and on to the order.
 * Run: npx tsx src/modules/inbox-ai/fixtures/browse-buttons.fixture.ts
 * The chat model, Meta and the database are stand-ins; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import { standIn, type Row } from './support/stand-ins.js'

process.env.INBOX_AI_AGENT = '1'
delete process.env.INBOX_AI_ENGINE

const { categoryFromName } = await import('../agent/sales-agent-catalog.js')
const { handleInboundInboxAi, handleOrderButton } = await import('../services/handle-inbound-message.service.js')
const { tappedOrderButton } = await import('../services/conversation-history.service.js')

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
    products: [
      ...Array.from({ length: 20 }, (_, i) => product(100 + i, `Shirt ${i}`, { category_id: 1, base_price: 300 + i, created_at: `2026-01-${10 + i}T00:00:00Z` })),
      product(2, 'Tee', { category_id: 2 }), product(3, 'Kurti', { category_id: 2 }),
      product(4, 'Old cap', { category_id: 3, stock_qty: 0 }),
      product(5, 'Belt', { category_id: 4 }),
      product(6, 'Sticker'),
    ],
    product_variants: [...variants(2, [{ Size: 'S' }, { Size: 'M', qty: 0 }]), ...variants(3, [{ Size: 'S' }, { Size: 'M', price: 700 }])],
    categories: [[1, 'Shirts'], [2, 'Tops'], [3, 'Caps'], [4, 'Belts']].map(([id, name]) => ({ id, store_id: 1, name, is_active: true, sort_order: 0 })),
    customers: [], orders: [], order_items: [], payments: [], inbox_ai_waiting: [],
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
  // A swipe card's button comes back in another form than an ordinary one.
  const swipe = [...standIn.sent].reverse().find((item) => item.buttons.includes(button))?.kind === 'cards'
  const raw = swipe ? { button: { payload: button.id, text: button.title } } : { interactive: { button_reply: button } }
  const before = standIn.sent.length
  await handleOrderButton({ ...incoming(button.title, raw, swipe ? 'button' : 'interactive'), button: tappedOrderButton(raw)! })
  await quiet(before)
}
async function say(text: string, ...steps: Array<[string, Row]>) {
  script = steps
  const before = standIn.sent.length
  await handleInboundInboxAi(incoming(text))
  await quiet(before)
}
const show = (cards: string, message = 'Here it is.'): [string, Row] => ['send_reply', { language: 'English', message, cards }]

if (!process.env.SHOW_LOG) console.info = console.warn = console.error = () => {}
async function test(name: string, run: () => Promise<void> | void) {
  await run()
  console.log(`ok  ${name}`)
}

const menu = ['Shirts', 'Tops', 'Belts', 'Others']
const browse = (value: string, message = 'What would you like to see?'): [string, Row] => ['send_reply', { language: 'English', message, cards: '', browse: value }]

await test('hi: the shop welcome carries the categories that have stock', async () => {
  reset(undefined, { welcome_message_enabled: true, welcome_message: 'Welcome to {shop_name}' })
  chat().ai_disclosure_sent = false
  await say('Hi')
  assert.equal(standIn.sent.length, 1)
  assert.match(last().text, /^Welcome to Shop\n\nSome replies/)
  assert.deepEqual(labels(), menu)
  assert.equal(last().kind, 'list')
  assert.equal(prompts.length, 0)
})

await test('without a welcome message the AI puts the categories under its own line', async () => {
  reset()
  await say('what do you have here', browse('categories'))
  assert.equal(standIn.sent.length, 1)
  assert.match(last().text, /^What would you like to see\?\n\nYou can also see everything/)
  assert.deepEqual(labels(), menu)
})

await test('a category: eight photo cards, best sellers first, then the newest', async () => {
  reset()
  standIn.tables.order_items = [
    { id: 1, order_id: 1, product_id: 103, quantity: 2 },
    { id: 2, order_id: 1, product_id: 101, quantity: 3 },
    { id: 3, order_id: 2, product_id: 101, quantity: 2 },
  ]
  await tap('cat:1:0')
  const cards = standIn.sent[0]
  assert.equal(cards.kind, 'cards')
  assert.deepEqual(cards.text.split('\n').slice(1).map((line) => line.split(' · ')[0]), ['Shirt 1', 'Shirt 3', 'Shirt 19', 'Shirt 18', 'Shirt 17', 'Shirt 16', 'Shirt 15', 'Shirt 14'])
  assert.match(last().text, /website:\nhttps?:/)
  assert.deepEqual(labels(), ['Show more', 'All categories'])
  await tap('Show more')
  assert.match(standIn.sent[2].text, /Shirt 13[\s\S]*Shirt 6/)
  assert.deepEqual(labels(), ['All categories'])
  await tap('All categories')
  assert.deepEqual(labels(), menu)
  assert.equal(prompts.length, 0)
})

await test('from a card straight to paying, or to the sizes', async () => {
  reset()
  await tap('cat:2:0')
  assert.equal(standIn.sent.length, 1, 'nothing more to show, so no second message')
  assert.match(last().text, /Kurti · From ₹500/)
  assert.deepEqual(last().buttons.map((button) => button.id).sort(), ['buy:2:100', 'opt:3::0'])
  await tap('opt:3::0')
  assert.deepEqual(labels(), ['S', 'M'])
  await tap('M')
  assert.match(last().text, /Kurti — M × 1 = ₹700[\s\S]*How would you like to pay/)
  await tap('buy:2:100')
  assert.match(last().text, /Tee — S × 1/)
})

await test('a swipe card tap is read in the form WhatsApp sends it', () => {
  assert.equal(tappedOrderButton({ button: { payload: 'opt:3::0', text: 'I want this' } }), 'opt:3::0')
  assert.equal(tappedOrderButton({ button: { payload: 'Stop promotions', text: 'Stop' } }), null)
})

await test('one product in a category goes out as a big photo with its button', async () => {
  reset()
  await tap('cat:4:0')
  assert.equal(last().kind, 'photo')
  assert.deepEqual(labels(), ['Order this'])
  await tap('cat:none:0')
  assert.match(last().text, /Sticker/)
})

await test('photos WhatsApp cannot show are left out, and a list is used when none work', async () => {
  reset()
  standIn.tables.products.find((row) => row.id === 119)!.thumbnail_url = 'http://img.test/b.webp'
  await tap('cat:1:0')
  assert.equal(standIn.sent[0].buttons.length, 7)
  assert.doesNotMatch(standIn.sent[0].text, /Shirt 19/)
  reset()
  for (const row of standIn.tables.products) row.thumbnail_url = null
  await tap('cat:1:0')
  assert.equal(standIn.sent[0].kind, 'list')
  assert.equal(standIn.sent[0].buttons.length, 8)
})

await test('when WhatsApp refuses the cards, the products still go out', async () => {
  reset()
  standIn.refuse = 1
  await tap('cat:1:0')
  assert.equal(standIn.sent[0].kind, 'list')
})

await test('an empty or removed category leads back to the others', async () => {
  reset()
  for (const id of ['cat:3:0', 'cat:77:0']) {
    await tap(id)
    assert.match(last().text, /Nothing is left there/)
    assert.deepEqual(labels(), menu)
  }
  for (const row of standIn.tables.products) row.stock_qty = 0
  for (const row of standIn.tables.product_variants) row.stock_qty = 0
  await tap('menu:0')
  assert.match(last().text, /not available now/)
})

await test('a shop with one category gets one See products button', async () => {
  reset()
  standIn.tables.products = standIn.tables.products.filter((row) => row.category_id === 1)
  await tap('menu:0')
  assert.deepEqual(labels(), ['See products'])
  await tap('See products')
  assert.equal(standIn.sent[1].kind, 'cards')
  assert.deepEqual(labels(), ['Show more'])
})

await test('more than ten categories: nine and a row for the rest', async () => {
  reset()
  standIn.tables.categories = Array.from({ length: 21 }, (_, i) => ({ id: i + 1, store_id: 1, name: `Group ${i + 1}`, is_active: true, sort_order: i }))
  standIn.tables.products = standIn.tables.categories.map((row) => product(200 + row.id, `Item ${row.id}`, { category_id: row.id }))
  const seen: string[] = []
  await tap('menu:0')
  for (let i = 0; i < 2; i += 1) {
    assert.equal(labels().length, 10)
    seen.push(...labels().slice(0, 9))
    await tap('Show more')
  }
  seen.push(...labels())
  assert.equal(new Set(seen).size, 21)
})

await test('the AI can open one category, and several matches go out as cards in one message', async () => {
  reset()
  await say('show me all the shirts', browse('shirts', 'Here are our shirts.'))
  assert.equal(standIn.sent[0].kind, 'cards')
  assert.match(standIn.sent[0].text, /^Here are our shirts\./)
  reset()
  await say('something to wear under 400', show('100,101,3:103', 'These fit.'))
  assert.equal(standIn.sent.length, 1)
  assert.match(last().text, /^These fit\.\n\nYou can also[^\n]*\nhttps?:[^\n]*\nShirt 0 · ₹300\nShirt 1 · ₹301\nKurti — M · ₹700$/)
  assert.deepEqual(last().buttons.map((button) => button.id), ['buy:100:', 'buy:101:', 'buy:3:103'])
  await say('is the second one cotton', show('', 'Yes.'))
  assert.match(prompts[1], /"cards":\["100","101","3:103"\]/)
})

await test('a word that only one of the shown products has is enough to choose it', async () => {
  const book: [string, Row] = ['start_checkout', { intent: 'told_us_to_book', items: '2:100*1' }]
  for (const [words, started] of [['book the tee in S please', true], ['ok book that one please', false]] as const) {
    reset()
    await say('show me something from tops', show('2,3'))
    await say(words, book, show('', 'How would you like to pay?'))
    assert.equal(open() !== null, started, words)
  }
})

await test('a category name the shop does not have goes back to the AI', async () => {
  reset()
  await say('show me shoes please now', browse('Shoes'), show('', 'We do not have shoes.'))
  assert.match(last().text, /do not have shoes/)
  assert.equal(standIn.sent.length, 1)
})

await test('the website link comes with the first things they see, once', async () => {
  reset()
  await say('what do you have here', browse('categories', 'Welcome to Shop! What are you looking for today?'))
  assert.match(last().text, /today\?\n\nYou can also see everything and order on our website:\nhttps?:\/\//)
  await say('show me two shirts please', show('100,101', 'Here you go.'))
  assert.doesNotMatch(last().text, /http/)
  reset()
  await say('show me two shirts please', show('100,101', 'Here you go.'))
  assert.match(last().text, /^Here you go\.\n\nYou can also see everything/)
  reset()
  await say('tell me about delivery please', show('', 'It takes a few days.'))
  assert.doesNotMatch(last().text, /http/)
})

await test('a welcome of their own that forgot the website still gets the link', async () => {
  reset(undefined, { welcome_message_enabled: true, welcome_message: 'Hello from {shop_name}' })
  await say('Hi')
  assert.match(last().text, /^Hello from Shop[\s\S]*website:\nhttps?:/)
  reset(undefined, { welcome_message_enabled: true, welcome_message: 'Hello, see {store_link}' })
  await say('Hi')
  assert.equal(last().text.match(/http/g)?.length, 1)
})

await test('"price is high" gets a cheaper one of the same kind, when there is one', async () => {
  reset()
  await say('show me shirt 5 please', show('105'))
  await say('vila kooduthal aanallo', show('', 'Kurakkan pattilla.'), show('104', 'Ithu kurachu kuravaanu.'))
  assert.match(prompts.length === 3 ? last().text : '', /Shirt 4[\s\S]*₹304/)
  reset()
  await say('show me shirt 0 please', show('100'))
  await say('price is too high', show('', 'This is our lowest priced shirt.'))
  assert.match(last().text, /lowest priced/)
  assert.equal(prompts.length, 2)
})

await test('a product without a category is found by its name', async () => {
  reset()
  standIn.tables.products = [
    product(1, 'Linen Shirt', { category_id: 1 }), product(2, 'Check Shirt', { category_id: 1 }),
    product(3, 'METRONAUT Men Striped Casual Shirt'), product(4, 'Printed Black T-Shirt'), product(5, 'Wall Clock'),
  ]
  standIn.tables.product_variants = []
  standIn.tables.categories = [[1, 'Shirt'], [2, 'T Shirt'], [3, 'Men']].map(([id, name]) => ({ id, store_id: 1, name, is_active: true, sort_order: 0 }))
  await tap('menu:0')
  assert.deepEqual(labels(), ['Shirt', 'T Shirt', 'Others'])
  await tap('Shirt')
  assert.match(last().text, /METRONAUT/)
  assert.doesNotMatch(last().text, /T-Shirt|Clock/)
})

await test('names: which category an uncategorised product belongs to', () => {
  const list = [['Shirt', true], ['T Shirt', true], ['Men', false], ['Rice', true], ['Cake', true]].map(([name, used]) => ({ name: String(name), used: Boolean(used) }))
  const of = (name: string) => categoryFromName(name, list)?.name ?? null
  assert.deepEqual(['Striped Shirt for Men', 'Black T-Shirt', 'Men Belt', 'Basmati rice 5 kg', 'Rice Cake', 'Phone cover'].map(of), ['Shirt', 'T Shirt', 'Men', 'Rice', 'Cake', null])
})

await test('"any other shirt" never hears that was all while more are in stock', async () => {
  reset()
  await say('show me some shirts please', show('100,101,102', 'Here.'))
  await say('any other shirt', show('', 'These are all the shirts.'), show('103,104', 'Yes, these too.'))
  assert.match(last().text, /^Yes, these too\.\nShirt 3[\s\S]*Shirt 4/)
  reset()
  await say('show me the belt please', show('5'))
  await say('any other belt', show('', 'This is the only belt now.'))
  assert.match(last().text, /only belt/)
  assert.equal(prompts.length, 2)
})

await test('the AI notice is the end of the first answer, not a message of its own', async () => {
  reset()
  chat().ai_disclosure_sent = false
  await say('what do you have here', browse('categories', 'Welcome to Shop!'))
  assert.equal(standIn.sent.length, 1)
  assert.match(last().text, /^Welcome to Shop![\s\S]*http[\s\S]*\n\nSome replies may be generated by AI\.$/)
  assert.equal(chat().ai_disclosure_sent, true)
  await say('tell me about delivery please', show('', 'A few days.'))
  assert.doesNotMatch(last().text, /generated by AI/)
})

await test('asking for the website gets the link, and a size chart is never made up', async () => {
  reset()
  await say('website undo?', show('', 'Undu sir, nokki order cheyyam.'), show('', 'Undu sir: https://shop.aishopy.io'))
  assert.equal(prompts.length, 2)
  reset()
  await say('which size fits me please', show('', 'Please see the size chart.'), show('', 'Which size do you usually wear?'))
  assert.match(last().text, /usually wear/)
})

await test('switched off, nothing of this appears', async () => {
  reset(undefined, { welcome_message_enabled: true, welcome_message: 'Welcome' })
  process.env.CHAT_BUTTONS = ''
  await say('Hi')
  assert.equal(last().buttons.length, 0)
  await say('show me two shirts please', show('100,101'))
  assert.ok(standIn.sent.every((item) => item.buttons.length === 0 && item.kind !== 'cards'))
  assert.doesNotMatch(systems[0], /browse/)
})

console.log('\nAll browsing tests passed')
process.exit(0)
