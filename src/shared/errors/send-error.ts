import axios from 'axios'
import { AppError } from './app.error.js'

const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'])

/** Not one message of a reply reached the customer, so the whole reply can safely be tried again. */
export class ReplyNotSentError extends Error {}

/** An error while sending to a customer. `notSent` is true only when it certainly did not arrive. */
export class SendError extends AppError {
  readonly notSent: boolean

  constructor(message: string, code: string, cause: unknown) {
    super(400, message, code)
    const failure = axios.isAxiosError(cause) ? cause : null
    // A timeout proves nothing: the message may have arrived. Meta's own error answer does.
    this.notSent =
      Boolean((failure?.response?.data as { error?: unknown } | undefined)?.error) ||
      NEVER_CONNECTED.has(failure?.code ?? '')
  }
}
