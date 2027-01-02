/**
 * Sales agent: the model decides what is meant, code owns the facts.
 * The model is scripted here, so no network, database, or paid call is used.
 * Run: npx tsx src/modules/inbox-ai/fixtures/sales-agent.fixture.ts
 */
import assert from 'node:assert/strict'
import { runInChatOrder } from '../debounce.js'
import type { LlmProvider } from '../../../shared/llm/types.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import type { Store } from '../../stores/types/store.types.js'
import { checkoutItems, parsePendingCheckout, type PendingCheckout } from '../pending-checkout.js'
import { searchItems, type CatalogItem } from '../agent/sales-agent-catalog.js'
import { runSalesAgent, salesCardCaption } from '../agent/sales-agent.js'
import { splitNewMessages, toHistoryLine } from '../services/conversation-history.service.js'
import { attachRepliedMessages } from '../services/replied-message.service.js'
import { isClosing, isRepeatedClosing } from '../services/skip-automated-inbound.js'
import { rememberPaymentPhoto, withMediaNote } from '../services/reply-with-sales-agent.service.js'
import type { ConversationHistoryLine } from '../services/parse-customer-intent.service.js'

let failed = 0
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn()
    console.log(`  ok ${name}`)
  } catch (err) {
    failed += 1
    console.error(`  FAIL ${name}:`, err instanceof Error ? err.message : err)
  }
}
console.info = () => undefined

const store = {
  id: 1,
  name: 'Shrox',
  slug: 'shrox',
  currency: 'INR',
  country: 'IN',
  description: null,
  ai_system_prompt: null,
  shop_policies: {},
  payment_config: { upi: { enabled: true, vpa: 'shop@upi' } },
  custom_domain: null,
  custom_domain_status: null,
} as unknown as Store

type Row = [id: number, options: Record<string, string>, extra?: { price?: number; stock?: number }]

function item(id: number, name: string, category: string, price: number, rows: Row[] = [], more: Partial<Product> = {}): CatalogItem {
  const product = {
    id, store_id: 1, name, base_price: price, description: '', sku: null, images: [],
    thumbnail_url: 'https://img.example/x.jpg', is_active: true, status: 'active',
    track_inventory: true, stock_qty: 5, mark_as_sold: false, mark_as_non_inventory: false,
    customer_photo_count: 0, delivery_business_days: null, restock_note: null, ...more,
  } as unknown as Product
  const variants = rows.map(([variantId, options, extra]) => ({
    id: variantId, product_id: id, name: Object.values(options).join(' / '), options,
    price: extra?.price ?? null, stock_qty: extra?.stock ?? 5, mark_as_sold: false,
    mark_as_non_inventory: false, sku: null, image_url: null, is_active: true,
  })) as unknown as ProductVariant[]
  return { product, variants, category }
}

const clothes = [
  item(18, 'METRONAUT Men Regular Fit Striped Spread Collar Casual Shirt', 'Shirt', 399, [
    [84, { Color: 'Yellow', Size: 'S' }],
    [85, { Color: 'Light Green', Size: 'M' }],
    [86, { Color: 'Sky Blue', Size: 'M' }],
    [87, { Color: 'Yellow', Size: 'M' }],
    [88, { Color: 'Sky Blue', Size: 'S' }],
    [89, { Color: 'Light Green', Size: 'S' }, { stock: 0 }],
  ]),
  item(8, 'Linen Shirt', 'Shirt', 566, [[18, { Color: 'Blue', Size: 'SM' }]]),
  item(9, 'Plain Round Neck', 'T Shirt', 299),
]
const grocery = [
  item(1, 'Matta Rice', 'Grocery', 60, [
    [11, { Weight: '1kg' }, { price: 60 }],
    [12, { Weight: '5kg' }, { price: 290 }],
  ]),
  item(2, 'Kerala Mixture', 'Snacks', 80, [[21, { Weight: '500g' }]]),
]
const electronics = [
  item(31, 'Preethi Mixer Grinder', 'Kitchen', 3499, [[311, { Power: '750W' }], [312, { Power: '500W' }]]),
  item(32, 'Fast Charger', 'Mobile', 799),
  item(33, 'Redmi Phone', 'Mobile', 12999, [[331, { RAM: '6GB' }], [332, { RAM: '8GB' }, { price: 14999 }]]),
]
const bakery = [
  item(41, 'Chocolate Truffle Cake', 'Cakes', 650, [[411, { Weight: '1kg', Flavour: 'Dark' }]]),
  item(42, 'Photo Cake', 'Cakes', 900, [], { customer_photo_count: 1 }),
]

