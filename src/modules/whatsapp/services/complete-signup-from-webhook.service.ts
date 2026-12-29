import crypto from 'crypto'
import axios from 'axios'
import { env } from '../../../config/env.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { phoneDigits } from '../../../shared/utils/phone.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import {
  beginSignupCompletion,
  endSignupCompletion,
  hasPendingSignupClaims,
  matchSignupClaim,
  waitForSignupCompletion,
} from './embedded-signup-session.service.js'
import { onboardCoexistenceStore } from './onboard-coexistence.service.js'

/**
 * Finishes WhatsApp signup from Meta's account_update webhook. Phone browsers often lose the
 * link between Meta's tab and our page, so the code never comes back. This path needs no browser.
 */

const LOG = '[whatsapp][webhook-signup]'

/** Give the normal browser return a chance to finish first. */
const BROWSER_GRACE_MS = 8_000
/** Meta may need a moment before the new account is readable. */
const RETRY_DELAYS_MS = [0, 10_000, 30_000]

type AccountUpdate = {
  event: string
  wabaId: string | null
  ownerBusinessId: string | null
  partnerAppId: string | null
}

type WabaPhone = { id: string; digits: string }

const inFlight = new Set<string>()

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

/** IDs go into Graph URLs, so accept digits only. */
function readId(value: unknown): string | null {
  const id = typeof value === 'number' || typeof value === 'string' ? String(value).trim() : ''
  return /^\d+$/.test(id) ? id : null
}

export function parseAccountUpdate(raw: unknown): AccountUpdate {
  const value = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  const info = (
    value.waba_info && typeof value.waba_info === 'object' ? value.waba_info : {}
  ) as Record<string, unknown>
  return {
    event: typeof value.event === 'string' ? value.event : 'unknown',
    wabaId: readId(info.waba_id),
    ownerBusinessId: readId(info.owner_business_id),
    partnerAppId: readId(info.partner_app_id),
  }
}

/** Meta's own error text, without request details that would include tokens. */
function describeError(err: unknown): string {
  if (axios.isAxiosError(err)) {
    const meta = (err.response?.data as { error?: { code?: number; message?: string } } | undefined)
      ?.error
    return meta?.message
      ? `Meta error ${meta.code ?? err.response?.status}: ${meta.message}`
      : `Meta request failed (${err.response?.status ?? err.code ?? 'network'})`
  }
  return err instanceof Error ? err.message : 'unknown error'
}

async function fetchBusinessToken(ownerBusinessId: string, systemToken: string): Promise<string> {
  const proof = crypto
    .createHmac('sha256', env.META.APP_SECRET!)
    .update(systemToken)
    .digest('hex')

  const { data } = await axios.post<{ access_token?: string }>(
    `https://graph.facebook.com/${env.WHATSAPP.API_VERSION}/${ownerBusinessId}/system_user_access_tokens`,
    new URLSearchParams({ appsecret_proof: proof, fetch_only: 'true' }),
    { headers: { Authorization: `Bearer ${systemToken}` }, timeout: 15_000 }
  )

  const token = data.access_token?.trim()
  if (!token) throw new Error('Meta returned no business token')
  return token
}

async function fetchWabaPhones(wabaId: string, accessToken: string): Promise<WabaPhone[]> {
  const { data } = await axios.get<{
    data?: Array<{ id?: string; display_phone_number?: string }>
  }>(`https://graph.facebook.com/${env.WHATSAPP.API_VERSION}/${wabaId}/phone_numbers`, {
    headers: { Authorization: `Bearer ${accessToken}` },
    timeout: 15_000,
  })

  const phones = (data.data ?? []).flatMap((p) =>
    p.id && p.display_phone_number
      ? [{ id: p.id, digits: phoneDigits(p.display_phone_number) }]
      : []
  )
  if (phones.length === 0) throw new Error('Meta returned no phone numbers for this account')
  return phones
}

