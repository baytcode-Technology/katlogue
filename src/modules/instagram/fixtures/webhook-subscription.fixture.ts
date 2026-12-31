/**
 * Opening chats does not subscribe to Instagram again and again.
 * Run: npx tsx src/modules/instagram/fixtures/webhook-subscription.fixture.ts
 * Meta is a stand-in; nothing leaves this process.
 */
import assert from 'node:assert/strict'
import axios, { AxiosError, type AxiosAdapter, type AxiosResponse } from 'axios'
import type { Store } from '../../stores/types/store.types.js'
import {
  ensureInstagramWebhookSubscription as subscribeNow,
  recheckInstagramWebhookSubscription as recheck,
} from '../services/instagram-api.service.js'

type Answer = 'ok' | 'too many' | 'down'
let answer: Answer = 'ok'
let calls = 0
const adapter: AxiosAdapter = async (config) => {
  calls += 1
  const reply = (status: number, data: unknown): AxiosResponse => ({ status, data, statusText: '', headers: {}, config })
  if (answer === 'ok') return reply(200, { success: true })
  const failed =
    answer === 'too many'
      ? reply(400, { error: { code: 4, message: 'Subscribed Apps API called too many times too quickly.' } })
      : reply(500, { error: { code: 2, message: 'Service unavailable' } })
  throw new AxiosError('Request failed', 'ERR', config, null, failed)
}
axios.defaults.adapter = adapter

const realNow = Date.now
let passed = 0
Date.now = () => realNow() + passed
const MINUTE = 60_000
const store = (id: string, token = 'token') => ({ ig_user_id: id, ig_access_token: token }) as unknown as Store

/** Calls Meta received while the chat list was opened this many times. */
async function open(target: Store, times = 20): Promise<number> {
  const before = calls
  for (let i = 0; i < times; i += 1) recheck(target)
  await new Promise((resolve) => setTimeout(resolve, 20))
  return calls - before
}
async function test(name: string, run: () => Promise<void>) {
  answer = 'ok'
  await run()
  console.log(`ok  ${name}`)
}

await test('20 opens call Meta once, then once a day', async () => {
  assert.equal(await open(store('1')), 1)
  passed += 23 * 60 * MINUTE
  assert.equal(await open(store('1')), 0)
  passed += 61 * MINUTE
  assert.equal(await open(store('1')), 1)
})

await test('no call right after connecting; a new token is checked', async () => {
  await subscribeNow(store('2'))
  assert.equal(await open(store('2')), 0)
  assert.equal(await open(store('2', 'new token')), 1)
})

await test('after "too many calls", one try and then an hour of silence', async () => {
  answer = 'too many'
  assert.equal(await open(store('3')), 1)
  passed += 59 * MINUTE
  assert.equal(await open(store('3')), 0)
  answer = 'ok'
  passed += 2 * MINUTE
  assert.equal(await open(store('3')), 1)
  passed += 60 * MINUTE
  assert.equal(await open(store('3')), 0)
})

await test('another failure tries both addresses, then waits 10 minutes', async () => {
  answer = 'down'
  assert.equal(await open(store('4')), 2)
  passed += 9 * MINUTE
  assert.equal(await open(store('4')), 0)
  passed += 2 * MINUTE
  assert.equal(await open(store('4')), 2)
})

await test('connecting is never held back, and still reports a failure', async () => {
  answer = 'too many'
  await assert.rejects(subscribeNow(store('5')), /too many times/)
  answer = 'ok'
  const before = calls
  await subscribeNow(store('5'))
  assert.equal(calls - before, 1)
})

await test('one store does not affect another; a store without Instagram is skipped', async () => {
  assert.equal(await open(store('6')), 1)
  assert.equal(await open(store('7')), 1)
  assert.equal(await open({ ig_user_id: null, ig_access_token: null } as unknown as Store), 0)
})

console.log('\nAll Instagram subscription tests passed')
process.exit(0)