type Step = [name: string, args: Record<string, unknown>]

/** Plays fixed tool calls and records what each returned. */
function script(steps: Step[], outputs: unknown[] = [], prompts: string[] = []): LlmProvider['completeWithTools'] {
  return async (system, messages, _tools, runTool, options) => {
    prompts.push(system, messages[0].content)
    for (const [name, args] of steps) {
      outputs.push(await runTool({ name, args }))
      if (options?.isDone?.()) return ''
    }
    throw new Error('script ended')
  }
}

async function turn(options: {
  catalog: CatalogItem[]
  said: string | string[]
  repliedTo?: ConversationHistoryLine['repliedTo']
  steps: Step[]
  checkout?: PendingCheckout | null
  history?: ConversationHistoryLine[]
  channel?: 'whatsapp' | 'instagram'
  locked?: boolean
  store?: Store
}) {
  const db = { checkout: options.checkout ?? null }
  const outputs: any[] = []
  const prompts: string[] = []
  const result = await runSalesAgent({
    store: options.store ?? store,
    channel: options.channel ?? 'whatsapp',
    newMessages: [options.said].flat().map((text) => ({ text, repliedTo: options.repliedTo })),
    history: options.history ?? [],
    conversationId: 5,
    customerPhone: '919999999999',
    deps: {
      loadCatalog: async () => options.catalog,
      loadCheckout: async () => db.checkout,
      saveCheckout: async (next) => (options.locked ? false : ((db.checkout = next), true)),
      clearCheckout: async () => (options.locked ? false : ((db.checkout = null), true)),
      findOrders: async () => [],
    },
    completeWithTools: script(options.steps, outputs, prompts),
  })
  return { ...result, checkout: db.checkout, outputs, prompts }
}

const shown = (variantId: number): ConversationHistoryLine => ({
  role: 'store',
  text: 'METRONAUT shirt ₹399',
  shown: { productId: 18, variantId, title: 'METRONAUT' },
})
const address = {
  name: 'Nuaim', phone_number: '919999999999', address: 'Mannancherry', city: 'Alappuzha',
  district: 'Alappuzha', state: 'Kerala', postcode: '688538',
}
const paying = (over: Partial<PendingCheckout> = {}): PendingCheckout => ({
  status: 'awaiting_proof', product_id: 18, variant_id: 84, quantity: 1, title: 'METRONAUT — Yellow / S',
  address, created_at: new Date().toISOString(), ...over,
})

console.log('the chat in the screenshots')

await test('"S undo ith": the right answer is sent unchanged with the matching card', async () => {
  const message = 'Yes sir, S size Sky Blue il und.'
  const out = await turn({
    catalog: clothes, said: 'S undo ith', history: [shown(85), shown(86)],
    steps: [['search_products', { query: 'metronaut shirt' }], ['send_reply', { message, cards: '18:88' }]],
  })
  assert.equal(out.message, message)
  assert.equal(out.cards[0].variant?.id, 88)
})

await test('"size m alle sm undo": a card that does not match the words goes back to the model', async () => {
  const message = 'Light Green S illa sir, Sky Blue S und.'
  const out = await turn({
    catalog: clothes, said: 'Ith size m alle sm undo', history: [shown(85)],
    steps: [['send_reply', { message, cards: '18:87' }], ['send_reply', { message, cards: '18:88' }]],
  })
  assert.match(JSON.stringify(out.outputs[0]), /Size S but the card is Size M/)
  assert.equal(out.cards[0].variant?.id, 88)
})

await test('the address is understood in one go, then payment is requested', async () => {
  const out = await turn({
    catalog: clothes, said: 'Nuaim, mannancherry, alappuzhe, kerala,688538',
    checkout: paying({ status: 'need_address', address: null }),
    steps: [
      ['save_address', { name: 'Nuaim', address: 'Mannancherry', city: 'Alappuzha', district: 'Alappuzha', state: 'Kerala', postcode: '688538' }],
      ['send_reply', { message: 'Sheri sir, payment details ayakkam.', cards: '' }],
    ],
  })
  assert.equal(out.checkout?.status, 'awaiting_proof')
  assert.equal(out.payment?.total, 399)
})

