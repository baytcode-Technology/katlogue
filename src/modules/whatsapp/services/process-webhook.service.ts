import type { Customer } from '../../customers/types/customer.types.js'
import * as customerRepository from '../../customers/repositories/customer.repository.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import { notifyWhatsAppChat } from '../../notifications/services/send-store-notification.service.js'
import { handleInboundInboxAi, handleInboundWhatsAppMedia, handleOrderButton } from '../../inbox-ai/index.js'
import { tappedOrderButton } from '../../inbox-ai/services/conversation-history.service.js'
import { salesAgentEnabled } from '../../inbox-ai/agent/sales-agent.js'
import { hasAiAccess, hasPremiumAccess } from '../../../shared/lib/subscription.js'
import { formatWhatsAppDisplayNumber } from '../../../shared/utils/phone.js'
import { emitToStore } from '../../../websocket/index.js'
import { SOCKET_EVENTS } from '../../../websocket/events.js'
import * as chatRepository from '../repositories/whatsapp-chat.repository.js'
import * as syncRepository from '../repositories/whatsapp-sync.repository.js'
import {
  buildFieldEventKey,
  parseWebhookFieldEvents,
  type WebhookFieldEvent,
} from './coexistence-webhook.service.js'
import { handleAccountUpdate } from './complete-signup-from-webhook.service.js'
import { markHistorySyncDeclined } from './coexistence-sync.service.js'
import { markAsRead, resolveBusinessFromNumber, resolveStoreWhatsAppCredentials, type ParsedWebhookMessage } from './whatsapp.service.js'
import { formatWhatsAppMessagePreview } from './whatsapp-message-content.service.js'

function whatsAppSenderLabel(customer: Customer, phone: string): string {
  const name = customer.name?.trim()
  if (name) return name
  return formatWhatsAppDisplayNumber(phone)
}

async function persistMessage(input: {
  storeId: number
  store: Awaited<ReturnType<typeof storeRepository.findStoreByWhatsAppWebhookTarget>>
  event: WebhookFieldEvent
  msg: ParsedWebhookMessage
  direction: 'inbound' | 'outbound'
  incrementUnread?: boolean
}): Promise<{
  saved: NonNullable<Awaited<ReturnType<typeof chatRepository.insertMessage>>>
  customer: Customer
} | null> {
  const store = input.store
  if (!store) return null

  const businessNumber = resolveBusinessFromNumber(store, input.event.displayPhoneNumber)
  const customerPhone =
    input.direction === 'inbound' ? input.msg.from : input.msg.to ?? input.msg.from

  if (!customerPhone) return null

  const customer = await customerRepository.findOrCreateByWhatsApp(store.id, customerPhone)

  // Upsert conversation *without* incrementing unread yet.
  // If the message insert is a duplicate (insertMessage returns null),
  // we must NOT increment unread again.
  const conversation = await chatRepository.upsertConversation({
    storeId: store.id,
    waPhoneNumberId: input.event.waPhoneNumberId ?? store.wa_phone_number_id ?? 'unknown',
    customerWaNumber: customerPhone,
    customerId: customer.id,
    lastMessageAt: input.msg.timestamp,
    lastMessagePreview: formatWhatsAppMessagePreview({
      type: input.msg.type,
      textBody: input.msg.textBody,
    }),
    incrementUnread: undefined,
  })

  const saved = await chatRepository.insertMessage({
    storeId: store.id,
    conversationId: conversation.id,
    metaMessageId: input.msg.metaMessageId,
    direction: input.direction,
    fromNumber: input.direction === 'inbound' ? input.msg.from : businessNumber,
    toNumber: input.direction === 'inbound' ? businessNumber : customerPhone,
    type: input.msg.type,
    textBody: input.msg.textBody,
    mediaId: input.msg.mediaId,
    mimeType: input.msg.mimeType,
    caption: input.msg.caption,
    status: input.direction === 'inbound' ? 'received' : 'sent',
    rawPayload: input.msg.raw,
    timestamp: input.msg.timestamp,
  })

  if (!saved) {
    // Duplicate message (or already persisted): still emit MESSAGE_NEW
    // so the realtime UI (chat details) updates immediately.
    const existing = await chatRepository.findMessageByMetaMessageId(input.msg.metaMessageId)
    if (!existing) return null
    return { saved: existing, customer }
  }

  if (input.incrementUnread) {
    await chatRepository.upsertConversation({
      storeId: store.id,
      waPhoneNumberId: input.event.waPhoneNumberId ?? store.wa_phone_number_id ?? 'unknown',
      customerWaNumber: customerPhone,
      customerId: customer.id,
      lastMessageAt: input.msg.timestamp,
      lastMessagePreview: formatWhatsAppMessagePreview({
        type: input.msg.type,
        textBody: input.msg.textBody,
      }),
      incrementUnread: true,
    })
  }

  return { saved, customer }
}

