/**
 * Apps never receive shop keys, and floods are refused without blocking shoppers.
 * Run: npx tsx src/shared/fixtures/secrets-and-limits.fixture.ts
 * Real HTTP requests to this app on this computer; the database is an in-memory stand-in.
 */
import assert from 'node:assert/strict'
import type { AddressInfo } from 'node:net'

process.env.SUPABASE_URL = 'http://127.0.0.1:9'
delete process.env.RATE_LIMITS

const SECRETS = ['WA-TOKEN', 'IG-TOKEN', 'RZP-SECRET', 'HOOK-SECRET']
const store = {
  id: 7, owner_id: 'owner', slug: 'shop', name: 'Shop', currency: 'INR', country: 'India', is_active: true,
  subscription_plan: 'gold', subscription_expires_at: '2099-01-01', shop_policies: {}, product_count: 0, order_count: 0,
  wa_phone_number_id: '555', wa_waba_id: '666', wa_access_token: 'WA-TOKEN', ig_user_id: '777', ig_access_token: 'IG-TOKEN',
  payment_config: {
    cod: { enabled: true },
    razorpay: { enabled: true, mode: 'test', key_id: 'rzp_test_x', key_secret_encrypted: 'RZP-SECRET', webhook_secret_encrypted: 'HOOK-SECRET' },
  },
}
let user = 'owner'
let codesSent = 0
const reply = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

const http = globalThis.fetch
globalThis.fetch = (async (input: string | URL | Request, init: RequestInit = {}) => {
  const url = new URL(input instanceof Request ? input.url : String(input))
  assert.equal(url.port, '9', `only the stand-in may be called: ${url.host}`)
  if (url.pathname === '/auth/v1/user') return reply({ id: user, email: 'x@example.com', aud: 'authenticated' })
  if (url.pathname === '/auth/v1/otp') { codesSent += 1; return reply({}) }
  if (url.pathname.startsWith('/auth/')) return reply({ error: 'wrong code', msg: 'wrong code' }, 403)
  const name = url.pathname.split('/').pop()
  const rows: unknown[] =
    name === 'stores' && (!url.searchParams.has('owner_id') || url.searchParams.get('owner_id') === `eq.${user}`) ? [store]
    : name === 'store_staff' ? [{ id: 1, store_id: 7, user_id: 'staff', status: 'active' }]
    : []
  const one = new Headers(init.headers).get('accept')?.includes('vnd.pgrst.object')
  if (!one) return reply(rows)
  return rows[0] ? reply(rows[0]) : reply({ code: 'PGRST116', message: 'no rows', details: '0 rows' }, 406)
}) as typeof fetch

const { default: app } = await import('../../app.js')
const { visitorAddress } = await import('../middleware/rate-limit.middleware.js')
const server = app.listen(0, '127.0.0.1')
await new Promise((resolve) => server.once('listening', resolve))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const log = console.log.bind(console)
if (!process.env.SHOW_LOG) {
  console.warn = console.error = console.info = () => {}
  process.stdout.write = ((write) => (text: any, ...rest: any[]) =>
    /^ok |passed/.test(String(text).trim()) ? (write as any)(text, ...rest) : true)(process.stdout.write.bind(process.stdout)) as any
}
async function test(name: string, run: () => Promise<void>) {
  await run()
  log(`ok  ${name}`)
}

const call = (path: string, init: { method?: string; from?: string | null; body?: unknown; headers?: Record<string, string> } = {}) =>
  http(base + path, {
    method: init.method ?? 'GET',
    headers: {
      authorization: 'Bearer test', 'x-store-slug': 'shop',
      ...(init.from === null ? {} : { 'x-forwarded-for': init.from ?? '9.9.9.9' }),
      ...(init.body ? { 'content-type': 'application/json' } : {}),
      ...init.headers,
    },
    body: init.body ? JSON.stringify(init.body) : undefined,
  })
const post = (path: string, body: unknown, from?: string | null) => call(path, { method: 'POST', body, from })
async function statuses(count: number, run: (i: number) => Promise<Response>): Promise<Record<number, number>> {
  const seen: Record<number, number> = {}
  for (let i = 0; i < count; i += 1) {
    const { status } = await run(i)
    seen[status] = (seen[status] ?? 0) + 1
  }
  return seen
}
const order = (phone: string, from?: string | null) =>
  post('/api/public/orders', {
    items: [{ product_id: 1, quantity: 1 }], payment_method: 'cod',
    shipping_address: {
      name: 'Asha', phone_number: phone, address: 'House 1', city: 'Kochi', district: 'Ernakulam',
      state: 'Kerala', postcode: '682001', country: 'India',
    },
  }, from)

await test('owner and staff get their store without any key', async () => {
  for (const who of ['owner', 'staff']) {
    user = who
    for (const path of ['/api/stores/me?store_id=7', '/api/stores/me', '/api/stores/mine']) {
      const answer = await call(path)
      const text = await answer.text()
      assert.equal(answer.status, 200, `${who} ${path} ${text}`)
      for (const secret of SECRETS) assert.ok(!text.includes(secret), `${who} ${path} leaks ${secret}`)
      const data = JSON.parse(text).data
      const got = data.store ?? data.stores[0].store
      // What the installed apps expect is still there.
      assert.deepEqual([got.name, got.wa_phone_number_id, got.ig_user_id], ['Shop', '555', '777'])
      assert.ok('wa_access_token' in got && got.wa_access_token === null)
      assert.equal(got.payment_config.razorpay.key_id, 'rzp_test_x')
    }
  }
  user = 'owner'
  const shop = await (await call('/api/public/store')).text()
  for (const secret of SECRETS) assert.ok(!shop.includes(secret))
})

