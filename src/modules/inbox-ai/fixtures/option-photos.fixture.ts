/**
 * Customers see a colour before they choose and pay for it, and photo requests are answered.
 * Run: npx tsx src/modules/inbox-ai/fixtures/option-photos.fixture.ts
 * The chat model, Meta and the database are stand-ins; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import { standIn, type Row } from './support/stand-ins.js'

process.env.INBOX_AI_AGENT = '1'
delete process.env.INBOX_AI_ENGINE

const { handleInboundInboxAi, handleOrderButton } = await import('../services/handle-inbound-message.service.js')
const { tappedOrderButton } = await import('../services/conversation-history.service.js')

const UPI = { enabled: true, vpa: 'shop@upi' }
const COD = { enabled: true, chat_enabled: true }
const now = () => new Date().toISOString()
const { orderTexts } = await import('../lib/order-buttons.js')
const { productCards } = await import('../lib/product-cards.js')
const { photoOption } = await import('../lib/option-photos.js')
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
      product(21, 'Printed Black T-Shirt', { category_id: 1, base_price: 368, thumbnail_url: 'http://img.test/white.jpg' }),
      product(1, 'Lamp', { category_id: 2 }),
    ],
    product_variants: variants(21, ['S', 'M', 'L', 'XL'].flatMap((Size) => ['White', 'Black', 'Green'].map((Colour) => ({ Size, Colour })))).map((row) => ({
      ...row,
      // Like real shops: only one size of each colour has the photo, and Green has none.
      image_url: row.options.Size === 'S' && row.options.Colour !== 'Green' ? `http://img.test/${row.options.Colour.toLowerCase()}.jpg` : null,
    })),
    categories: [[1, 'T Shirt'], [2, 'Lamps']].map(([id, name]) => ({ id, store_id: 1, name, is_active: true, sort_order: 0 })),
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

const BLACK = 'http://img.test/black.jpg'
const WHITE = 'http://img.test/white.jpg'
const sentPhotos = () =>
  standIn.tables.whatsapp_messages.filter((row) => row.direction === 'outbound').map((row) => row.raw_payload?.photo ?? null)
const variantOf = (name: string) => standIn.tables.product_variants.find((row) => row.name === name)!

await test('a category with one product shows each colour, with price and sizes', async () => {
  reset()
  await tap('cat:1:0')
  assert.equal(standIn.sent[0].kind, 'cards')
  assert.match(standIn.sent[0].text, /^Printed Black T-Shirt\nWhich colour do you like/)
  assert.match(standIn.sent[0].text, /Black · ₹368\nSize: S, M, L, XL/)
  assert.equal(standIn.sent[0].buttons.length, 2)
  // Green has no photo, so it is offered without pretending.
  assert.match(standIn.sent[1].text, /also have/)
  assert.deepEqual(labels(), ['Green'])
  assert.ok(standIn.sent.every((item) => !item.text.includes('http')))
})

await test('the chosen colour comes as its own photo with the sizes, then paying', async () => {
  reset()
  await tap('opt:21::0')
  const black = standIn.sent[0].buttons[1]
  await tap(black.id)
  const [photo, list] = standIn.sent.slice(-2)
  assert.equal(photo.kind, 'photo')
  assert.match(photo.text, /— Black\n₹368$/)
  assert.equal(sentPhotos().slice(-2)[0], BLACK)
  assert.match(list.text, /Which size would you like/)
  assert.deepEqual(labels(), ['S', 'M', 'L', 'XL'])
  await tap('M')
  assert.match(last().text, /M \/ Black × 1 = ₹368[\s\S]*Good choice! How would you like to pay/)
  assert.equal(last().kind, undefined, 'the photo was just sent, so it is not repeated')
})

await test('few sizes fit under the photo itself', async () => {
  reset()
  for (const row of standIn.tables.product_variants) if (/^X?L /.test(row.name)) row.stock_qty = 0
  await tap('opt:21::0')
  await tap(standIn.sent[0].buttons[1].id)
  assert.equal(last().kind, 'photo')
  assert.match(last().text, /^Which size would you like\?\n\nPrinted Black T-Shirt — Black\n₹368$/)
  assert.deepEqual(labels(), ['S', 'M'])
})

await test('a colour they have not seen is shown with the payment question', async () => {
  reset()
  await tap(`buy:21:${variantOf('M / Black').id}`)
  assert.equal(last().kind, 'photo')
  assert.equal(sentPhotos().pop(), BLACK)
  assert.deepEqual(labels(), ['Pay by UPI', 'Cash on delivery'])
  reset({ cod: COD })
  await tap(`buy:21:${variantOf('M / Black').id}`)
  assert.deepEqual(standIn.sent.map((item) => item.kind), ['photo', undefined])
  assert.match(last().text, /District:/)
})

await test('only one colour left: its photo, not the main one of another colour', async () => {
  reset()
  for (const row of standIn.tables.product_variants) if (row.options.Colour !== 'Black') row.stock_qty = 0
  await tap('cat:1:0')
  assert.equal(sentPhotos()[0], BLACK)
})

await test('when WhatsApp refuses the colour cards, colours can still be chosen', async () => {
  reset()
  standIn.refuse = 1
  await tap('opt:21::0')
  assert.deepEqual(labels(), ['White', 'Black', 'Green'])
})

await test('the AI line and the colour cards go out as one message', async () => {
  reset()
  await say('t shirt undo?', show('21', 'Und sir, nokku.'))
  assert.match(standIn.sent[0].text, /^Und sir, nokku\.\n\nPrinted Black T-Shirt\nEthu colour aanu ishtam/)
})

await test('typed exact order: the photo comes with the payment question, once', async () => {
  reset()
  const book: [string, Row] = ['start_checkout', { intent: 'told_us_to_book', items: `21:${variantOf('M / Black').id}*1` }]
  // The AI attaches its card as well; the photo still comes only once.
  await say('book the black one in M please', book, show(`21:${variantOf('M / Black').id}`, 'How would you like to pay?'))
  assert.equal(standIn.sent.length, 1)
  assert.equal(last().kind, 'photo')
  assert.equal(sentPhotos().pop(), BLACK)
  assert.deepEqual(labels(), ['Pay by UPI', 'Cash on delivery'])
})

await test('the real chat: a photo request in the middle of an order', async () => {
  reset()
  standIn.tables.whatsapp_messages.push({
    id: 1, store_id: 1, conversation_id: 5, direction: 'outbound', type: 'image', text_body: 'Printed Black T-Shirt', caption: null, meta_message_id: 'o1', timestamp: now(), created_at: now(),
    raw_payload: { source: 'inbox_ai', productId: 21, variantId: null, productTitle: 'Printed Black T-Shirt', photo: WHITE },
  })
  const id = variantOf('S / Black').id
  chat().pending_checkout = { status: 'need_address', product_id: 21, variant_id: id, quantity: 1, title: 'Printed Black T-Shirt — S / Black', address: null, created_at: now() }
  // It first answers as it did that day, and is sent back.
  await say('black t shirt image ayack', show('', 'Image card-il kaanunnundallo'), show(`21:${id}`, 'Ithaa black.'))
  assert.match(prompts[0], /"photoShows":"Colour White"/)
  assert.equal(sentPhotos().pop(), BLACK)
  assert.match(standIn.sent[0].text, /^Ithaa black/)
  assert.ok(open(), 'the order is kept')

  const words = 'no order cheyyahnam adyam t shirtinte photo kahnick black'
  await say(words, ['cancel_checkout', {}], show(`21:${id}`, 'Sheri, order ippol venda.'), show(`21:${id}`, 'Sheri, ithaa photo.'))
  assert.ok(open(), 'not cancelled')
  assert.ok(standIn.sent.every((item) => !/order ippol venda/.test(item.text)))
  await tap('pay:cod')
  assert.match(last().text, /oru message-il/, 'the buttons stay in Manglish')
  await say('venda cancel cheyyu', ['cancel_checkout', {}], show('', 'Sheri sir.'))
  assert.equal(open(), null)
})

await test('a colour without a photo is not passed off as one', async () => {
  reset()
  const green = `21:${variantOf('S / Green').id}`
  await say('green t shirt photo undo', show(green, 'Green photo nokku.'), show(green, 'Green undu, pakshe separate photo illa.'))
  assert.match(standIn.sent[0].text, /separate photo illa/)
})

await test('"illa" after a photo request sends the photo again', async () => {
  reset()
  const black = `21:${variantOf('S / Black').id}`
  await say('black photo kaanikku', show(black, 'Ithaa.'))
  await say('illa', show('', 'Ayachittundu.'), show(black, 'Onnu koode ayakkunnu.'))
  assert.match(standIn.sent.slice(-2)[0].text, /Onnu koode/)
  assert.equal(sentPhotos().pop(), BLACK)
})

const COTTON = (colours: string[]) => {
  standIn.tables.products.push(
    product(30, 'Loose Trousers', { category_id: 2, base_price: 499, thumbnail_url: 'http://img.test/brown.jpg' }),
    product(31, 'Cotton Trousers', { category_id: 2, base_price: 469, thumbnail_url: 'http://img.test/beige.jpg' })
  )
  standIn.tables.product_variants.push(
    ...variants(31, ['34', '36'].flatMap((Size) => colours.map((Colour) => ({ Size, Colour })))).map((row) => ({
      ...row, image_url: `http://img.test/${row.options.Colour.toLowerCase()}.jpg`,
    }))
  )
}
const photosOfLast = () => standIn.tables.whatsapp_messages.filter((row) => row.raw_payload?.products).pop()?.raw_payload.products.map((row: Row) => row.photo.split('/').pop())

await test('several products: the cards say what each comes in', async () => {
  reset()
  COTTON(['Beige', 'Grey'])
  await say('need pants for this t shirt', show('31,30', 'The beige one suits it.'))
  assert.match(last().text, /Cotton Trousers · ₹469\nColour: Beige, Grey · Size: 34, 36/)
  assert.deepEqual(photosOfLast(), ['beige.jpg', 'brown.jpg'])
})

await test('"any other colours" about several products shows every colour, not the same photos', async () => {
  reset()
  COTTON(['Beige', 'Grey'])
  await say('need pants for this t shirt', show('30,31'))
  await say('any other colours', show('30,31', 'The cotton one also comes in grey.'))
  assert.deepEqual(photosOfLast(), ['brown.jpg', 'beige.jpg', 'grey.jpg'])
  assert.match(last().text, /Cotton Trousers — Grey · ₹469\nSize: 34, 36/)
})

await test('a colour they name is the one on the card', async () => {
  reset()
  COTTON(['Beige', 'Grey'])
  await say('do you have grey trousers', show('30,31'))
  assert.deepEqual(photosOfLast(), ['brown.jpg', 'grey.jpg'])
})

await test('a colour the AI picks leaves the size to the customer', async () => {
  reset()
  COTTON(['Beige', 'Grey'])
  const id = (name: string) => standIn.tables.product_variants.find((row) => row.product_id === 31 && row.name === name)!.id
  await say('any other colours in this', show(`31:${id('34 / Beige')},31:${id('34 / Grey')}`))
  assert.ok(last().buttons.every((button) => button.id.startsWith('opt:31:')))
  await tap(last().buttons[1].id)
  assert.deepEqual(labels(), ['34', '36'])
  reset()
  COTTON(['Beige', 'Grey'])
  const exact = (name: string) => standIn.tables.product_variants.find((row) => row.product_id === 31 && row.name === name)!.id
  await say('I take size 36, which colours', show(`31:${exact('36 / Beige')},31:${exact('36 / Grey')}`))
  assert.ok(last().buttons.every((button) => button.id.startsWith('buy:31:')))
})

await test('photos they are looking at are not sent again', async () => {
  reset()
  COTTON(['Beige'])
  await say('need pants for this t shirt', show('30,31'))
  const before = standIn.sent.length
  await say('only have these pants', show('30,31', 'These are the two.'), show('', 'Yes, these two. The beige suits black.'))
  assert.equal(standIn.sent.length, before + 1)
  assert.match(last().text, /^Yes, these two/)
  // Asking for them again is fine.
  await say('show the photos again', show('30,31', 'Here.'))
  assert.deepEqual(photosOfLast(), ['brown.jpg', 'beige.jpg'])
})

await test('ten cards at most, and every product keeps one', () => {
  const colours = Array.from({ length: 12 }, (_, i) => ({ id: i + 1, options: { Colour: `Shade ${i}` }, image_url: `p${i}`, is_active: true, price: null, stock_qty: 1 }))
  const item = (id: number, rows: Row[]) => ({ item: { product: product(id, `P${id}`) as any, variants: rows as any }, variant: null })
  const cards = productCards([item(1, colours), item(2, []), item(3, [])], 'other colours?', String)
  assert.equal(cards.length, 10)
  assert.deepEqual([...new Set(cards.map((card) => card.from))], [0, 1, 2])
})

await test('language: the spellings they used, and a bare product name', () => {
  const manglish = /Engane/
  for (const line of ['no order cheyyahnam adyam t shirtinte photo kahnick black', 'black t shirt image ayack', 'photo kaanikku']) assert.match(orderTexts([line]).pay, manglish, line)
  assert.match(orderTexts(['black t shirt M size', 'ee shirt undo']).pay, manglish)
  assert.match(orderTexts(['can you show it in black', 'ee shirt undo']).pay, /How would/)
  for (const line of ['show me the black one', 'the tint is nice', 'a pointe shoe', 'vendor details please']) assert.match(orderTexts([line]).pay, /How would/, line)
})

await test('which option the photos are about', () => {
  const row = (options: Row, image_url: string | null) => ({ options, image_url, name: Object.values(options).join(' / '), is_active: true }) as any
  assert.equal(photoOption([row({ Size: 'S', Colour: 'Red' }, 'r'), row({ Size: 'M', Colour: 'Blue' }, 'b')]), 'Colour')
  assert.equal(photoOption([row({ Size: '1 kg' }, 'a'), row({ Size: '5 kg' }, 'b')]), 'Size')
  assert.equal(photoOption([row({ Colour: 'Red' }, 'same'), row({ Colour: 'Blue' }, 'same')]), null)
  assert.equal(photoOption([row({ Colour: 'Red' }, null), row({ Colour: 'Blue' }, 'b')]), null)
})

console.log('\nAll option photo tests passed')
process.exit(0)
