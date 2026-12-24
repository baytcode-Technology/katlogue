import { AppError } from '../../../shared/errors/app.error.js'
import { activatePaddleTransaction } from './activate-subscription.service.js'
import { verifyPaddleWebhookSignature } from './platform-paddle.service.js'

type PaddleWebhookPayload = {
  event_type?: string
  data?: {
    id?: string
    status?: string
  }
}

export async function processPlatformPaddleWebhook(
  rawBody: string,
  signature: string | undefined
): Promise<void> {
  if (!verifyPaddleWebhookSignature(rawBody, signature)) {
    throw new AppError(401, 'Invalid Paddle webhook signature', 'INVALID_WEBHOOK_SIGNATURE')
  }

  let payload: PaddleWebhookPayload
  try {
    payload = JSON.parse(rawBody) as PaddleWebhookPayload
  } catch {
    throw new AppError(400, 'Invalid webhook payload', 'INVALID_WEBHOOK')
  }

  const eventType = payload.event_type ?? ''
  const transactionId = payload.data?.id
  if (!transactionId) return

  if (eventType !== 'transaction.completed' && eventType !== 'transaction.paid') {
    return
  }

  await activatePaddleTransaction(transactionId)
}