function emitNewMessage(
  storeId: number,
  conversationId: number,
  message: NonNullable<Awaited<ReturnType<typeof chatRepository.insertMessage>>>
) {
  emitToStore(storeId, SOCKET_EVENTS.MESSAGE_NEW, {
    storeId: Number(storeId),
    conversationId: Number(conversationId),
    message: {
      id: Number(message.id),
      meta_message_id: message.meta_message_id,
      direction: message.direction,
      type: message.type,
      text_body: message.text_body,
      media_id: message.media_id,
      mime_type: message.mime_type,
      caption: message.caption,
      raw_payload: message.raw_payload,
      status: message.status,
      timestamp: message.timestamp,
      from_number: message.from_number,
      to_number: message.to_number,
    },
  })
}

export async function processWhatsAppWebhook(body: unknown): Promise<void> {
  let failure: unknown = null
  for (const event of parseWebhookFieldEvents(body)) {
    try {
      await processFieldEvent(event)
    } catch (err) {
      // The other events of this delivery still count. Meta sends the failed one again.
      console.error('[whatsapp webhook] event failed field=%s', event.field, err)
      failure ??= err
    }
  }
  if (failure) throw failure
}

/** Starts the reply for one saved customer message. */
async function answerInbound(
  storeId: number,
  msg: ParsedWebhookMessage,
  saved: { id: number; conversation_id: number },
  redelivered: boolean
): Promise<void> {
  const base = {
    channel: 'whatsapp' as const,
    storeId,
    conversationId: saved.conversation_id,
    messageId: saved.id,
    customerKey: msg.from,
    metaMessageId: msg.metaMessageId,
    receivedAt: msg.timestamp,
    redelivered,
  }
  const button = tappedOrderButton(msg.raw)
  if (button) {
    await handleOrderButton({ ...base, textBody: msg.textBody?.trim() || 'Change', button })
  } else if (msg.type !== 'text') {
    await handleInboundWhatsAppMedia({
      ...base,
      textBody: '',
      media: { type: msg.type, mediaId: msg.mediaId },
    })
  } else if (msg.textBody?.trim()) {
    await handleInboundInboxAi({ ...base, textBody: msg.textBody })
  }
}