await test('a second message fills only what was missing, and the model is told what that is', async () => {
  const out = await turn({
    catalog: clothes, said: 'Nuaim, alappuzha',
    checkout: paying({ status: 'need_address', address: { ...address, name: '', district: '' } }),
    steps: [['save_address', { name: 'Nuaim', district: 'Alappuzha' }], ['send_reply', { message: 'Sheri sir.', cards: '' }]],
  })
  assert.match(out.prompts[1], /"stillNeeded":\["name","district"\]/)
  assert.equal(out.checkout?.address?.address, 'Mannancherry')
  assert.equal(out.payment?.total, 399)
})

await test('"Hi" during payment gets a real answer, not the screenshot line', async () => {
  const out = await turn({
    catalog: clothes, said: 'Hi', checkout: paying(),
    steps: [['send_reply', { message: 'Hi sir! Payment cheythal screenshot ayakku.', cards: '' }]],
  })
  assert.equal(out.message, 'Hi sir! Payment cheythal screenshot ayakku.')
  assert.equal(out.payment, null)
  assert.equal(out.checkout?.status, 'awaiting_proof')
})

await test('changing the item during payment keeps the address and asks for the new amount', async () => {
  const out = await turn({
    catalog: clothes, said: 'Linen shirt mathi', checkout: paying(),
    steps: [
      ['start_checkout', { items: '8:18*2' }],
      ['start_checkout', { items: '8:18*2' }],
      ['send_reply', { message: 'Sheri sir, maatti.', cards: '' }],
    ],
  })
  assert.equal(out.checkout?.product_id, 8)
  assert.equal(out.checkout?.address?.name, 'Nuaim')
  assert.equal(out.payment?.total, 1132)
})

await test('asking about another option during payment changes nothing', async () => {
  const out = await turn({
    catalog: clothes, said: 'Ith size m alle sm undo', checkout: paying(),
    steps: [['start_checkout', { items: '8:18*1' }], ['send_reply', { message: 'Und sir, maattano?', cards: '' }]],
  })
  assert.match(out.outputs[0].error, /Not changed/)
  assert.equal(out.checkout?.product_id, 18)
  assert.equal(out.payment, null)
})

await test('stopping during payment closes the checkout', async () => {
  const out = await turn({
    catalog: clothes, said: 'venda', checkout: paying(),
    steps: [['cancel_checkout', {}], ['send_reply', { message: 'Sheri sir.', cards: '' }]],
  })
  assert.equal(out.checkout, null)
  assert.equal(out.payment, null)
})

console.log('facts stay in code')

await test('an invented price, link, order, or product is never sent', async () => {
  const bad: Step[] = [
    ['send_reply', { message: 'Only ₹250 for you.', cards: '' }],
    ['send_reply', { message: '250 rupees mathi sir.', cards: '' }],
    ['send_reply', { message: 'Pay at https://evil.example/pay', cards: '' }],
    ['send_reply', { message: 'Your order is confirmed.', cards: '' }],
    ['send_reply', { message: 'Order ABC26-101 is ready.', cards: '' }],
    ['send_reply', { message: 'Nokku sir.', cards: '999:1' }],
  ]
  const out = await turn({ catalog: clothes, said: '250 rupakku tharumo', steps: bad })
  assert.equal(out.message, null)
  for (const reply of out.outputs) assert.ok(reply.problems.length > 0)
})

await test('real prices and totals are allowed', async () => {
  const out = await turn({
    catalog: clothes, said: '2 ennam ethra',
    steps: [['search_products', { query: 'metronaut' }], ['send_reply', { message: '2 ennam ₹798 aakum sir.', cards: '18:84' }]],
  })
  assert.equal(out.message, '2 ennam ₹798 aakum sir.')
})

await test('sold out options cannot be sent or booked', async () => {
  const out = await turn({
    catalog: clothes, said: 'light green S',
    steps: [
      ['start_checkout', { items: '18:89*1' }],
      ['send_reply', { message: 'Ithu nokku.', cards: '18:89' }],
      ['send_reply', { message: 'Athu theernnu sir.', cards: '' }],
    ],
  })
  assert.match(out.outputs[0].error, /out of stock/)
  assert.ok(out.outputs[1].error)
  assert.equal(out.checkout, null)
})

