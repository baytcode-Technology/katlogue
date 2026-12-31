/**
 * Two buyers at the same moment. Run: npx tsx src/modules/orders/fixtures/stock-race.fixture.ts
 * Uses an in-memory stand-in for the database; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'

type Row = Record<string, unknown> & { id: number }
const tables: Record<string, Row[]> = {}
let nextId = 1
let failWrites = ''

const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  await new Promise((resolve) => setTimeout(resolve, Math.random() * 6))
  const url = new URL(input instanceof Request ? input.url : String(input))
  assert.equal(url.port, '9', 'only the stand-in may be called')
  const name = url.pathname.split('/').pop()!
  const all = (tables[name] ??= [])
  const method = (init.method ?? 'GET').toUpperCase()
  if (method === 'POST') {
    const row = JSON.parse(String(init.body)) as Row
    if (all.some((other) => other.store_id === row.store_id && other.order_number === row.order_number)) {
      return reply({ code: '23505', message: 'duplicate key value violates unique constraint "orders_store_id_order_number_unique"' }, 409)
    }
    const saved = { ...row, id: nextId++, created_at: new Date().toISOString() }
    all.push(saved)
    return reply(saved, 201)
  }
  let rows = all.filter((row) =>
    [...url.searchParams].every(([key, value]) => !value.startsWith('eq.') || String(row[key]) === value.slice(3))
  )
  if (method === 'PATCH') {
    if (failWrites === name) return reply({ code: 'XX000', message: 'write failed' }, 500)
    for (const row of rows) Object.assign(row, JSON.parse(String(init.body)))
  }
  if (url.searchParams.get('order') === 'id.desc') rows = [...rows].sort((a, b) => b.id - a.id)
  rows = rows.slice(0, Number(url.searchParams.get('limit') ?? 1000))
  return reply(rows)
}) as typeof fetch

const { takeStock } = await import('../../products/services/stock.service.js')
const { insertOrderWithNextNumber } = await import('../repositories/order.repository.js')

const tee = { id: 1, name: 'Tee', track_inventory: true } as Product
const mug = { id: 2, name: 'Mug', track_inventory: true } as Product
const gift = { id: 3, name: 'Gift wrap', track_inventory: false } as Product
const small = { id: 11, product_id: 1, name: 'Small' } as ProductVariant

const teeLine = (quantity = 1) => ({ product: tee, variant: small, quantity })
const mugLine = (quantity = 1) => ({ product: mug, variant: null, quantity })
const stock = () => [tables.product_variants[0].stock_qty, tables.products[0].stock_qty]
function shelf(tees: number, mugs: number) {
  tables.product_variants = [{ id: 11, stock_qty: tees }]
  tables.products = [{ id: 2, stock_qty: mugs }, { id: 3, stock_qty: 0 }]
}
const code = (result: PromiseSettledResult<unknown>) =>
  result.status === 'fulfilled' ? 'ok' : (result.reason as { code?: string }).code ?? 'unknown'

async function test(name: string, run: () => Promise<void>) {
  await run()
  console.log(`ok  ${name}`)
}

await test('only as many buyers succeed as there are pieces', async () => {
  shelf(5, 0)
  const results = (await Promise.allSettled(
    Array.from({ length: 15 }, () => takeStock([teeLine()], { allowNegative: false }))
  )).map(code)
  assert.equal(results.filter((result) => result === 'ok').length, 5)
  assert.equal(results.filter((result) => result === 'INSUFFICIENT_STOCK').length, 10)
  assert.deepEqual(stock(), [0, 0])
})

await test('no sale is lost when there is plenty of stock', async () => {
  shelf(50, 50)
  await Promise.all(Array.from({ length: 15 }, () => takeStock([teeLine(2), mugLine()], { allowNegative: false })))
  assert.deepEqual(stock(), [20, 35])
})

await test('an order takes all of its items or none', async () => {
  shelf(3, 0)
  await assert.rejects(takeStock([teeLine(), mugLine()], { allowNegative: false }), /Insufficient stock for Mug/)
  assert.deepEqual(stock(), [3, 0])
  shelf(0, 3)
  await assert.rejects(takeStock([teeLine(), mugLine()], { allowNegative: false }), /Insufficient stock for Tee \(Small\)/)
  assert.deepEqual(stock(), [0, 3])
})

await test('crossed carts for the last pieces: exactly one wins', async () => {
  shelf(1, 1)
  const results = (await Promise.allSettled([
    takeStock([teeLine(), mugLine()], { allowNegative: false }),
    takeStock([mugLine(), teeLine()], { allowNegative: false }),
  ])).map(code).sort()
  assert.deepEqual(results, ['INSUFFICIENT_STOCK', 'ok'])
  assert.deepEqual(stock(), [0, 0])
})

await test('the same item on two lines is counted together', async () => {
  shelf(1, 0)
  await assert.rejects(takeStock([teeLine(), teeLine()], { allowNegative: false }), /Insufficient/)
  assert.deepEqual(stock(), [1, 0])
})

await test('untracked items never block, counter sales may go below zero, undo restores', async () => {
  shelf(0, 0)
  await takeStock([{ product: gift, variant: null, quantity: 5 }], { allowNegative: false })
  const undo = await takeStock([teeLine(2)], { allowNegative: true })
  assert.deepEqual(stock(), [-2, 0])
  await undo()
  assert.deepEqual(stock(), [0, 0])
})

await test('a database error on the second item gives back the first', async () => {
  shelf(4, 4)
  failWrites = 'products'
  await assert.rejects(takeStock([teeLine(), mugLine()], { allowNegative: false }), /write failed/)
  failWrites = ''
  assert.deepEqual(stock(), [4, 4])
})

await test('orders at the same moment get different numbers, also past 1000 a month', async () => {
  tables.orders = []
  const row = { store_id: 1 } as Parameters<typeof insertOrderWithNextNumber>[0]
  const first = await insertOrderWithNextNumber(row)
  const prefix = first.order_number.slice(0, first.order_number.lastIndexOf('-'))
  for (let seq = 2; seq <= 1200; seq += 1) {
    tables.orders.push({ id: nextId++, store_id: 1, order_number: `${prefix}-${seq}`, created_at: new Date().toISOString() })
  }
  const made = await Promise.all(Array.from({ length: 12 }, () => insertOrderWithNextNumber(row)))
  const sequence = made.map((order) => Number(order.order_number.split('-').pop())).sort((a, b) => a - b)
  assert.deepEqual(sequence, Array.from({ length: 12 }, (_, i) => 1201 + i))
})

console.log('\nAll stock tests passed')
process.exit(0)
