import { inspect } from 'util'
import axios, { AxiosError } from 'axios'

const HIDDEN = '[hidden]'
const SECRET_PARAM =
  /([?&](?:[\w.-]*(?:token|secret|signature|password)|code|state|key|api_?key)=)[^&#\s"']+/gi
/** Meta and Instagram access tokens, and bearer headers. Meta repeats a bad token in its error message. */
const TOKEN = /\b(?:EAA[A-Za-z0-9]{12,}|IG[A-Za-z0-9_-]{30,})|\bBearer\s+[\w.~+/=-]{8,}/g

export function hideSecrets(text: string): string {
  return text.replace(SECRET_PARAM, `$1${HIDDEN}`).replace(TOKEN, HIDDEN)
}

type ErrorBody = { error?: { message?: unknown; code?: unknown }; error_message?: unknown }

function describe(err: AxiosError): string {
  const { config, response } = err
  const body = response?.data as ErrorBody | undefined
  const reason = body?.error?.message ?? body?.error_message
  const parts = [
    `Request failed: ${(config?.method ?? 'get').toUpperCase()} ${(config?.url ?? '').split('?')[0]}`,
    String(response?.status ?? err.code ?? ''),
    typeof reason === 'string' ? reason : err.message,
    body?.error?.code != null ? `(code ${String(body.error.code)})` : '',
  ]
  const calledFrom = (err.stack ?? '').split('\n').filter((line) => /^\s+at .*(?:src|dist)[\\/]/.test(line)).slice(0, 3)
  return hideSecrets([parts.filter(Boolean).join(' '), ...calledFrom].join('\n'))
}

/**
 * A failed axios request carries the whole request, access token included. This makes every log
 * show a short description instead, whichever code prints the error.
 */
Object.defineProperty(AxiosError.prototype, inspect.custom, {
  configurable: true,
  value(this: AxiosError) {
    return describe(this)
  },
})
Object.defineProperty(AxiosError.prototype, 'toJSON', {
  configurable: true,
  value(this: AxiosError) {
    return { message: describe(this), status: this.response?.status ?? null, code: this.code }
  },
})

axios.interceptors.response.use(undefined, (err: unknown) => {
  const error = axios.isAxiosError(err) ? (err.response?.data as ErrorBody | undefined)?.error : undefined
  if (error && typeof error === 'object' && typeof error.message === 'string') {
    error.message = hideSecrets(error.message)
  }
  return Promise.reject(err)
})
