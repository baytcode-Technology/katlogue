import { AppError } from '../../../shared/errors/app.error.js'
import type { PaidOn } from '../pending-checkout.js'
import { completeImageJson } from '../../../shared/llm/openai.provider.js'

export type PaymentScreenshotRead = {
  isPaymentSuccess: boolean
  amount: number | null
  /** The date on the screen. The year is often left out. */
  paidOn: PaidOn | null
}

const PROMPT = `Look at this image. Reply with JSON only:
{"isPaymentSuccess": true or false, "amount": number or null, "day": number or null, "month": number or null, "year": number or null}
isPaymentSuccess is true only for a UPI, Google Pay, or PhonePe payment success screen.
amount is the paid amount in major units, such as rupees, or null when the amount cannot be read.
day, month and year are the date of the payment shown on the screen. Numeric dates are day first. Use null for any part that is not shown; ignore the clock of the phone.
Do not guess a product, an amount or a date.`

function asAmount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Number(value.replace(/[^\d.]/g, ''))
    if (Number.isFinite(parsed) && value.trim()) return parsed
  }
  return null
}

function asPaidOn(parsed: Record<string, unknown>): PaidOn | null {
  const [day, month, year] = [parsed.day, parsed.month, parsed.year].map((part) => (part == null ? null : Number(part)))
  if (!day || !month || !Number.isInteger(day) || !Number.isInteger(month) || day > 31 || month > 12) return null
  return { day, month, year: year && year > 2000 && year < 2100 ? year : null }
}

export async function readPaymentScreenshot(
  image: Buffer,
  mimeType: string
): Promise<PaymentScreenshotRead | null> {
  try {
    const raw = await completeImageJson({
      systemPrompt: PROMPT,
      userText: 'Read this payment screenshot.',
      image,
      mimeType,
    })
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim()
    const parsed = JSON.parse(cleaned) as Record<string, unknown>
    return {
      isPaymentSuccess: parsed.isPaymentSuccess === true,
      amount: asAmount(parsed.amount),
      paidOn: asPaidOn(parsed),
    }
  } catch (err) {
    const message = err instanceof AppError ? err.message : err instanceof Error ? err.message : err
    console.error('[inbox-ai] payment screenshot read failed', message)
    return null
  }
}