async function loadSignupAssets(input: {
  wabaId: string
  ownerBusinessId: string
  systemToken: string
}): Promise<{ accessToken: string; phones: WabaPhone[] } | null> {
  for (const [attempt, delay] of RETRY_DELAYS_MS.entries()) {
    if (delay) await sleep(delay)
    let step = 'business token'
    try {
      const accessToken = await fetchBusinessToken(input.ownerBusinessId, input.systemToken)
      step = 'phone numbers'
      const phones = await fetchWabaPhones(input.wabaId, accessToken)
      return { accessToken, phones }
    } catch (err) {
      console.error(`${LOG} could not read ${step}`, {
        wabaId: input.wabaId,
        attempt: attempt + 1,
        error: describeError(err),
      })
    }
  }
  return null
}

async function completeSignup(wabaId: string, ownerBusinessId: string, systemToken: string) {
  await sleep(BROWSER_GRACE_MS)

  const assets = await loadSignupAssets({ wabaId, ownerBusinessId, systemToken })
  if (!assets) return

  const match = matchSignupClaim(assets.phones.map((p) => p.digits))
  if (match.kind === 'none') {
    console.warn(`${LOG} no store is connecting this number`, {
      wabaId,
      numbersEndingIn: assets.phones.map((p) => p.digits.slice(-4)),
    })
    return
  }
  if (match.kind === 'ambiguous') {
    console.warn(`${LOG} more than one store claims this number, not linking`, {
      wabaId,
      storeIds: [...new Set(match.sessions.map((s) => s.storeId))],
    })
    for (const session of match.sessions) {
      if (!session.completed && !session.completing) {
        session.completionError =
          'Two AiShopy stores are connecting this number. Connect it from one store only, then try again.'
      }
    }
    return
  }

  const { session } = match
  await waitForSignupCompletion(session, 45_000)
  if (!beginSignupCompletion(session, 'webhook')) {
    console.info(`${LOG} already handled by the browser return`, { storeId: session.storeId })
    return
  }

  try {
    const phone = assets.phones.find((p) => p.digits === match.number)!
    const linked = await storeRepository.findStoreByWhatsAppWebhookTarget({
      waPhoneNumberId: phone.id,
    })
    if (linked && Number(linked.id) !== Number(session.storeId)) {
      throw new AppError(
        409,
        'This number is already linked to another AiShopy store. Disconnect it there first.',
        'WHATSAPP_NUMBER_IN_USE'
      )
    }

    const result = await onboardCoexistenceStore({
      storeId: session.storeId,
      token: { accessToken: assets.accessToken, tokenType: null, expiresIn: null },
      wabaId,
      phoneNumberId: phone.id,
    })
    endSignupCompletion(session, { result })
    console.info(`${LOG} SUCCESS`, {
      storeId: result.storeId,
      wabaId: result.wabaId,
      phoneNumberId: result.phoneNumberId,
      syncTriggered: result.syncTriggered,
    })
  } catch (err) {
    endSignupCompletion(session, {
      error:
        err instanceof AppError
          ? err.message
          : 'AiShopy could not finish the connection. Please try again.',
    })
    console.error(`${LOG} onboarding failed`, {
      storeId: session.storeId,
      wabaId,
      error: describeError(err),
    })
  }
}

export async function handleAccountUpdate(raw: unknown): Promise<void> {
  const update = parseAccountUpdate(raw)
  console.info(`${LOG} account_update`, update)

  const isOurs =
    update.event === 'PARTNER_ADDED' ||
    (update.event === 'PARTNER_APP_INSTALLED' && update.partnerAppId === env.META.APP_ID)
  if (!isOurs || !update.wabaId || !update.ownerBusinessId) return

  const systemToken = env.META.SYSTEM_USER_TOKEN
  if (!systemToken || !env.META.APP_SECRET) {
    console.warn(`${LOG} skipped: META_SYSTEM_USER_TOKEN or META_APP_SECRET is not set`)
    return
  }
  if (!hasPendingSignupClaims()) {
    console.warn(`${LOG} skipped: no store is waiting to connect`, { wabaId: update.wabaId })
    return
  }
  if (inFlight.has(update.wabaId)) return

  inFlight.add(update.wabaId)
  try {
    await completeSignup(update.wabaId, update.ownerBusinessId, systemToken)
  } finally {
    inFlight.delete(update.wabaId)
  }
}
