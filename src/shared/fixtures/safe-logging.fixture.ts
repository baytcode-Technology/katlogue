/**
 * No access token reaches the log. Run: npx tsx src/shared/fixtures/safe-logging.fixture.ts
 * Requests go to a server inside this process.
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { format, inspect } from 'node:util'
import axios from 'axios'
import { hideSecrets } from '../lib/safe-logging.js'

const TOKEN = 'EAAfakefakefakefakefake1234567890'
const server = http.createServer((req, res) => {
  if (req.url?.includes('/hang')) return
  res.writeHead(400, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: { message: `Malformed access token ${TOKEN}`, code: 190 } }))
})
await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`

const request = { headers: { Authorization: `Bearer ${TOKEN}` }, params: { access_token: TOKEN } }
const failed = await axios.post(`${base}/v1/messages`, { secret: TOKEN }, request).catch((err: unknown) => err)
const timedOut = await axios.get(`${base}/hang`, { ...request, timeout: 100 }).catch((err: unknown) => err)

for (const err of [failed, timedOut]) {
  const logs = [
    inspect(err), format('failed %s', err), format('failed', err), format('%o', { nested: { err } }),
    JSON.stringify(err), inspect(Object.assign(new Error('outer'), { cause: err })), inspect([err], { depth: 9, showHidden: true }),
  ]
  for (const log of logs) assert.doesNotMatch(log, /EAAfake|Bearer/, log.slice(0, 400))
}
assert.match(inspect(failed), /^Request failed: POST http:\/\/127\.0\.0\.1:\d+\/v1\/messages 400 Malformed access token \[hidden\] \(code 190\)/)
assert.match(inspect(timedOut), /ECONNABORTED timeout of 100ms exceeded/)
assert.ok(axios.isAxiosError(failed) && failed.response?.status === 400, 'the code still sees the full error')
console.log('ok  failed requests are logged without tokens')

assert.equal(
  hideSecrets('/cb?code=abc123&hub.verify_token=xyz&hub.mode=subscribe&page=2'),
  '/cb?code=[hidden]&hub.verify_token=[hidden]&hub.mode=subscribe&page=2'
)
assert.equal(hideSecrets('/product/linen-8?variant=19&src=wa_5'), '/product/linen-8?variant=19&src=wa_5')
console.log('ok  codes and tokens in addresses are hidden, normal addresses are not')

console.log('\nAll safe logging tests passed')
process.exit(0)
