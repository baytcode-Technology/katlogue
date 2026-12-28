import { AppError } from '../errors/app.error.js'

const MESSAGING_WINDOW_MS = 24 * 60 * 60 * 1000

/** Allow the send when there is no inbound timestamp. Reject only after 24 hours. */
export function assertWithinMessagingWindow(input: {
  lastInboundAt: string | null
  expiredMessage: string
  expiredCode: string
}): void {
  if (!input.lastInboundAt) return

  const elapsed = Date.now() - new Date(input.lastInboundAt).getTime()
  if (elapsed > MESSAGING_WINDOW_MS) {
    throw new AppError(403, input.expiredMessage, input.expiredCode)
  }
}

/**
 * Storefront WhatsApp confirmation may only auto-send inside a real open window.
 * A missing inbound timestamp means the customer has never messaged this WABA.
 */
export function isCustomerMessagingWindowOpen(lastInboundAt: string | null): boolean {
  if (!lastInboundAt) return false
  const elapsed = Date.now() - new Date(lastInboundAt).getTime()
  return Number.isFinite(elapsed) && elapsed >= 0 && elapsed <= MESSAGING_WINDOW_MS
}