async function processFieldEvent(event: WebhookFieldEvent): Promise<void> {
  // Arrives before the store has a number, so it cannot go through the store lookup below.
  if (event.field === 'account_update') {
    void handleAccountUpdate(event.raw).catch((err) => {
      console.error('[whatsapp][webhook-signup] failed', err instanceof Error ? err.message : err)
    })
    return
  }

  const eventKey = buildFieldEventKey(event)
  // Meta sends an event again when we did not confirm it. Its customer messages may never have been saved.
  const redelivered = eventKey ? !(await chatRepository.claimWebhookEvent(eventKey)) : false
  if (redelivered && event.messages.length === 0) return

  const store = await storeRepository.findStoreByWhatsAppWebhookTarget({
    waPhoneNumberId: event.waPhoneNumberId,
    displayPhoneNumber: event.displayPhoneNumber,
  })

  if (!store) return

  const credentials = resolveStoreWhatsAppCredentials(store)
  const businessNumber = resolveBusinessFromNumber(store, event.displayPhoneNumber)

  // Contact sync
  for (const contact of event.contacts) {
    await customerRepository.findOrCreateByWhatsApp(store.id, contact.phone, {
      name: contact.name ?? undefined,
    })
  }

  if (event.contacts.length > 0) {
    const activeJob = await syncRepository.findActiveSyncJob(store.id, 'smb_app_state_sync')
    if (activeJob) {
      await syncRepository.updateSyncJob({ id: activeJob.id, status: 'completed' })
    }
  }

  // History sync
  if (event.historyDeclined) {
    await markHistorySyncDeclined(store.id)
  }

  for (const msg of event.historyMessages) {
    const result = await persistMessage({
      storeId: store.id,
      store,
      event,
      msg,
      direction: 'inbound',
    })
    if (result) emitNewMessage(store.id, result.saved.conversation_id, result.saved)
  }

  if (event.historyMessages.length > 0 || event.historyDeclined) {
    const activeJob = await syncRepository.findActiveSyncJob(store.id, 'history')
    if (activeJob) {
      await syncRepository.updateSyncJob({
        id: activeJob.id,
        status: event.historyDeclined ? 'declined' : 'completed',
      })
    }
  }

  // Inbound messages
  for (const msg of event.messages) {
    if (redelivered) {
      const known = await chatRepository.findMessageByMetaMessageId(msg.metaMessageId)
      if (known) {
        await answerInbound(store.id, msg, known, true)
        continue
      }
    }

    const result = await persistMessage({
      storeId: store.id,
      store,
      event,
      msg,
      direction: 'inbound',
      incrementUnread: true,
    })

    let conversation: Awaited<ReturnType<typeof chatRepository.findConversationById>> = null

    if (result) {
      const { saved, customer } = result
      emitNewMessage(store.id, saved.conversation_id, saved)

      conversation = await chatRepository.findConversationById({
        storeId: store.id,
        conversationId: saved.conversation_id,
      })

      if (conversation) {
        emitToStore(store.id, SOCKET_EVENTS.CONVERSATION_UPDATED, {
          storeId: Number(store.id),
          conversation: {
            id: Number(conversation.id),
            customer_wa_number: conversation.customer_wa_number,
            last_message_at: conversation.last_message_at,
            last_message_preview: conversation.last_message_preview,
            unread_count: Number(conversation.unread_count ?? 0),
            reply_mode: conversation.reply_mode,
            ai_paused_until: conversation.ai_paused_until,
            staff_waiting_at: conversation.staff_waiting_at,
            staff_warned_at: conversation.staff_warned_at,
          },
        })
      }

      void notifyWhatsAppChat({
        storeId: store.id,
        storeSlug: store.slug,
        conversationId: saved.conversation_id,
        preview: formatWhatsAppMessagePreview({
          type: saved.type,
          textBody: saved.text_body,
        }),
        senderLabel: whatsAppSenderLabel(customer, msg.from),
        customerPhone: conversation?.customer_wa_number ?? msg.from,
      }).catch((err) => {
        console.error('[notifications] WhatsApp push failed', err)
      })

      await answerInbound(store.id, msg, saved, redelivered)
    }

    const answersThisChat =
      Boolean(result?.saved.id) && hasPremiumAccess(store) && conversation?.reply_mode !== 'manual'
    // Blue ticks on a voice note say it was heard, so only when the AI is going to listen to it.
    const aiListens =
      msg.type === 'audio' &&
      answersThisChat &&
      salesAgentEnabled() &&
      hasAiAccess(store) &&
      store.ai_auto_reply_enabled === true

    const tapped = tappedOrderButton(msg.raw) !== null
    if (credentials && (msg.type === 'text' || aiListens || tapped)) {
      const aiWillReply =
        aiListens ||
        (Boolean(msg.textBody?.trim()) &&
          answersThisChat &&
          (store.ai_auto_reply_enabled === true || store.preset_replies_enabled === true))
      void markAsRead({
        metaMessageId: msg.metaMessageId,
        credentials,
        typing: aiWillReply,
      }).catch((err) => {
        console.error('[whatsapp] markAsRead failed', err)
      })
    }
  }

  // Phone app echoes (outbound from Business app)
  for (const msg of event.messageEchoes) {
    const customerPhone = msg.to ?? msg.from
    if (!customerPhone) continue

    const result = await persistMessage({
      storeId: store.id,
      store,
      event,
      msg: { ...msg, from: businessNumber, to: customerPhone },
      direction: 'outbound',
    })

    if (result) emitNewMessage(store.id, result.saved.conversation_id, result.saved)
  }

  // Delivery statuses
  for (const status of event.statuses) {
    if (status.status === 'failed') {
      console.error('[whatsapp] message delivery failed', {
        metaMessageId: status.metaMessageId,
        recipientId: status.recipientId,
        error: status.error,
        raw: status.raw,
      })
    }

    const applied = await applyMessageStatus(store.id, status)
    if (!applied) scheduleStatusRetry(store.id, status)
  }
}

type StatusEvent = {
  metaMessageId: string
  status: 'sent' | 'delivered' | 'read' | 'failed'
  error: string | null
}

/** Returns false only when the message row does not exist yet. */
async function applyMessageStatus(storeId: number, status: StatusEvent): Promise<boolean> {
  const { updated, exists } = await chatRepository.updateMessageStatus({
    metaMessageId: status.metaMessageId,
    status: status.status,
    statusError: status.error,
  })
  if (!updated) return exists

  emitToStore(storeId, SOCKET_EVENTS.MESSAGE_STATUS, {
    storeId: Number(storeId),
    conversationId: Number(updated.conversation_id),
    metaMessageId: updated.meta_message_id,
    status: updated.status,
  })
  return true
}

/** Meta can report a status before we have saved the outbound row (common for fast media failures). */
const STATUS_RETRY_DELAYS_MS = [2_000, 6_000]

function scheduleStatusRetry(storeId: number, status: StatusEvent, attempt = 0): void {
  const delay = STATUS_RETRY_DELAYS_MS[attempt]
  if (delay == null) return
  setTimeout(() => {
    applyMessageStatus(storeId, status)
      .then((applied) => {
        if (!applied) scheduleStatusRetry(storeId, status, attempt + 1)
      })
      .catch((err) => {
        console.error('[whatsapp] status retry failed', status.metaMessageId, err)
      })
  }, delay).unref?.()
}
