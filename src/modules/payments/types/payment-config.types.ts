export type RazorpayMode = 'test' | 'live'

export type CodSettings = {
  enabled: boolean
  /** Lets customers book with cash on delivery inside WhatsApp. Off until the shop turns it on. */
  chat_enabled: boolean
  /** Highest order total for that. Null means no limit. */
  chat_max_amount: number | null
}

export type StoredPaymentConfig = {
  cod?: Partial<CodSettings>
  razorpay?: {
    enabled?: boolean
    key_id?: string
    key_secret_encrypted?: string
    webhook_secret_encrypted?: string
    mode?: RazorpayMode
    verified_at?: string | null
    verified_mode?: RazorpayMode | null
    verification_fingerprint?: string | null
  }
  upi?: {
    enabled?: boolean
    vpa?: string
    display_name?: string | null
    qr_image_url?: string | null
  }
}

export type MerchantPaymentConfigView = {
  cod: CodSettings
  razorpay: {
    enabled: boolean
    key_id: string | null
    key_secret_masked: string | null
    webhook_secret_masked: string | null
    mode: RazorpayMode
    configured: boolean
    test_passed: boolean
    test_passed_mode: RazorpayMode | null
    test_required: boolean
  }
  upi: {
    enabled: boolean
    vpa: string | null
    display_name: string | null
    qr_image_url: string | null
  }
}

export type PublicPaymentMethods = {
  cod: { enabled: boolean }
  razorpay: { enabled: boolean; key_id: string | null }
  upi: {
    enabled: boolean
    vpa: string | null
    display_name: string | null
    qr_image_url: string | null
  }
}

export type UpdatePaymentConfigInput = {
  cod?: Partial<CodSettings>
  razorpay?: {
    enabled?: boolean
    key_id?: string
    key_secret?: string
    webhook_secret?: string
    mode?: RazorpayMode
  }
  upi?: {
    enabled?: boolean
    vpa?: string
    display_name?: string | null
    qr_image_url?: string | null
  }
}
