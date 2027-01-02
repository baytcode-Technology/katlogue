import axios from 'axios'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import { recordOutboundWhatsAppMessage } from '../../whatsapp/services/record-outbound-whatsapp-message.service.js'
import { uploadWhatsAppMediaBuffer } from '../../whatsapp/services/upload-whatsapp-media.service.js'
import {
  isWhatsAppReadyForStore,
  resolveStoreWhatsAppCredentials,
  sendMediaMessage,
  sendTextMessage,
} from '../../whatsapp/services/whatsapp.service.js'

import type { ChatButton, ChatCard, ChatList } from '../lib/order-buttons.js'

export type InboxAiShownProduct = {
  productId: number
  variantId: number | null
  title: string
  /** The photo that was sent. */
  photo?: string | null
}

export async function sendAutoReplyWhatsAppText(input: {
  storeId: number
  conversationId: number
  customerWaNumber: string
  message: string
  shown?: InboxAiShownProduct | null
  buttons?: ChatButton[]
  list?: ChatList
  cards?: ChatCard[]
  /** The products on the cards. */
  shownMany?: InboxAiShownProduct[]
}): Promise<void> {
  const store = await storeRepository.findStoreById(input.storeId)
  if (!store || !isWhatsAppReadyForStore(store)) return

  const credentials = resolveStoreWhatsAppCredentials(store)!
  const customerWaNumber = input.customerWaNumber.trim()
  const message = input.message.trim()
  if (!message) return

  const metaResult = await sendTextMessage({
    to: customerWaNumber,
    message,
    credentials,
    buttons: input.buttons,
    list: input.list,
    cards: input.cards,
  })

  await recordOutboundWhatsAppMessage({
    store,
    phoneNumberId: credentials.phoneNumberId,
    customerWaNumber,
    metaMessageId: metaResult.metaMessageId,
    type: 'text',
    // Staff see what was on the cards, and the AI knows it in later messages.
    textBody: [message, ...(input.cards ?? []).map((card) => `• ${card.text.replace('\n', ' · ')}`)].join('\n'),
    preview: message,
    rawPayload: {
      ...inboxAiPayload(metaResult.raw, input.shown),
      ...(input.shownMany ? { products: input.shownMany } : {}),
    },
    duplicate: 'reload',
  })
}

export async function sendAutoReplyWhatsAppImage(input: {
  storeId: number
  conversationId: number
  customerWaNumber: string
  imageUrl: string
  caption?: string
  shown?: InboxAiShownProduct | null
  buttons?: ChatButton[]
}): Promise<void> {
  const store = await storeRepository.findStoreById(input.storeId)
  if (!store || !isWhatsAppReadyForStore(store)) return

  const credentials = resolveStoreWhatsAppCredentials(store)!
  const customerWaNumber = input.customerWaNumber.trim()

  const response = await axios.get<ArrayBuffer>(input.imageUrl, {
    responseType: 'arraybuffer',
    timeout: 30_000,
  })
  const uploaded = await uploadWhatsAppMediaBuffer({
    credentials,
    kind: 'image',
    buffer: Buffer.from(response.data),
    mimeType: 'image/jpeg',
    filename: 'product.jpg',
  })

  const metaResult = await sendMediaMessage({
    to: customerWaNumber,
    type: 'image',
    mediaId: uploaded.mediaId,
    caption: input.caption,
    buttons: input.buttons,
    credentials,
  })

  const preview = input.caption?.trim() || 'Photo'
  await recordOutboundWhatsAppMessage({
    store,
    phoneNumberId: credentials.phoneNumberId,
    customerWaNumber,
    metaMessageId: metaResult.metaMessageId,
    type: 'image',
    textBody: preview,
    preview,
    mediaId: uploaded.mediaId,
    mimeType: uploaded.mimeType,
    caption: input.caption ?? null,
    rawPayload: inboxAiPayload(metaResult.raw, input.shown),
    duplicate: 'reload',
  })
}

function inboxAiPayload(raw: unknown, shown?: InboxAiShownProduct | null): object {
  return {
    ...(raw as object),
    source: 'inbox_ai',
    ...(shown
      ? { productId: shown.productId, variantId: shown.variantId, productTitle: shown.title, ...(shown.photo ? { photo: shown.photo } : {}) }
      : {}),
  }
}
