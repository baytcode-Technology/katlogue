import { AppError } from '../../../shared/errors/app.error.js'

export type EmbeddedSignupSessionEvent = {
  type: string
  event: string | null
  data: unknown
  at: number
}

/** What complete-onboarding returns, kept so a late browser return gets the same answer. */
export type SignupCompletionResult = {
  storeId: number
  phoneNumberId: string | null
  wabaId: string | null
  whatsappNumber: string | null
  syncTriggered: boolean
}

export type EmbeddedSignupSession = {
  storeId: number
  nonce: string
  createdAt: number
  events: EmbeddedSignupSessionEvent[]
  wabaId: string | null
  phoneNumberId: string | null
  onboardingComplete: boolean
  verifyOtpSeen: boolean
  cancelled: boolean
  errored: boolean
  /** True only when the signed-in store owner started this session via /connect. */
  trusted: boolean
  /** Digits of the number the owner said they are connecting. */
  claimedNumber: string | null
  claimedAt: number | null
  completing: 'browser' | 'webhook' | null
  completed: SignupCompletionResult | null
  completionError: string | null
}

const sessions = new Map<string, EmbeddedSignupSession>()
const SESSION_TTL_MS = 60 * 60 * 1000

function createSession(storeId: number, nonce: string, trusted: boolean): EmbeddedSignupSession {
  return {
    storeId,
    nonce,
    createdAt: Date.now(),
    events: [],
    wabaId: null,
    phoneNumberId: null,
    onboardingComplete: false,
    verifyOtpSeen: false,
    cancelled: false,
    errored: false,
    trusted,
    claimedNumber: null,
    claimedAt: null,
    completing: null,
    completed: null,
    completionError: null,
  }
}

export function parseEmbeddedSignupState(state: string): { storeId: number; nonce: string } | null {
  try {
    const json = Buffer.from(state, 'base64url').toString('utf8')
    const parsed = JSON.parse(json) as { storeId?: number; nonce?: string }
    if (typeof parsed.storeId !== 'number' || typeof parsed.nonce !== 'string' || !parsed.nonce) {
      return null
    }
    return { storeId: parsed.storeId, nonce: parsed.nonce }
  } catch {
    return null
  }
}

function readAssetId(value: unknown): string | null {
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  if (typeof value === 'string' && value.trim()) return value.trim()
  return null
}

function pruneExpiredSessions(): void {
  const cutoff = Date.now() - SESSION_TTL_MS
  for (const [key, session] of sessions) {
    if (session.createdAt < cutoff) sessions.delete(key)
  }
}

/**
 * `trusted` must only be passed by the authenticated /connect handler. The state value is
 * plain base64, so sessions created from a public URL can never claim a WhatsApp number.
 */
export function ensureEmbeddedSignupSession(
  state: string,
  storeId: number,
  nonce: string,
  options: { trusted?: boolean } = {}
): void {
  pruneExpiredSessions()
  if (!sessions.has(state)) {
    sessions.set(state, createSession(storeId, nonce, options.trusted === true))
  }
}

