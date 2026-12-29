import { createHmac, timingSafeEqual } from 'crypto'
import { env, isPaddleConfigured, paddleApiBaseUrl } from '../../../config/env.js'
import { AppError } from '../../../shared/errors/app.error.js'

export type PaddleTransaction = {
  id: string
  status: string
  subscription_id: string | null
  custom_data: Record<string, unknown> | null
  checkout_url: string | null
}

type PaddleApiResponse<T> = {
  data?: T
  error?: { detail?: string; message?: string }
}

function paddlePriceId(plan: 'silver' | 'gold' | 'business'): string {
  const priceId =
    plan === 'silver'
      ? env.PADDLE.PRICE_ID_SILVER
      : plan === 'business'
        ? env.PADDLE.PRICE_ID
        : env.PADDLE.PRICE_ID_GOLD ?? env.PADDLE.PRICE_ID
  if (!priceId) {
    throw new AppError(
      503,
      `Paddle ${plan} price is not configured`,
      'PADDLE_NOT_CONFIGURED'
    )
  }
  return priceId
}

function assertPaddleConfigured(): { apiKey: string } {
  if (!isPaddleConfigured()) {
    throw new AppError(503, 'Paddle subscription billing is not configured', 'PADDLE_NOT_CONFIGURED')
  }

  return {
    apiKey: env.PADDLE.API_KEY!,
  }
}

async function paddleRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const { apiKey } = assertPaddleConfigured()
  const response = await fetch(`${paddleApiBaseUrl()}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
      ...(init?.headers ?? {}),
    },
  })

  const body = (await response.json()) as PaddleApiResponse<T>
  if (!response.ok || !body.data) {
    throw new AppError(
      502,
      body.error?.detail || body.error?.message || 'Paddle request failed',
      'PADDLE_REQUEST_FAILED'
    )
  }

  return body.data
}

function mapTransaction(raw: {
  id: string
  status: string
  subscription_id?: string | null
  custom_data?: Record<string, unknown> | null
  checkout?: { url?: string | null } | null
}): PaddleTransaction {
  return {
    id: raw.id,
    status: raw.status,
    subscription_id: raw.subscription_id ?? null,
    custom_data: raw.custom_data ?? null,
    checkout_url: raw.checkout?.url ?? null,
  }
}

export async function createPaddleSubscriptionTransaction(input: {
  storeId: number
  ownerId: string
  plan: 'silver' | 'gold' | 'business'
}): Promise<PaddleTransaction> {
  assertPaddleConfigured()
  const priceId = paddlePriceId(input.plan)
  const created = await paddleRequest<{
    id: string
    status: string
    subscription_id?: string | null
    custom_data?: Record<string, unknown> | null
    checkout?: { url?: string | null } | null
  }>('/transactions', {
    method: 'POST',
    body: JSON.stringify({
      items: [{ price_id: priceId, quantity: 1 }],
      collection_mode: 'automatic',
      custom_data: {
        store_id: String(input.storeId),
        owner_id: input.ownerId,
        plan: input.plan,
      },
    }),
  })

  const transaction = mapTransaction(created)
  if (!transaction.checkout_url) {
    throw new AppError(
      502,
      'Paddle did not return a checkout link. Set the default payment link in Paddle.',
      'PADDLE_CHECKOUT_URL_MISSING'
    )
  }

  return transaction
}

export async function getPaddleTransaction(transactionId: string): Promise<PaddleTransaction> {
  const raw = await paddleRequest<{
    id: string
    status: string
    subscription_id?: string | null
    custom_data?: Record<string, unknown> | null
    checkout?: { url?: string | null } | null
  }>(`/transactions/${encodeURIComponent(transactionId)}`)

  return mapTransaction(raw)
}

export function isPaddleTransactionPaid(status: string): boolean {
  return status === 'completed' || status === 'paid'
}

export function verifyPaddleWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
  const secret = env.PADDLE.WEBHOOK_SECRET
  if (!secret || !signatureHeader) return false

  const parts = Object.fromEntries(
    signatureHeader.split(';').map((part) => {
      const [key, ...rest] = part.split('=')
      return [key?.trim(), rest.join('=').trim()]
    })
  )
  const timestamp = parts.ts
  const signature = parts.h1
  if (!timestamp || !signature) return false

  const expected = createHmac('sha256', secret).update(`${timestamp}:${rawBody}`).digest('hex')
  try {
    return timingSafeEqual(Buffer.from(expected), Buffer.from(signature))
  } catch {
    return false
  }
}
