import 'dotenv/config'
import http from 'http'
import app from './app.js'
import { env, isPaymentEncryptionConfigured } from './config/env.js'
import { drainWaitingReplies, startWaitingReplies, waitingReplyHandlers } from './modules/inbox-ai/index.js'
import { startUnpaidOrderCheck, stopUnpaidOrderCheck } from './modules/orders/services/unpaid-orders.service.js'
import { initSocketServer } from './websocket/index.js'

const httpServer = http.createServer(app)
initSocketServer(httpServer)

if (!isPaymentEncryptionConfigured()) {
  console.warn(
    '[env] PAYMENT_ENCRYPTION_KEY is not set — saving Razorpay keys in the merchant app will fail until this is configured on the server.'
  )
}

httpServer.listen(env.PORT, () => {
  console.log(`Server running on port ${env.PORT}`)
  // Only the built server picks up lost replies. A developer's computer may share the live database.
  const live = import.meta.url.endsWith('.js')
  startWaitingReplies(waitingReplyHandlers, { retry: live })
  if (live) startUnpaidOrderCheck()
})

const DRAIN_MS = 25_000
let stopping = false

async function stop(signal: string): Promise<void> {
  if (stopping) return
  stopping = true
  console.log(`${signal}: finishing replies before stopping`)
  httpServer.close()
  try {
    await Promise.all([drainWaitingReplies(DRAIN_MS), stopUnpaidOrderCheck()])
  } catch (err) {
    console.error('Stopping with unfinished replies', err)
  }
  // Lets the last database connections close.
  setTimeout(() => process.exit(0), 300)
}

process.on('SIGTERM', () => void stop('SIGTERM'))
process.on('SIGINT', () => void stop('SIGINT'))