export function recordEmbeddedSignupEvent(input: {
  state: string
  payload: unknown
}): EmbeddedSignupSession {
  const parsed = parseEmbeddedSignupState(input.state)
  if (!parsed) {
    throw new AppError(400, 'Invalid embedded signup state', 'ES_INVALID_STATE')
  }

  pruneExpiredSessions()

  let session = sessions.get(input.state)
  if (!session) {
    session = createSession(parsed.storeId, parsed.nonce, false)
    sessions.set(input.state, session)
  }

  const raw = input.payload as Record<string, unknown>
  const type = typeof raw.type === 'string' ? raw.type : 'unknown'
  const event = typeof raw.event === 'string' ? raw.event : null
  const data = raw.data ?? raw

  session.events.push({
    type,
    event,
    data,
    at: Date.now(),
  })

  if (type === 'WA_EMBEDDED_SIGNUP') {
    const dataObj = (data && typeof data === 'object' ? data : {}) as Record<string, unknown>
    const wabaIds = Array.isArray(dataObj.waba_ids) ? dataObj.waba_ids : []
    const wabaFromData =
      readAssetId(dataObj.waba_id) ??
      readAssetId(dataObj.wabaId) ??
      readAssetId(wabaIds[0])
    const phoneFromData =
      readAssetId(dataObj.phone_number_id) ?? readAssetId(dataObj.phoneNumberId)

    if (wabaFromData) session.wabaId = wabaFromData
    if (phoneFromData) session.phoneNumberId = phoneFromData

    if (event === 'VERIFY_OTP') session.verifyOtpSeen = true
    if (event === 'CANCEL') session.cancelled = true
    if (event === 'ERROR') session.errored = true

    if (
      event === 'FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING' ||
      event === 'FINISH_ONLY_WABA' ||
      event === 'ONBOARDING_COMPLETE' ||
      event === 'FINISH'
    ) {
      session.onboardingComplete = true
    }
  }

  console.info('[whatsapp][embedded-signup] session event', {
    storeId: session.storeId,
    event,
    type,
    verifyOtpSeen: session.verifyOtpSeen,
    onboardingComplete: session.onboardingComplete,
    wabaId: session.wabaId,
    phoneNumberId: session.phoneNumberId,
  })

  return session
}

export function getEmbeddedSignupSession(state: string | null | undefined): EmbeddedSignupSession | null {
  if (!state) return null
  pruneExpiredSessions()
  return sessions.get(state) ?? null
}

export function claimSignupNumber(state: string, digits: string): EmbeddedSignupSession {
  const session = getEmbeddedSignupSession(state)
  if (!session?.trusted) {
    throw new AppError(
      410,
      'This connect page has expired. Go back to AiShopy and tap Connect WhatsApp again.',
      'ES_SESSION_EXPIRED'
    )
  }
  session.claimedNumber = digits
  session.claimedAt = Date.now()
  session.completionError = null
  return session
}

export function hasPendingSignupClaims(): boolean {
  pruneExpiredSessions()
  return [...sessions.values()].some((s) => s.trusted && s.claimedNumber && !s.completed)
}

export type SignupClaimMatch =
  | { kind: 'none' }
  | { kind: 'ambiguous'; sessions: EmbeddedSignupSession[] }
  | { kind: 'match'; session: EmbeddedSignupSession; number: string }

/**
 * Find the one store that is connecting one of these numbers. Two stores claiming the same
 * account is never resolved by guessing: it would show one merchant another's chats.
 */
export function matchSignupClaim(numbers: string[]): SignupClaimMatch {
  pruneExpiredSessions()
  const wanted = new Set(numbers.filter(Boolean))
  const claims = [...sessions.values()]
    .filter((s) => s.trusted && s.claimedNumber && wanted.has(s.claimedNumber))
    .sort((a, b) => (b.claimedAt ?? 0) - (a.claimedAt ?? 0))

  const latest = claims[0]
  if (!latest) return { kind: 'none' }
  if (new Set(claims.map((s) => s.storeId)).size > 1) {
    return { kind: 'ambiguous', sessions: claims }
  }
  return { kind: 'match', session: latest, number: latest.claimedNumber! }
}

/** Only one of browser return and webhook may onboard a session at a time. */
export function beginSignupCompletion(
  session: EmbeddedSignupSession,
  by: 'browser' | 'webhook'
): boolean {
  if (session.completing || session.completed) return false
  session.completing = by
  session.completionError = null
  return true
}

export function endSignupCompletion(
  session: EmbeddedSignupSession,
  outcome: { result: SignupCompletionResult } | { error: string }
): void {
  session.completing = null
  if ('result' in outcome) {
    session.completed = outcome.result
    session.completionError = null
  } else {
    session.completionError = outcome.error
  }
}

/** Wait while the other path is onboarding. Resolves as soon as it finishes or on timeout. */
export async function waitForSignupCompletion(
  session: EmbeddedSignupSession,
  timeoutMs: number
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (session.completing && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 300))
  }
}