await test('a PIN the customer never typed is refused', async () => {
  const out = await turn({
    catalog: clothes, said: 'Nuaim, Mannancherry', checkout: paying({ status: 'need_address', address: null }),
    steps: [['save_address', { name: 'Nuaim', postcode: '688001' }], ['send_reply', { message: 'PIN koodi tharumo?', cards: '' }]],
  })
  assert.match(out.outputs[0].error, /never typed that PIN/)
  assert.equal(out.checkout?.address, null)
})

await test('nothing changes while a payment is becoming an order', async () => {
  const out = await turn({
    catalog: clothes, said: 'cancel', checkout: paying(), locked: true,
    steps: [['cancel_checkout', {}], ['send_reply', { message: 'Team ningale contact cheyyum sir.', cards: '' }]],
  })
  assert.match(out.outputs[0].error, /turned into an order/)
  assert.ok(out.checkout)
})

await test('a model failure after the address was saved still sends the payment request', async () => {
  const out = await turn({
    catalog: clothes, said: 'Nuaim Mannancherry Alappuzha Kerala 688538',
    checkout: paying({ status: 'need_address', address: null }), steps: [['save_address', address]],
  })
  assert.equal(out.message, null)
  assert.equal(out.payment?.total, 399)
})

console.log('mistakes seen with the real model')

await test('a question never starts an order', async () => {
  const out = await turn({
    catalog: electronics, said: 'mixer undo',
    steps: [['start_checkout', { intent: 'only_asking', items: '31:312*1' }], ['send_reply', { message: 'Und sir.', cards: '31:312' }]],
  })
  assert.match(out.outputs[0].error, /only asked/)
  assert.equal(out.checkout, null)
})

await test('an English reply to a Manglish customer goes back once', async () => {
  const language = 'Malayalam in English letters'
  const out = await turn({
    catalog: clothes, said: 'Linen shirt available aahno',
    steps: [
      ['send_reply', { language, message: 'Yes, we have it in blue. Would you like to see the shirt?', cards: '8:18' }],
      ['send_reply', { language, message: 'Und sir, ithu nokku.', cards: '8:18' }],
    ],
  })
  assert.match(out.outputs[0].problems[0], /but your message is English/)
  assert.equal(out.message, 'Und sir, ithu nokku.')
})

await test('the same search is not repeated, and nothing is called booked too early', async () => {
  const out = await turn({
    catalog: clothes, said: 'Yes book chey',
    steps: [
      ['search_products', { query: 'plain round neck' }],
      ['search_products', { query: 'round neck plain' }],
      ['send_reply', { message: 'Order book cheythu sir.', cards: '9' }],
      ['send_reply', { message: 'Sheri sir, address tharumo?', cards: '9' }],
    ],
  })
  assert.match(out.outputs[1].error, /already have/)
  assert.match(out.outputs[2].problems[0], /No order is placed/)
  assert.equal(out.message, 'Sheri sir, address tharumo?')
})

await test('a question in Malayalam script is answered in Malayalam script', async () => {
  const out = await turn({
    catalog: electronics, said: 'മിക്സർ ഉണ്ടോ?',
    steps: [['send_reply', { message: 'Und sir.', cards: '31:312' }], ['send_reply', { message: 'ഉണ്ട് സർ.', cards: '31:312' }]],
  })
  assert.match(out.outputs[0].problems[0], /same script/)
  assert.equal(out.message, 'ഉണ്ട് സർ.')
})

await test('a village address without a street asks only for the district', async () => {
  const out = await turn({
    catalog: clothes, said: ['Nuaim, mannancherry, kerala 688538', 'Alappuzha'],
    checkout: paying({ status: 'need_address', address: null }),
    steps: [
      ['save_address', { name: 'Nuaim', city: 'Mannancherry', state: 'Kerala', postcode: '688538' }],
      ['save_address', { district: 'Alappuzha' }],
      ['send_reply', { message: 'Sheri sir.', cards: '' }],
    ],
  })
  assert.deepEqual(out.outputs[0].stillNeeded, ['district'])
  assert.equal(out.checkout?.address?.address, 'Mannancherry')
  assert.equal(out.payment?.total, 399)
})

await test('"cancelled" cannot be said while the checkout is open', async () => {
  const out = await turn({
    catalog: clothes, said: 'venda sir', checkout: paying(),
    steps: [
      ['connect_helpline', { reason: 'cancel' }],
      ['send_reply', { message: 'Okay sir, cancelled.', cards: '' }],
      ['cancel_checkout', {}],
      ['send_reply', { message: 'Okay sir, cancelled.', cards: '' }],
    ],
  })
  assert.match(out.outputs[0].error, /cancel_checkout/)
  assert.match(out.outputs[1].problems[0], /still open/)
  assert.equal(out.checkout, null)
  assert.equal(out.helpline, false)
})

