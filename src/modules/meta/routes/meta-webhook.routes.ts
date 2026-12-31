import express, { Router } from 'express'
import { env } from '../../../config/env.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import {
  verifyMetaWebhookSignatureAny,
  verifyMetaWebhookSubscribe,
} from '../../../shared/utils/meta-webhook.js'
import { processInstagramWebhook } from '../../instagram/services/process-instagram-webhook.service.js'
import { processWhatsAppWebhook } from '../../whatsapp/services/process-webhook.service.js'

const router = Router()

/** Large history syncs take longer. Meta would send them again if we made it wait. */
const CONFIRM_WITHIN_MS = 8_000

/** History sync webhooks can exceed 100 KB; Meta retries on 5xx until accepted. */
router.use(express.raw({ type: 'application/json', limit: '5mb' }))

function resolveWebhookVerifyToken(): string | undefined {
  return (
    env.INSTAGRAM.WEBHOOK_VERIFY_TOKEN ??
    env.WHATSAPP.WEBHOOK_VERIFY_TOKEN
  )
}

router.get(
  '/',
  asyncHandler(async (req, res) => {
    const challenge = verifyMetaWebhookSubscribe({
      mode: String(req.query['hub.mode'] ?? ''),
      token: String(req.query['hub.verify_token'] ?? ''),
      challenge: String(req.query['hub.challenge'] ?? ''),
      verifyToken: resolveWebhookVerifyToken(),
      notConfiguredMessage: 'Meta webhook verify token is not configured on this server',
    })

    res.status(200).send(challenge)
  })
)

router.post(
  '/',
  asyncHandler(async (req, res) => {
    const raw = req.body as Buffer

    verifyMetaWebhookSignatureAny(raw, req.header('x-hub-signature-256') ?? undefined, [
      env.META.APP_SECRET,
      env.INSTAGRAM.APP_SECRET,
      env.WHATSAPP.APP_SECRET,
    ])

    let body: unknown = null
    try {
      body = JSON.parse(raw.toString('utf8'))
    } catch {
      throw new AppError(400, 'Invalid JSON payload', 'WEBHOOK_BAD_JSON')
    }

    const objectType =
      body && typeof body === 'object' && 'object' in body
        ? String((body as { object?: string }).object ?? '')
        : ''

    console.info('[meta webhook] POST object=%s bytes=%d fields=%s', objectType || 'unknown', raw.length, (() => {
      try {
        const payload = body as {
          entry?: Array<{ changes?: Array<{ field?: string }> }>
        }
        return (payload.entry ?? [])
          .flatMap((e) => (e.changes ?? []).map((c) => c.field))
          .filter(Boolean)
          .join(',') || 'none'
      } catch {
        return 'parse-failed'
      }
    })())

    const work =
      objectType === 'instagram' || objectType === 'page'
        ? processInstagramWebhook(body)
        : objectType === 'whatsapp_business_account'
          ? processWhatsAppWebhook(body)
          : null
    if (!work) {
      console.info('[meta webhook] unhandled object type=%s', objectType || 'missing')
      res.status(200).json({ success: true })
      return
    }

    // Confirm only once the messages are saved. On an error Meta sends them again.
    const outcome = await Promise.race([
      work.then(
        () => 'saved' as const,
        (err) => {
          console.error('[meta webhook] processing failed object=%s', objectType, err)
          return 'failed' as const
        }
      ),
      new Promise<'slow'>((resolve) => setTimeout(() => resolve('slow'), CONFIRM_WITHIN_MS)),
    ])
    if (outcome === 'failed') {
      res.status(500).json({ success: false })
      return
    }
    res.status(200).json({ success: true })
  })
)

export default router