await test('the server itself still has the keys', async () => {
  const { findStoreById } = await import('../../modules/stores/repositories/store.repository.js')
  const own = await findStoreById(7)
  assert.equal(own?.wa_access_token, 'WA-TOKEN')
})

await test('the api documentation is unchanged by the filter', async () => {
  const text = await (await call('/openapi.json')).text()
  const { buildOpenApiDocument } = await import('../../openapi/document.js')
  assert.equal(text, JSON.stringify(buildOpenApiDocument()))
})

await test('a flood of sign-in codes to one email stops at six', async () => {
  const seen = await statuses(20, () => post('/api/auth/signin', { email: 'Victim@example.com' }, '1.1.1.1'))
  assert.deepEqual(seen, { 200: 6, 429: 14 })
  assert.equal(codesSent, 6)
  assert.equal((await post('/api/auth/signin', { email: 'other@example.com' }, '1.1.1.1')).status, 200)
  // From many addresses, and with the email written differently.
  codesSent = 0
  await statuses(40, (i) => post('/api/auth/signin', { email: 'VICTIM@example.com' }, `2.2.2.${i}`))
  assert.ok(codesSent <= 9, String(codesSent))
})

await test('guessing a sign-in code stops, and the real owner can still sign in', async () => {
  const guess = (from: string) => post('/api/auth/verify', { email: 'owner@example.com', otp: '123456' }, from)
  const seen = await statuses(30, () => guess('3.3.3.3'))
  assert.equal(seen[429], 20)
  assert.notEqual((await guess('4.4.4.4')).status, 429)
})

await test('a flood of orders is refused, with a clear message and a wait time', async () => {
  const seen = await statuses(60, (i) => order(`98765${String(10000 + i)}`, '5.5.5.5'))
  assert.equal(seen[429], 20)
  const refused = await order('9876599999', '5.5.5.5')
  assert.ok(Number(refused.headers.get('retry-after')) > 0)
  assert.equal(refused.headers.get('access-control-allow-origin'), '*')
  assert.match((await refused.json()).error.message, /Too many orders/)
  // Same phone from many addresses.
  const phone = await statuses(20, (i) => order('9876500000', `6.6.6.${i}`))
  assert.equal(phone[429], 5)
})

await test('made-up addresses do not get around the limit', async () => {
  const seen = await statuses(50, (i) => order(`91234${String(10000 + i)}`, `8.8.${i}.8, 7.7.7.7`))
  assert.equal(seen[429], 10)
})

await test('when the address is unknown, different shoppers are never counted as one', async () => {
  const seen = await statuses(60, (i) => order(`90000${String(10000 + i)}`, null))
  assert.equal(seen[429], undefined)
})

await test('reading the shop and provider messages are never limited', async () => {
  const shop = await statuses(150, () => call('/api/public/store', { from: '5.5.5.5' }))
  assert.deepEqual(shop, { 200: 150 })
  const hooks = await statuses(100, () => post('/api/webhooks/razorpay', { event: 'x' }, '5.5.5.5'))
  assert.equal(hooks[429], undefined)
})

await test('uploads: a big photo order passes, a flood does not', async () => {
  const photos = await statuses(310, () => call('/api/public/uploads/customer-photo', { method: 'POST', from: '5.6.7.8' }))
  assert.equal(photos[429], 10)
  const proofs = await statuses(45, () => call('/api/public/uploads/payment-proof', { method: 'POST', from: '5.6.7.8' }))
  assert.equal(proofs[429], 5)
})

await test('one switch turns the limits off', async () => {
  process.env.RATE_LIMITS = '0'
  assert.notEqual((await order('9876500000', '5.5.5.5')).status, 429)
  delete process.env.RATE_LIMITS
  assert.equal((await order('9876500000', '5.5.5.5')).status, 429)
})

await test('addresses are read correctly', async () => {
  const from = (remoteAddress: string, forwarded?: string) =>
    visitorAddress({ headers: forwarded ? { 'x-forwarded-for': forwarded } : {}, socket: { remoteAddress } } as never)
  assert.equal(from('::ffff:127.0.0.1', '1.2.3.4'), '1.2.3.4')
  assert.equal(from('5.6.7.8', '1.2.3.4'), '5.6.7.8')
  assert.equal(from('127.0.0.1', 'nonsense'), null)
  assert.equal(from('::1'), null)
  assert.equal(from('::1', '2401:4900:1c2a:0045:aaaa::1'), from('::1', '2401:4900:1c2a:45:bbbb:1:2:3'))
  assert.notEqual(from('::1', '2401:4900:1c2a:45::1'), from('::1', '2401:4900:1c2a:46::1'))
})

log('\nAll secret and limit tests passed')
process.exit(0)