await test('an address keeps the language of the chat, both ways', async () => {
  const reply = (text: string): Step => ['send_reply', { language: 'English', message: text, cards: '' }]
  const english = 'Address received. Payment details are below, please pay and send the screenshot.'
  const run = (before: string, first: string, ...then: Step[]) => turn({
    catalog: clothes, said: 'Name: Nuaim\nPin: 688538', checkout: paying({ status: 'need_address' }),
    history: [{ role: 'store', text: before }],
    steps: [['save_address', { name: 'Nuaim', postcode: '688538' }], reply(first), ...then],
  })
  assert.equal((await run('Sheri sir, address ayakkamo?', english, reply('Address kitti sir.'))).message, 'Address kitti sir.')
  assert.equal((await run('Got 1 Preethi Mixer Grinder (750W) and 1 65W Fast Charger. Please send your name, full address, city, district, state, and PIN.', 'Thanks, Nuaim. Payment details ayachittundu.', reply(english))).message, english)
})

console.log('replying to a selected message')

const raw = (over: Record<string, unknown>) => toHistoryLine({
  id: 1, meta_message_id: 'x', direction: 'outbound', type: 'text', text_body: 'x', caption: null, raw_payload: {}, timestamp: null, ...over,
} as unknown as Parameters<typeof toHistoryLine>[0])!
const link = 'https://shrox.aishopy.io/product/linen-shirt-8?variant=18&src=wa_5'

await test('the selected message is found for AI cards, staff cards, old messages and Instagram', async () => {
  const card = raw({ id: 1, meta_message_id: 'ai', raw_payload: { source: 'inbox_ai', productId: 18, variantId: 84, productTitle: 'METRONAUT' } })
  const staff = raw({ id: 2, meta_message_id: 'staff', type: 'image', caption: `Linen Shirt\n₹566\n\n${link}` })
  const says = (id: number, payload: object) => raw({ id, meta_message_id: `c${id}`, direction: 'inbound', text_body: 'ith venam', raw_payload: payload })
  const lines = [
    card, staff,
    says(3, { context: { id: 'ai' } }), says(4, { context: { id: 'staff' } }),
    says(5, { message: { reply_to: { mid: 'old' } } }), says(6, { context: { id: 'gone' } }), says(7, {}),
  ]
  const asked: string[] = []
  const out = await attachRepliedMessages(lines, lines, async (id) => {
    asked.push(id)
    if (id === 'gone') throw new Error('lookup down')
    return raw({ meta_message_id: 'old', text_body: 'Two: https://a.b/product/x-1 https://a.b/product/y-2' })
  })
  assert.deepEqual(asked, ['old', 'gone'])
  assert.deepEqual(out.slice(2).map((row) => row.repliedTo?.shown?.productId ?? null), [18, 8, null, null, null])
  assert.equal(out[3].repliedTo?.shown?.variantId, 18)
  assert.match(out[4].repliedTo!.text, /^Two/)
  assert.equal(out[5].repliedTo, undefined)
})

await test('"this one" books the selected card, not the newest one', async () => {
  const out = await turn({
    catalog: clothes, said: 'ith venam', history: [shown(84), shown(86)],
    repliedTo: { role: 'store', text: 'METRONAUT', shown: { productId: 18, variantId: 84, title: 'METRONAUT' } },
    steps: [
      ['start_checkout', { intent: 'told_us_to_book', items: '18:86*1' }],
      ['start_checkout', { intent: 'told_us_to_book', items: '18:84*1' }],
      ['send_reply', { message: 'Sheri sir, address ayakkamo?', cards: '' }],
    ],
  })
  assert.match(out.prompts[1], /"customer":"ith venam","repliedTo":\{"shop":"METRONAUT","card":"18:84"\}/)
  assert.match(out.prompts[1], /"selectedCard":"18:84","selectedOption":"Yellow \/ S"/)
  assert.match(out.outputs[0].error, /replied to the card of METRONAUT Yellow \/ S/)
  assert.equal(out.checkout?.variant_id, 84)
})

