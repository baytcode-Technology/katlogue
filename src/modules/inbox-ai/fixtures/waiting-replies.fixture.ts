/**
 * No customer message is lost and none is answered twice.
 * Run: npx tsx src/modules/inbox-ai/fixtures/waiting-replies.fixture.ts
 * Uses an in-memory stand-in for the database; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import type { WaitingReply } from '../repositories/waiting-reply.repository.js'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'

type Row = WaitingReply & { locked_by: string; locked_until: string }
let rows: Row[] = []
let missing = false

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

function matches(row: Row, key: string, filter: string): boolean {
  const [op, ...rest] = filter.split('.')
  const wanted = rest.join('.')
  const value = (row as unknown as Record<string, unknown>)[key]
  const number = (input: unknown) => (typeof input === 'number' ? Number(wanted) : wanted)
  if (op === 'eq') return String(value) === wanted
  if (op === 'is') return value == null
  if (op === 'in') return wanted.replace(/[()"]/g, '').split(',').includes(String(value))
  if (op === 'lt') return (value as string) < number(value)
  if (op === 'lte') return (value as string) <= number(value)
  throw new Error(`filter ${op}`)
}

globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  assert.equal(url.port, '9', 'only the stand-in may be called')
  if (missing) return reply({ code: 'PGRST205', message: 'table not found' }, 404)
  const method = init.method ?? 'GET'
  if (method === 'POST') {
    const row = JSON.parse(String(init.body)) as Row
    if (rows.some((other) => other.message_id === row.message_id)) return reply({ code: '23505', message: 'duplicate' }, 409)
    rows.push({ ...row, attempts: 1, sending_at: null, created_at: new Date().toISOString() })
    return new Response(null, { status: 201 })
  }
  const found = rows.filter((row) =>
    [...url.searchParams].every(([key, value]) => ['select', 'order', 'limit'].includes(key) || matches(row, key, value))
  )
  if (method === 'PATCH') for (const row of found) Object.assign(row, JSON.parse(String(init.body)))
  if (method === 'DELETE') rows = rows.filter((row) => !found.includes(row))
  return reply(found)
}) as typeof fetch

const { startSending } = await import('../repositories/waiting-reply.repository.js')
const waiting = await import('../services/waiting-replies.service.js')

const chat = (messageId: number, conversationId = 5) => ({ channel: 'whatsapp' as const, conversationId, messageId })
const save = (message_id: number, over: Partial<Row> = {}) =>
  waiting.rememberWaiting({
    channel: 'whatsapp', message_id, store_id: 1, conversation_id: 5, customer_key: 'c',
    meta_message_id: null, text_body: 'hi', media: null, needs_proof: false, ...over,
  })
/** A row left behind by a server that is gone. */
const orphan = (message_id: number, over: Partial<Row> = {}) =>
  rows.push({
    channel: 'whatsapp', message_id, store_id: 1, conversation_id: message_id, customer_key: 'c', meta_message_id: null,
    text_body: 'hi', media: null, needs_proof: false, attempts: 1, sending_at: null, created_at: new Date().toISOString(),
    locked_by: 'gone', locked_until: new Date(Date.now() - 1000).toISOString(), ...over,
  })
async function check() {
  const seen = { answered: [] as number[], photos: [] as number[], staff: [] as number[] }
  await waiting.checkWaitingReplies({
    answer: (row) => void seen.answered.push(row.message_id),
    checkPhoto: (row) => void seen.photos.push(row.message_id),
    alertStaff: async (row) => void seen.staff.push(row.message_id),
  })
  return seen
}

async function test(name: string, run: () => Promise<void>) {
  rows = []
  missing = false
  await run()
  console.log(`ok  ${name}`)
}

await test('a message is remembered once and forgotten when answered', async () => {
  assert.equal(await save(1), 'saved')
  assert.equal(await save(1), 'exists')
  assert.deepEqual((await check()).answered, [])
  await waiting.markAnswered(chat(1))
  assert.equal(rows.length, 0)
})

await test('one answer covers earlier messages, but not later ones or an unchecked photo', async () => {
  await save(1)
  await save(2, { needs_proof: true })
  await save(3)
  await save(4)
  await waiting.markAnswered(chat(3))
  assert.deepEqual(rows.map((row) => row.message_id), [2, 4])
  await waiting.markProofChecked(chat(2), true)
  await waiting.markAnswered(chat(4))
})

await test('a lost message is picked up, a photo is checked again', async () => {
  orphan(10)
  orphan(11, { needs_proof: true, created_at: new Date(Date.now() - 3600_000).toISOString() })
  const seen = await check()
  assert.deepEqual([seen.answered, seen.photos, seen.staff], [[10], [11], []])
  assert.deepEqual((await check()).answered, [])
  await waiting.markAnswered(chat(10, 10))
  await waiting.markProofChecked(chat(11, 11), true)
})

await test('half sent, tried three times or too old goes to staff', async () => {
  orphan(20, { sending_at: new Date().toISOString() })
  orphan(21, { attempts: 3 })
  orphan(22, { created_at: new Date(Date.now() - 11 * 60_000).toISOString() })
  const seen = await check()
  assert.deepEqual([seen.answered, seen.staff], [[], [20, 21, 22]])
  assert.equal(rows.length, 0)
})

await test('a reply starts going out only once, and never from a server that lost the chat', async () => {
  await save(30)
  assert.equal(await startSending(chat(30)), true)
  assert.equal(await startSending(chat(30)), false)
  await waiting.handBack(chat(30), { notSent: true })
  assert.equal(await startSending(chat(30)), true)
  await waiting.handBack(chat(30), { notSent: true })
  rows[0].locked_by = 'another server'
  assert.equal(await startSending(chat(30)), false)
})

await test('without the table, replies still go out', async () => {
  missing = true
  assert.equal(await save(40), 'off')
  assert.equal(await startSending(chat(40)), true)
  await waiting.markAnswered(chat(40))
  assert.deepEqual((await check()).answered, [])
})

console.log('\nAll waiting reply tests passed')
process.exit(0)
