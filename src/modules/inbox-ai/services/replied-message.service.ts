import * as instagramChatRepository from '../../instagram/repositories/instagram-chat.repository.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import { checkoutProductFromUrl } from '../pending-checkout.js'
import { toHistoryLine, type InboxAiChannel } from './conversation-history.service.js'
import type { ConversationHistoryLine } from './parse-customer-intent.service.js'

const MAX_LOOKUPS = 5
const PRODUCT_LINK = /https?:\/\/\S+\/product\/[a-z0-9-]+\S*/gi

/** The product a shop message showed. Cards sent by staff only carry the link. */
function cardOf(line: ConversationHistoryLine): ConversationHistoryLine['shown'] {
  if (line.role !== 'store') return null
  if (line.shown) return line.shown
  const links = [...new Set(line.text.match(PRODUCT_LINK) ?? [])]
  const product = links.length === 1 ? checkoutProductFromUrl(links[0]) : null
  return product ? { ...product, title: line.text.split('\n')[0].trim() } : null
}

/**
 * Adds the message a customer selected before replying ("this one").
 * It is taken from the loaded chat, or looked up when it is older than that.
 */
export async function attachRepliedMessages(
  lines: ConversationHistoryLine[],
  loaded: ConversationHistoryLine[],
  lookup: (metaId: string) => Promise<ConversationHistoryLine | null>
): Promise<ConversationHistoryLine[]> {
  const byMetaId = new Map(loaded.filter((line) => line.metaId).map((line) => [line.metaId, line]))
  const missing = lines
    .map((line) => line.replyToId)
    .filter((id): id is string => Boolean(id) && !byMetaId.has(id as string))
  for (const id of [...new Set(missing)].slice(-MAX_LOOKUPS)) {
    const found = await lookup(id).catch((err) => {
      console.error('[inbox-ai] selected message lookup failed', err instanceof Error ? err.message : err)
      return null
    })
    if (found) byMetaId.set(id, found)
  }
  return lines.map((line) => {
    const target = line.replyToId ? byMetaId.get(line.replyToId) : undefined
    if (!target) return line
    return { ...line, repliedTo: { role: target.role, text: target.text, shown: cardOf(target) } }
  })
}

/** Reads one message of this chat. Ids come from outside, so another chat's message is never returned. */
export async function findChatLine(
  scope: { channel: InboxAiChannel; storeId: number; conversationId: number },
  metaId: string
): Promise<ConversationHistoryLine | null> {
  const repository = scope.channel === 'whatsapp' ? whatsappChatRepository : instagramChatRepository
  const message = await repository.findMessageByMetaMessageId(metaId)
  if (!message) return null
  if (Number(message.store_id) !== Number(scope.storeId)) return null
  if (Number(message.conversation_id) !== Number(scope.conversationId)) return null
  return toHistoryLine(message)
}
