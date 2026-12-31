export const SOCKET_EVENTS = {
  JOIN_STORE: 'store:join',
  STORE_JOINED: 'store:joined',
  MESSAGE_NEW: 'whatsapp:message:new',
  MESSAGE_STATUS: 'whatsapp:message:status',
  VOICE_TEXT: 'whatsapp:message:voice-text',
  CONVERSATION_UPDATED: 'whatsapp:conversation:updated',
  INSTAGRAM_MESSAGE_NEW: 'instagram:message:new',
  INSTAGRAM_CONVERSATION_UPDATED: 'instagram:conversation:updated',
  ORDER_NEW: 'order:new',
  INBOX_AI_TYPING: 'inbox-ai:typing',
} as const

export type SocketMessagePayload = {
  storeId: number
  conversationId: number
  message: {
    id: number
    meta_message_id: string
    direction: string
    type: string
    text_body: string | null
    status: string
    timestamp: string | null
    from_number: string
    to_number: string
  }
}

export type SocketStatusPayload = {
  storeId: number
  conversationId: number
  metaMessageId: string
  status: string
}

export type SocketVoiceTextPayload = {
  storeId: number
  conversationId: number
  metaMessageId: string
  text: string
}

export type SocketConversationPayload = {
  storeId: number
  conversation: {
    id: number
    customer_wa_number: string
    last_message_at: string | null
    last_message_preview: string | null
    unread_count: number
  }
}

export type SocketInstagramMessagePayload = {
  storeId: number
  conversationId: number
  message: {
    id: number
    meta_message_id: string
    direction: string
    type: string
    text_body: string | null
    status: string
    timestamp: string | null
    from_ig_id: string
    to_ig_id: string
  }
}

export type SocketInstagramConversationPayload = {
  storeId: number
  conversation: {
    id: number
    customer_ig_id: string
    customer_ig_username: string | null
    last_message_at: string | null
    last_message_preview: string | null
    unread_count: number
  }
}

export type SocketOrderNewPayload = {
  storeId: number
  order: {
    id: number
    total: number
    currency: string
    source: string
    store_slug: string
  }
}

export type SocketInboxAiTypingPayload = {
  storeId: number
  conversationId: number
  channel: 'whatsapp' | 'instagram'
  typing: boolean
}