await test('"this" after several products, with none selected, is questioned once', async () => {
  const tee: ConversationHistoryLine = { role: 'store', text: 'Tee', shown: { productId: 9, variantId: null, title: 'Tee' } }
  const book: Step = ['start_checkout', { intent: 'told_us_to_book', items: '9*1' }]
  const ask: Step = ['send_reply', { message: 'Shirt aano tee aano sir?', cards: '' }]
  const out = await turn({ catalog: clothes, said: 'ith venam', history: [{ role: 'customer', text: 'hi' }, shown(84), tee], steps: [book, ask] })
  assert.match(out.outputs[0].error, /showed 2 different products/)
  assert.equal(out.checkout, null)
  const one = await turn({ catalog: clothes, said: 'ith venam', history: [shown(84), { role: 'customer', text: 'tee undo' }, tee], steps: [book, ask] })
  assert.equal(one.checkout?.product_id, 9)
})

await test('a selected product that is gone does not break the reply', async () => {
  const out = await turn({
    catalog: clothes, said: 'ith undo', repliedTo: { role: 'store', text: 'Old', shown: { productId: 999, variantId: 1, title: 'Old Shirt' } },
    steps: [['send_reply', { message: 'Athu ippol illa sir.', cards: '' }]],
  })
  assert.match(out.prompts[1], /No longer sold/)
  assert.equal(out.message, 'Athu ippol illa sir.')
})

console.log('several products in one order')

const twoItems: Step = ['start_checkout', { intent: 'told_us_to_book', items: '8:18*1, 9*2' }]

await test('the shirt and pant chat: both are kept, paid for and shown', async () => {
  const booked = await turn({
    catalog: clothes, said: 'ee shirtum teeyum okay, tee 2 ennam',
    steps: [twoItems, ['send_reply', { message: 'Sheri sir, address ayakkamo?', cards: '' }]],
  })
  assert.equal(booked.checkout?.more_items?.length, 1)
  const stored = parsePendingCheckout(JSON.parse(JSON.stringify(booked.checkout)))
  assert.equal(checkoutItems(stored!).length, 2)
  const paid = await turn({
    catalog: clothes, said: 'Nuaim Mannancherry Alappuzha Kerala 688538', checkout: stored,
    steps: [['save_address', address], ['send_reply', { message: 'Address kitti.', cards: '' }]],
  })
  assert.equal(paid.payment?.total, 566 + 299 * 2)
  assert.deepEqual(paid.payment?.items.map((row) => row.price), [566, 598])
})

await test('booking a second item can not silently drop the first', async () => {
  const open = paying({ status: 'need_address', address: null })
  const steps: Step[] = [
    ['start_checkout', { intent: 'told_us_to_book', items: '9*1' }],
    ['start_checkout', { intent: 'told_us_to_book', items: '18:84*1, 9*1' }],
    ['send_reply', { message: 'Sheri sir, address ayakkamo?', cards: '' }],
  ]
  const out = await turn({ catalog: clothes, said: 'tee koodi venam', checkout: open, steps })
  assert.match(out.outputs[0].error, /drops METRONAUT/)
  assert.equal(checkoutItems(out.checkout!).length, 2)
})

await test('adding an item during payment asks for the new total, removing one works too', async () => {
  const add = await turn({
    catalog: clothes, said: 'tee koodi venam', checkout: paying(),
    steps: [
      ['start_checkout', { intent: 'changed_open_checkout', items: '18:84*1, 9*1' }],
      ['start_checkout', { intent: 'changed_open_checkout', items: '18:84*1, 9*1' }],
      ['send_reply', { message: 'Sheri sir.', cards: '' }],
    ],
  })
  assert.equal(add.payment?.total, 698)
  const drop = await turn({
    catalog: clothes, said: 'shirt venda, tee mathi', checkout: add.checkout,
    steps: [
      ['start_checkout', { intent: 'changed_open_checkout', items: '9*1' }],
      ['start_checkout', { intent: 'changed_open_checkout', items: '9*1' }],
      ['send_reply', { message: 'Sheri sir.', cards: '' }],
    ],
  })
  assert.equal(drop.payment?.total, 299)
  assert.equal(drop.checkout?.more_items, undefined)
})

await test('nothing is called booked before the payment is checked', async () => {
  for (const message of ['Booked: 1 tee.', 'Randu ennam book cheythittundu.', "Sure. I've booked both.", 'Dono book kiye hain.']) {
    const out = await turn({ catalog: clothes, said: 'ok', steps: [['send_reply', { message, cards: '' }]] })
    assert.match(out.outputs[0].problems[0], /No order is placed/)
  }
})

