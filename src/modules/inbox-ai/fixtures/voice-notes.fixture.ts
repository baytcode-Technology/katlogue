/**
 * WhatsApp voice notes: heard once, answered like text, never trusted for an address or a blind order.
 * Run: npx tsx src/modules/inbox-ai/fixtures/voice-notes.fixture.ts
 * The speech model, chat model, Meta and database are stand-ins; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import axios, { type AxiosAdapter } from 'axios'
import type { LlmProvider } from '../../../shared/llm/types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import type { Product } from '../../products/types/product.types.js'
import type { Store } from '../../stores/types/store.types.js'
import type { CatalogItem } from '../agent/sales-agent-catalog.js'
import type { PendingCheckout } from '../pending-checkout.js'
import type { ConversationHistoryLine } from '../services/parse-customer-intent.service.js'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'
process.env.LLM_PROVIDER = 'openai'
process.env.LLM_API_KEY = 'test'

const store = {
  id: 1, name: 'Corner Shop', slug: 'corner', currency: 'INR', country: 'India', description: null, ai_system_prompt: null,
  shop_policies: {}, payment_config: { upi: { enabled: true, vpa: 'shop@upi' } }, custom_domain: null,
  wa_access_token: 't', wa_phone_number_id: '1',
} as unknown as Store

let spoken: string | 'fail' = ''
let audioBytes = 1000
const speech: string[] = []
const row = { id: 7, store_id: 1, type: 'audio', media_id: 'm7', raw_payload: { id: 'wamid', audio: { id: 'm7' } } as Record<string, unknown> }

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  if (url.pathname.endsWith('/audio/transcriptions')) {
    speech.push(await new Response(init.body, { headers: init.headers }).text().catch(() => ''))
    return spoken === 'fail' ? json({ error: { message: 'down' } }, 400) : json({ text: spoken })
  }
  assert.equal(url.port, '9', `unexpected call to ${url.host}`)
  if (url.pathname.endsWith('/stores')) return json(store)
  if (init.method === 'PATCH') Object.assign(row, JSON.parse(String(init.body)))
  return json(row)
}) as typeof fetch
const adapter: AxiosAdapter = async (config) => ({
  status: 200, statusText: '', headers: {}, config,
  data: config.responseType === 'arraybuffer' ? new Uint8Array(audioBytes) : { url: 'https://media.example/x', mime_type: 'audio/ogg; codecs=opus' },
})
axios.defaults.adapter = adapter
const errors: string[] = []
console.error = (...args: unknown[]) => void errors.push(String(args[0]))
console.info = () => undefined

const { toHistoryLine } = await import('../services/conversation-history.service.js')
const { hearVoiceNotes } = await import('../services/voice-notes.service.js')
const { withMediaNote } = await import('../services/reply-with-sales-agent.service.js')
const { runSalesAgent } = await import('../agent/sales-agent.js')

let failed = 0
async function test(name: string, run: () => Promise<void>) {
  try {
    await run()
    console.log(`ok  ${name}`)
  } catch (err) {
    failed += 1
    console.log(`FAIL ${name}: ${err instanceof Error ? err.message : err}`)
  }
}

const NOTE = '[sent a voice message you cannot hear]'
const inbound = (raw: Record<string, unknown> = { id: 'wamid' }) =>
  withMediaNote(
    toHistoryLine({
      id: 7, direction: 'inbound', type: 'audio', text_body: 'Voice message', caption: null, media_id: 'm7',
      timestamp: new Date().toISOString(), meta_message_id: 'wamid', raw_payload: raw,
    } as never) as ConversationHistoryLine
  )
const hear = (fresh = [inbound()], history: ConversationHistoryLine[] = []) => hearVoiceNotes({ store, fresh, history })

await test('a voice note becomes text, and the text is kept with the message', async () => {
  assert.equal(inbound().text, NOTE)
  spoken = 'ഇതിന് എത്ര രൂപ?'
  const [line] = await hear()
  assert.deepEqual([line.text, line.voice], [spoken, true])
  assert.deepEqual(row.raw_payload, { id: 'wamid', audio: { id: 'm7' }, voice_text: spoken })
  const again = inbound(row.raw_payload)
  assert.deepEqual([again.text, again.voice], [spoken, true])
  const calls = speech.length
  await hear([again])
  assert.equal(speech.length, calls, 'heard and paid for once')
})

await test('when it cannot be heard, the AI is told so', async () => {
  for (const said of ['fail', '', '...'] as const) {
    spoken = said
    const [line] = await hear()
    assert.deepEqual([line.text, line.voice], [NOTE, undefined], `"${said}"`)
  }
  assert.ok(errors.some((line) => line.includes('could not hear')))
})

await test('a repeated hint is not taken for speech', async () => {
  spoken = 'They ask about products, options, sizes, prices, quantity, delivery, payment or screenshots'
  assert.equal((await hear())[0].text, NOTE)
})

await test('a very long recording is not sent, and the switch turns it off', async () => {
  spoken = 'hello'
  const calls = speech.length
  audioBytes = 2 * 1024 * 1024
  assert.equal((await hear())[0].text, NOTE)
  audioBytes = 1000
  process.env.INBOX_AI_VOICE = '0'
  assert.equal((await hear())[0].text, NOTE)
  delete process.env.INBOX_AI_VOICE
  assert.equal(speech.length, calls)
})

const catalog = [
  {
    category: 'Rice',
    product: {
      id: 3, store_id: 1, name: 'Matta Rice', base_price: 60, description: '', images: [], thumbnail_url: 'https://i.example/x.jpg',
      is_active: true, status: 'active', track_inventory: true, stock_qty: 9, customer_photo_count: 0,
    } as unknown as Product,
    variants: [[31, '1kg'], [32, '5kg']].map(([id, name]) => ({
      id, product_id: 3, name, options: { Weight: name }, price: null, stock_qty: 9, is_active: true,
    })) as unknown as ProductVariant[],
  },
] as CatalogItem[]

type Step = [name: string, args: Record<string, unknown>]
async function turn(options: {
  said: { text: string; voice?: boolean }[]
  history?: ConversationHistoryLine[]
  checkout?: PendingCheckout | null
  steps: Step[]
}) {
  const outputs: Record<string, unknown>[] = []
  let prompt = ''
  let saved = options.checkout ?? null
  const completeWithTools: LlmProvider['completeWithTools'] = async (_system, messages, _tools, runTool) => {
    prompt = messages[0].content
    for (const [name, args] of options.steps) outputs.push((await runTool({ name, args })) as Record<string, unknown>)
    return ''
  }
  const result = await runSalesAgent({
    store, channel: 'whatsapp', newMessages: options.said, history: options.history ?? [], conversationId: 5,
    customerPhone: '919999999999', completeWithTools,
    deps: {
      loadCatalog: async () => catalog,
      loadCheckout: async () => saved,
      saveCheckout: async (next) => ((saved = next), true),
      clearCheckout: async () => ((saved = null), true),
      findOrders: async () => [],
    },
  })
  return { outputs, prompt, result, saved: () => saved }
}
const book = (items: string): Step => ['start_checkout', { intent: 'told_us_to_book', items }]
const card = (variantId: number): ConversationHistoryLine => ({
  role: 'store', text: 'Matta Rice', shown: { productId: 3, variantId, title: 'Matta Rice' },
})
const asked: ConversationHistoryLine[] = [
  { role: 'customer', text: 'randu packet 5 kilo rice venam', voice: true },
  { role: 'store', text: 'Matta Rice 5kg, 2 packet. Ith sheriyano?' },
  card(32),
]

await test('a spoken order starts only after the exact card and count were shown', async () => {
  const voice = (text: string) => [{ text, voice: true }]
  const first = await turn({ said: voice('5 kilo rice venam'), steps: [book('3:32*2')] })
  assert.match(String(first.outputs[0].error), /Not started.*3:32.*× 2/)
  assert.equal(first.saved(), null)
  const yes = await turn({ said: voice('athe'), history: asked, steps: [book('3:32*2')] })
  assert.equal(yes.saved()?.quantity, 2)
  const changed: ConversationHistoryLine[] = [
    ...asked, { role: 'customer', text: 'alla, onnu mathi', voice: true }, { role: 'store', text: 'Sheri, 1 packet mathiyo?' },
  ]
  const fewer = await turn({ said: voice('athe'), history: changed, steps: [book('3:32')] })
  assert.equal(fewer.saved()?.quantity, 1, 'not asked a third time')
  const otherCount = await turn({ said: voice('athe'), history: asked, steps: [book('3:32*3')] })
  assert.equal(otherCount.saved(), null)
  const otherOption = await turn({ said: voice('athe'), history: asked, steps: [book('3:31')] })
  assert.equal(otherOption.saved(), null)
  const typed = await turn({ said: [{ text: '5kg rice venam, book' }], steps: [book('3:32')] })
  assert.equal(typed.saved()?.variant_id, 32, 'typed orders work as before')
})

const open = { status: 'need_address', product_id: 3, variant_id: 32, quantity: 1, title: 'Matta Rice', created_at: new Date().toISOString(), address: null } as unknown as PendingCheckout
const address = { name: 'Anil', address: 'Rose House, Mannancherry', city: 'Mannancherry', district: 'Alappuzha', state: 'Kerala', postcode: '688538' }

await test('a spoken address is never saved, a typed one is', async () => {
  const heard = 'Anil, Rose House, Mannancherry, 688538'
  const voice = await turn({ said: [{ text: heard, voice: true }], checkout: open, steps: [['save_address', address]] })
  assert.match(String(voice.outputs[0].error), /never typed the name, address/)
  assert.equal(voice.saved()?.address, null)
  const later = await turn({
    said: [{ text: 'ok' }], history: [{ role: 'customer', text: heard, voice: true }], checkout: open,
    steps: [['save_address', address], ['save_address', { postcode: '688538' }]],
  })
  assert.equal(later.saved()?.address, null)
  assert.match(String(later.outputs[1].error), /never typed that PIN/)
  const typed = await turn({
    said: [{ text: 'Anil, Rose house, mannanchery, 688538' }], history: [{ role: 'customer', text: 'xx', voice: true }],
    checkout: open, steps: [['save_address', address]],
  })
  assert.equal(typed.saved()?.status, 'awaiting_proof')
})

await test('the reply uses the letters the customer types with', async () => {
  const reply = (message: string): Step => ['send_reply', { language: 'Malayalam', message, cards: '' }]
  const said = [{ text: 'ഇതിന് എത്ര രൂപ?', voice: true }]
  const script = await turn({ said, steps: [reply('അതെ, ഉണ്ട്.')] })
  assert.equal(script.result.message, 'അതെ, ഉണ്ട്.')
  const latin = await turn({ said, history: [{ role: 'customer', text: 'rice undo' }], steps: [reply('അതെ, ഉണ്ട്.'), reply('Und sir.')] })
  assert.ok(latin.outputs[0].error)
  assert.equal(latin.result.message, 'Und sir.')
})

await test('the voice rules are added only when there is a voice note', async () => {
  const reply: Step = ['send_reply', { language: 'English', message: 'Yes, we have it.', cards: '' }]
  assert.match((await turn({ said: [{ text: 'rice', voice: true }], steps: [reply] })).prompt, /"voice":true[\s\S]*machine wrote them down/)
  assert.doesNotMatch((await turn({ said: [{ text: 'rice' }], steps: [reply] })).prompt, /voice/)
})

console.log(failed ? `\n${failed} FAILED` : '\nAll voice note tests passed')
process.exit(failed ? 1 : 0)
