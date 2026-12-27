import { AppError } from '../../../shared/errors/app.error.js'
import { addCalendarDays, haversineKm } from '../../../shared/lib/geo.js'
import type { ShopPolicies } from '../../../shared/lib/shop-policies.js'
import * as tableRepository from '../../tables/repositories/table.repository.js'
import type { FulfillmentType } from '../types/order.types.js'

function asNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim() && Number.isFinite(Number(value))) {
    return Number(value)
  }
  return null
}

function asText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

export function assertFulfillmentEnabled(
  policies: ShopPolicies,
  type: FulfillmentType,
  source: string | undefined
): void {
  if (type === 'dine_in') {
    if (!policies.dine_in_enabled) {
      throw new AppError(400, 'Dine-in is not enabled for this store', 'DINE_IN_DISABLED')
    }
    if (source === 'storefront') {
      throw new AppError(400, 'Dine-in is not available on the store website yet', 'DINE_IN_STOREFRONT')
    }
    return
  }
  if (type === 'pickup' && !policies.pickup_enabled) {
    throw new AppError(400, 'Pickup is not enabled for this store', 'PICKUP_DISABLED')
  }
  if (type === 'local_delivery' && !policies.local_delivery_enabled) {
    throw new AppError(400, 'Local delivery is not enabled for this store', 'LOCAL_DELIVERY_DISABLED')
  }
  if (type === 'courier' && policies.local_delivery_enabled) {
    throw new AppError(400, 'This store uses local delivery', 'COURIER_DISABLED')
  }
}

export async function assertActiveStoreTable(storeId: number, tableId: number | undefined) {
  if (!tableId) {
    throw new AppError(400, 'Table is required for dine-in orders', 'TABLE_REQUIRED')
  }
  const table = await tableRepository.findTableById(tableId)
  if (!table || table.store_id !== storeId || !table.is_active) {
    throw new AppError(400, 'Table is not available', 'TABLE_UNAVAILABLE')
  }
  return table
}

export async function resolveDineInTable(
  storeId: number,
  tableId: number | undefined,
  tableNumber: string | undefined
): Promise<{ tableId: number | null; tableNumber: string }> {
  const typedNumber = tableNumber?.trim() || ''
  let tables: Array<{ id: number; name: string; is_active: boolean }> = []
  try {
    tables = (await tableRepository.listTablesByStore(storeId)).filter((table) => table.is_active)
  } catch {
    tables = []
  }

  if (tableId) {
    const table = await assertActiveStoreTable(storeId, tableId)
    return { tableId: table.id, tableNumber: table.name }
  }

  if (typedNumber) {
    const matched = tables.find(
      (table) => table.name.trim().toLowerCase() === typedNumber.toLowerCase()
    )
    if (matched) {
      return { tableId: matched.id, tableNumber: matched.name }
    }
    // A typed name that is not a saved table is ignored; dine-in can proceed without a table.
    return { tableId: null, tableNumber: '' }
  }

  return { tableId: null, tableNumber: '' }
}

export function readDineInTableNumber(
  address: Record<string, unknown> | undefined,
  tableNumber?: string
): string {
  return asText(tableNumber) || asText(address?.table_number)
}

export function assertPickupDetails(address: Record<string, unknown>, name?: string, phone?: string) {
  const resolvedName = asText(address.name) || name?.trim() || ''
  const resolvedPhone = asText(address.phone_number) || asText(address.whatsapp_number) || phone?.trim() || ''
  if (resolvedName.length < 1) {
    throw new AppError(400, 'Name is required for pickup', 'PICKUP_NAME_REQUIRED')
  }
  if (resolvedPhone.replace(/\D/g, '').length < 8) {
    throw new AppError(400, 'Phone number is required for pickup', 'PICKUP_PHONE_REQUIRED')
  }
}

export function assertLocalDeliveryDetails(
  policies: ShopPolicies,
  address: Record<string, unknown>
): void {
  const name = asText(address.name)
  const whatsapp = asText(address.whatsapp_number) || asText(address.phone_number)
  const landmark = asText(address.landmark)
  const lat = asNumber(address.lat)
  const lng = asNumber(address.lng)

  if (!name) throw new AppError(400, 'Name is required for home delivery', 'LOCAL_NAME_REQUIRED')
  if (whatsapp.replace(/\D/g, '').length < 8) {
    throw new AppError(400, 'WhatsApp number is required for home delivery', 'LOCAL_WHATSAPP_REQUIRED')
  }
  if (!landmark) {
    throw new AppError(400, 'Landmark is required for home delivery', 'LOCAL_LANDMARK_REQUIRED')
  }
  if (lat == null || lng == null) {
    throw new AppError(400, 'Map location is required for home delivery', 'LOCAL_PIN_REQUIRED')
  }
  // A blank radius means staff will check the area, matching Shop policies.
  if (policies.local_delivery_radius_km == null) return
  if (policies.store_lat == null || policies.store_lng == null) {
    throw new AppError(400, 'Shop map location is not set', 'STORE_PIN_REQUIRED')
  }
  const distance = haversineKm(policies.store_lat, policies.store_lng, lat, lng)
  if (distance > policies.local_delivery_radius_km) {
    throw new AppError(400, 'This location is outside the home delivery area', 'OUTSIDE_DELIVERY_RADIUS')
  }
}

export function localDeliveryFee(policies: ShopPolicies, subtotal: number): number {
  if (
    policies.local_free_delivery_above != null &&
    subtotal >= policies.local_free_delivery_above
  ) {
    return 0
  }
  return policies.local_delivery_fee ?? 0
}

export function localPromisedBy(policies: ShopPolicies, orderedAt = new Date()): string {
  if (policies.same_day_delivery) return addCalendarDays(orderedAt, 0)
  return addCalendarDays(orderedAt, 1)
}