await test('asking the total of two items books nothing', async () => {
  const out = await turn({
    catalog: clothes, said: 'randum koode ethra',
    steps: [
      ['start_checkout', { intent: 'only_asking', items: '8:18*1, 9*1' }],
      ['send_reply', { message: 'Randum koode ₹865 aakum sir.', cards: '' }],
    ],
  })
  assert.equal(out.message, 'Randum koode ₹865 aakum sir.')
  assert.equal(out.checkout, null)
})

await test('more pieces than the shop has are refused before payment', async () => {
  const out = await turn({
    catalog: clothes, said: '9 ennam venam',
    steps: [
      ['start_checkout', { intent: 'told_us_to_book', items: '9*4, 9*5' }],
      ['send_reply', { message: '5 ennam mathrame ullu sir, mathiyo?', cards: '' }],
    ],
  })
  assert.match(out.outputs[0].error, /Only 5 left/)
  assert.equal(out.checkout, null)
})

await test('a stored order with a broken item is not charged', () => {
  assert.equal(parsePendingCheckout({ ...paying(), more_items: [{ product_id: 9 }] }), null)
  assert.equal(checkoutItems(parsePendingCheckout(paying())!).length, 1)
})

console.log('every industry')

await test('grocery: weight is an option, and the 5kg price is used', async () => {
  const out = await turn({
    catalog: grocery, said: '5 kg ari venam',
    steps: [['search_products', { query: 'rice 5 kg' }], ['start_checkout', { items: '1:12*1' }], ['send_reply', { message: 'Sheri sir, address tharumo?', cards: '' }]],
  })
  assert.equal(out.outputs[0].products[0].name, 'Matta Rice')
  assert.equal(out.outputs[1].total.replace(/\s/g, ''), '₹290')
  assert.equal(out.checkout?.quantity, 1)
})

await test('5 kg is never booked as 1 kg', async () => {
  const out = await turn({
    catalog: grocery, said: '5 kg venam',
    steps: [
      ['start_checkout', { items: '1:11*5' }],
      ['start_checkout', { items: '1:12*1' }],
      ['send_reply', { message: 'Sheri sir, address tharumo?', cards: '' }],
    ],
  })
  assert.match(out.outputs[0].error, /asked for 5kg/)
  assert.equal(out.checkout?.variant_id, 12)
  assert.equal(out.checkout?.quantity, 1)
})

await test('a product with options cannot be booked without choosing one', async () => {
  const out = await turn({
    catalog: electronics, said: 'book redmi',
    steps: [['start_checkout', { items: '33*1' }], ['send_reply', { message: '6GB or 8GB?', cards: '' }]],
  })
  assert.match(out.outputs[0].error, /Choose a variantId/)
  assert.equal(out.checkout, null)
})

await test('search does not confuse different things', () => {
  const names = (catalog: CatalogItem[], query: string) => searchItems(catalog, query).items.map((row) => row.product.id)
  const all = [...clothes, ...grocery, ...electronics, ...bakery]
  assert.deepEqual(names(all, 'mixer'), [31])
  assert.deepEqual(names(all, 'mixture'), [2])
  assert.deepEqual(names(all, 'charger'), [32])
  assert.deepEqual(names(all, 'cakes').sort(), [41, 42])
  assert.deepEqual(names(all, 't-shirt'), [9])
  assert.ok(!names(all, 'shirt').includes(9))
  assert.equal(names(all, 'linnen shirt')[0], 8)
  assert.equal(names(all, '8 gb phone')[0], 33)
  assert.deepEqual(searchItems(all, 'sofa').unmatched, ['sofa'])
  assert.equal(searchItems(all, '').total, all.length)
})

await test('cards list whatever options the owner made', async () => {
  const out = await turn({ catalog: bakery, said: 'truffle', steps: [['send_reply', { message: 'Ithu nokku.', cards: '41:411' }]] })
  assert.match(salesCardCaption(out.cards[0], 'INR'), /Weight: 1kg \| Flavour: Dark/)
})

