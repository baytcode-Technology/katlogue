const SECRET_FIELD = /^(wa|ig)_access_token$|_encrypted$/

/**
 * Used for every JSON answer of this server. Store rows hold the keys of the shop's WhatsApp,
 * Instagram and payment accounts; only this server needs them. The field stays, empty,
 * because installed apps expect it.
 */
export function hideSecretFields(key: string, value: unknown): unknown {
  return typeof value === 'string' && SECRET_FIELD.test(key) ? null : value
}
