import { SOCKET_EVENTS, type SocketVoiceTextPayload } from '../../../websocket/events.js'
import { emitToStore } from '../../../websocket/index.js'
import { canTranscribe, transcribeAudio } from '../../../shared/llm/transcribe.js'
import type { Store } from '../../stores/types/store.types.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import { downloadWhatsAppMedia } from '../../whatsapp/services/whatsapp-media.service.js'
import type { ConversationHistoryLine } from './parse-customer-intent.service.js'

/** About six minutes of a WhatsApp voice note. Longer ones go unheard, so one message cannot run up a bill. */
const MAX_BYTES = 1024 * 1024
const MAX_NOTES = 5
/** The customer is waiting. After this the AI asks them to type instead. */
const GIVE_UP_MS = 30_000
const INDIAN_LANGUAGES = ['ml', 'hi', 'ta', 'en']

function speechHint(store: Store, lines: ConversationHistoryLine[]): { hint: string; languages: string[] } {
  const inIndia = /^(?:in|india)$/i.test(store.country?.trim() || 'India')
  const shown = [...new Set(lines.flatMap((line) => (line.shown?.title ? [line.shown.title] : [])))].slice(-4)
  return {
    hint: [
      `A customer sends a WhatsApp voice note to the online shop "${store.name}"`,
      inIndia ? ' in India, in Malayalam, Hindi, Tamil or English, often mixed.' : '.',
      ' They ask about products, options, sizes, prices, quantity, delivery, payment or screenshots, or give an address.',
      shown.length > 0 ? ` Recently shown: ${shown.join(', ')}.` : '',
    ].join(''),
    languages: inIndia ? INDIAN_LANGUAGES : [],
  }
}

/** With nothing to hear, a speech model may repeat its hint. */
function isUsable(text: string, hint: string): boolean {
  if (!/[\p{L}\p{N}]/u.test(text)) return false
  const plain = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim()
  return plain(text).length < 25 || !plain(hint).includes(plain(text))
}

function withTimeLimit<T>(work: Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Took too long')), GIVE_UP_MS)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}

async function hear(
  store: Store,
  line: ConversationHistoryLine,
  hint: ReturnType<typeof speechHint>
): Promise<string | null> {
  const { buffer, mimeType } = await downloadWhatsAppMedia({ storeId: store.id, mediaId: line.mediaId as string })
  if (buffer.length > MAX_BYTES) return null
  const text = await transcribeAudio({
    audio: buffer,
    mimeType: mimeType.split(';')[0],
    fileName: /mp4|m4a|aac/i.test(mimeType) ? 'voice.m4a' : /mpeg|mp3/i.test(mimeType) ? 'voice.mp3' : 'voice.ogg',
    ...hint,
  })
  return isUsable(text, hint.hint) ? text : null
}

/** Keeps the text with the message and shows it to staff who have the chat open. */
async function keepText(storeId: number, messageId: number, text: string): Promise<void> {
  const message = await whatsappChatRepository.saveVoiceText({ storeId, messageId, text })
  if (!message) return
  const payload: SocketVoiceTextPayload = {
    storeId: Number(storeId),
    conversationId: Number(message.conversation_id),
    metaMessageId: message.meta_message_id,
    text,
  }
  emitToStore(storeId, SOCKET_EVENTS.VOICE_TEXT, payload)
}

/**
 * Turns the customer's new WhatsApp voice notes into text. The text is kept with the message, so it
 * is paid for once. A note that cannot be heard stays as it is, and the AI asks the customer to type.
 */
export async function hearVoiceNotes(input: {
  store: Store
  fresh: ConversationHistoryLine[]
  history: ConversationHistoryLine[]
}): Promise<ConversationHistoryLine[]> {
  const unheard = input.fresh.filter((line) => line.media === 'audio' && !line.voice && line.mediaId && line.id != null)
  if (unheard.length === 0 || !canTranscribe()) return input.fresh
  const wanted = new Set(unheard.slice(-MAX_NOTES))
  const hint = speechHint(input.store, input.history)
  return Promise.all(
    input.fresh.map(async (line) => {
      if (!wanted.has(line)) return line
      try {
        const text = await withTimeLimit(hear(input.store, line, hint))
        if (!text) return line
        await keepText(input.store.id, line.id as number, text).catch((err) =>
          console.error('[voice-notes] text not saved', err)
        )
        return { ...line, text, voice: true }
      } catch (err) {
        console.error('[voice-notes] could not hear message=%d', line.id, err)
        return line
      }
    })
  )
}