await test('photo products, shops without UPI, and Instagram order on the website', async () => {
  const photo = await turn({
    catalog: bakery, said: 'photo cake book',
    steps: [['start_checkout', { items: '42*1' }], ['send_reply', { message: 'Linkil order cheyyam.', cards: '42' }]],
  })
  assert.equal(photo.outputs[0].orderOnWebsite, true)
  assert.equal(photo.checkout, null)
  const noUpi = await turn({
    catalog: bakery, said: 'book', store: { ...store, payment_config: {} } as Store,
    steps: [['start_checkout', { items: '41:411*1' }], ['send_reply', { message: 'Linkil order cheyyam.', cards: '41:411' }]],
  })
  assert.equal(noUpi.outputs[0].orderOnWebsite, true)
  const insta = await turn({
    catalog: bakery, said: 'book', channel: 'instagram',
    steps: [['start_checkout', { items: '41:411*1' }], ['send_reply', { message: 'Order from the link.', cards: '41:411' }]],
  })
  assert.match(insta.outputs[0].error, /Unknown tool/)
})

await test('instructions name no trade of their own', async () => {
  const out = await turn({ catalog: grocery, said: 'hi', steps: [['send_reply', { message: 'Hi!', cards: '' }]] })
  assert.doesNotMatch(out.prompts[0], /shirt|cloth|fashion/i)
  assert.match(out.prompts[0], /Categories: Grocery, Snacks/)
})

console.log('no message is lost')

const line = (id: number, role: 'customer' | 'store', staff = false): ConversationHistoryLine => ({ id, role, text: `m${id}`, ...(staff ? { staff } : {}) })
const fresh = (lines: ConversationHistoryLine[], upTo: number | null) => splitNewMessages(lines, upTo).fresh.map((row) => row.id)

await test('quick messages are answered together', () => {
  assert.deepEqual(fresh([line(1, 'customer'), line(2, 'store'), line(3, 'customer'), line(4, 'customer')], null), [3, 4])
})
await test('a message sent while the reply was being written is still answered', () => {
  assert.deepEqual(fresh([line(1, 'customer'), line(2, 'customer'), line(3, 'store')], 1), [2])
})
await test('what staff already answered is not answered again', () => {
  assert.deepEqual(fresh([line(1, 'customer'), line(2, 'store'), line(3, 'customer'), line(4, 'store', true), line(5, 'customer')], 1), [5])
})
await test('"ok" after an order is not read together with the payment photo or a reaction', () => {
  rememberPaymentPhoto(702)
  const chat = ([
    { id: 701, role: 'store', text: 'Pay' },
    { id: 702, role: 'customer', text: 'Photo', media: 'image' },
    { id: 703, role: 'store', text: 'Order DEC26-46 is in.' },
    { id: 704, role: 'customer', text: 'Reacted 👍', media: 'reaction' },
    { id: 705, role: 'customer', text: 'Ok' },
  ] as ConversationHistoryLine[]).map((line) => withMediaNote(line))
  const { fresh, history } = splitNewMessages(chat, 700)
  assert.deepEqual(fresh.map((row) => row.text), ['Ok'])
  assert.match(history[1].text, /payment screenshot; it was checked/)
  // A photo nobody checked is still answered.
  const other = withMediaNote({ id: 706, role: 'customer', text: 'Photo', media: 'image' })
  assert.deepEqual(splitNewMessages([other], 700).fresh.length, 1)
})
await test('a second "thanks" is left alone, but "ok" to a question is answered', () => {
  for (const text of ['ok', 'Ok sir', 'Thanks!', 'sheri', '👍🏻', '🙏❤️', 'ok thank you']) assert.ok(isClosing(text), text)
  for (const text of ['ok book cheyyu', 'thanks, when will it come', 'L', '2', 'ok?']) assert.ok(!isClosing(text), text)
  const chat = (shop: string): ConversationHistoryLine[] => [{ role: 'customer', text: 'ok' }, { role: 'store', text: shop }]
  assert.equal(isRepeatedClosing(['thanks'], chat('Thank you sir 😊')), true)
  assert.equal(isRepeatedClosing(['ok'], chat('Blue edukkatte?')), false)
  assert.equal(isRepeatedClosing(['ok'], [{ role: 'customer', text: 'order evide' }, { role: 'store', text: 'Nale varum.' }]), false)
})
await test('one chat runs in order even after a failure', async () => {
  const seen: number[] = []
  const slow = runInChatOrder('a', async () => { await new Promise((done) => setTimeout(done, 30)); seen.push(1); throw new Error('x') })
  const next = runInChatOrder('a', async () => { seen.push(2) })
  await assert.rejects(slow)
  await next
  assert.deepEqual(seen, [1, 2])
})

console.log(failed ? `${failed} failed` : 'all passed')
process.exit(failed ? 1 : 0)
