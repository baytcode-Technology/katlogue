import OpenAI, { toFile } from 'openai'

const DEFAULT_TRANSCRIBE_MODEL = 'gpt-transcribe'
const TIMEOUT_MS = 20_000

/** Speech needs an OpenAI key, also when the chat model is another provider's. */
function openAiKey(): string | null {
  const own = (process.env.LLM_PROVIDER ?? 'openai').toLowerCase() === 'openai' ? process.env.LLM_API_KEY : ''
  const fallback =
    (process.env.LLM_FALLBACK_PROVIDER ?? '').toLowerCase() === 'openai' ? process.env.LLM_FALLBACK_API_KEY : ''
  return own?.trim() || fallback?.trim() || null
}

export function canTranscribe(): boolean {
  return process.env.INBOX_AI_VOICE?.trim() !== '0' && openAiKey() != null
}

/** Speech to text. Empty when nothing was said. */
export async function transcribeAudio(input: {
  audio: Buffer
  mimeType: string
  fileName: string
  /** What the recording is about. */
  hint: string
  /** Languages to expect, as ISO 639-1 codes. */
  languages: string[]
}): Promise<string> {
  const apiKey = openAiKey()
  if (!apiKey) throw new Error('No OpenAI key for speech to text')
  const client = new OpenAI({ apiKey, timeout: TIMEOUT_MS, maxRetries: 1 })
  const request = {
    model: process.env.LLM_TRANSCRIBE_MODEL?.trim() || DEFAULT_TRANSCRIBE_MODEL,
    file: await toFile(input.audio, input.fileName, { type: input.mimeType }),
    prompt: input.hint,
    // Not in the SDK's types yet.
    ...(input.languages.length > 0 ? { languages: input.languages } : {}),
  }
  const result = await client.audio.transcriptions.create(request)
  return result.text.trim()
}
