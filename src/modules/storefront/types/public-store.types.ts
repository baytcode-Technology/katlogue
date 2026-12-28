import type { PublicPaymentMethods } from '../../payments/types/payment-config.types.js'
import { parseStoredPaymentConfig, toPublicPaymentMethods } from '../../payments/lib/payment-config.js'
import type { Store, ThemeConfig } from '../../stores/types/store.types.js'
import { parseStoredNotificationPreferences } from '../../notifications/lib/notification-preferences.js'
import type { StoredNotificationPreferences } from '../../notifications/types/notification.types.js'
import { parseShopPolicies } from '../../../shared/lib/shop-policies.js'
import { isWhatsAppReadyForStore } from '../../whatsapp/services/whatsapp.service.js'

/** Store fields safe to expose on the public storefront (no secrets). */
export type PublicStore = Omit<Store, 'wa_access_token' | 'payment_config'> & {
  payment_methods: PublicPaymentMethods
  whatsapp_connected: boolean
}

function digitsOnly(value: string | null | undefined): string | null {
  const digits = (value ?? '').replace(/\D/g, '')
  return /^\d{8,15}$/.test(digits) ? digits : null
}

/** Whitelisted fields returned by GET /api/public/store. */
export type PublicStoreResponse = {
  id: number
  slug: string
  name: string
  description: string | null
  logo_url: string | null
  whatsapp_number: string | null
  currency: string
  timezone: string
  is_active: boolean
  industry: string | null
  country: string
  notification_preferences: StoredNotificationPreferences
  payment_methods: PublicPaymentMethods
  theme_config: ThemeConfig | null
  customer_whatsapp: string | null
  order_whatsapp: string | null
  whatsapp_connected: boolean
  pickup_enabled: boolean
  local_delivery_enabled: boolean
  local_delivery_radius_km: number | null
  local_delivery_fee: number | null
  local_free_delivery_above: number | null
  local_delivery_note: string | null
  store_lat: number | null
  store_lng: number | null
  dine_in_enabled: boolean
}

export function toPublicStore(store: Store): PublicStore {
  const { wa_access_token: _removed, payment_config, ...rest } = store
  const stored = parseStoredPaymentConfig(payment_config)
  return {
    ...rest,
    payment_methods: toPublicPaymentMethods(stored),
    whatsapp_connected: isWhatsAppReadyForStore(store),
  }
}

export function toPublicStoreResponse(store: PublicStore): PublicStoreResponse {
  return {
    id: store.id,
    slug: store.slug,
    name: store.name,
    description: store.description,
    logo_url: store.logo_url,
    whatsapp_number: store.whatsapp_number,
    currency: store.currency,
    timezone: store.timezone,
    is_active: store.is_active,
    industry: store.industry,
    country: store.country,
    notification_preferences: parseStoredNotificationPreferences(store.notification_preferences),
    payment_methods: store.payment_methods,
    theme_config: store.theme_config ?? null,
    customer_whatsapp: parseShopPolicies(store.shop_policies).customer_whatsapp,
    whatsapp_connected: store.whatsapp_connected,
    order_whatsapp: store.whatsapp_connected
      ? digitsOnly(store.whatsapp_number) ??
        digitsOnly(parseShopPolicies(store.shop_policies).customer_whatsapp)
      : digitsOnly(parseShopPolicies(store.shop_policies).customer_whatsapp),
    pickup_enabled: parseShopPolicies(store.shop_policies).pickup_enabled,
    local_delivery_enabled: parseShopPolicies(store.shop_policies).local_delivery_enabled,
    local_delivery_radius_km: parseShopPolicies(store.shop_policies).local_delivery_radius_km,
    local_delivery_fee: parseShopPolicies(store.shop_policies).local_delivery_fee,
    local_free_delivery_above: parseShopPolicies(store.shop_policies).local_free_delivery_above,
    local_delivery_note: parseShopPolicies(store.shop_policies).local_delivery_note,
    store_lat: parseShopPolicies(store.shop_policies).store_lat,
    store_lng: parseShopPolicies(store.shop_policies).store_lng,
    dine_in_enabled: parseShopPolicies(store.shop_policies).dine_in_enabled,
  }
}
