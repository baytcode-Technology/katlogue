import { z } from 'zod'
import { isValidSubdomainSlug } from '../../../shared/utils/storefront.js'

/** Optional store contact phone (API key whatsapp_number). Empty → null. */
const optionalContactNumber = z.preprocess((val) => {
  if (val === undefined || val === null) return null
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return trimmed === '' ? null : trimmed
  }
  return val
}, z.union([
  z.null(),
  z
    .string()
    .min(8, 'Contact number must be at least 8 characters')
    .max(20, 'Contact number is too long'),
]))

/** PATCH: undefined = leave unchanged; null/"" = clear; non-empty = validate. */
const optionalContactNumberPatch = z.preprocess((val) => {
  if (val === undefined) return undefined
  if (val === null) return null
  if (typeof val === 'string') {
    const trimmed = val.trim()
    return trimmed === '' ? null : trimmed
  }
  return val
}, z
  .union([
    z.null(),
    z
      .string()
      .min(8, 'Contact number must be at least 8 characters')
      .max(20, 'Contact number is too long'),
  ])
  .optional())

export const createStoreSchema = z.object({
  name: z.string().trim().min(1, 'Store name is required').max(200),
  slug: z
    .string()
    .trim()
    .min(3, 'Slug must be at least 3 characters')
    .max(63, 'Slug must be at most 63 characters')
    .transform((s) => s.toLowerCase())
    .refine((s) => isValidSubdomainSlug(s), {
      message:
        'Slug must be 3–63 chars, lowercase letters/numbers/hyphens only, and not a reserved name (e.g. api, app, www)',
    }),
  whatsapp_number: optionalContactNumber,
  currency: z
    .string()
    .trim()
    .min(3, 'Currency is required')
    .max(3, 'Use a 3-letter currency code')
    .transform((s) => s.toUpperCase()),
  description: z.string().trim().max(2000).optional().nullable(),
  logo_url: z
    .union([z.string().trim().url('Logo must be a valid URL'), z.literal('')])
    .optional()
    .nullable()
    .transform((v) => (v === '' ? null : v ?? null)),
  banner_url: z
    .union([z.string().trim().url('Banner must be a valid URL'), z.literal('')])
    .optional()
    .nullable()
    .transform((v) => (v === '' ? null : v ?? null)),
  timezone: z.string().trim().min(1).max(64).optional(),
  ai_language: z.string().trim().max(16).optional().nullable(),
  ai_system_prompt: z.string().trim().max(8000).optional().nullable(),
  industry: z.string().trim().max(1000).optional().nullable(),
  country: z.string().trim().min(1, 'Country is required').max(100),
})

const hexColor = z
  .string()
  .regex(/^#[0-9A-Fa-f]{6}$/, 'Must be a hex color like #RRGGBB')

/** Storefront theme customization — strict: unknown keys are rejected. */
export const themeConfigSchema = z.strictObject({
  template: z.enum(['classic', 'boutique', 'modern']).optional(),
  colors: z
    .strictObject({
      primary: hexColor.optional(),
      background: hexColor.optional(),
      text: hexColor.optional(),
    })
    .optional(),
  productCard: z.enum(['classic', 'minimal', 'bold']).optional(),
})

const optionalNote = z
  .union([z.string().trim().max(500), z.literal(''), z.null()])
  .optional()
  .transform((v) => (v === '' || v == null ? null : v))

const optionalDays = z
  .union([z.coerce.number().int().min(1).max(90), z.null()])
  .optional()
  .nullable()

const optionalMoney = z
  .union([z.coerce.number().min(0), z.null()])
  .optional()
  .nullable()

const optionalCount = z
  .union([z.coerce.number().int().min(0).max(365), z.null()])
  .optional()
  .nullable()

const optionalCustomerWhatsapp = z
  .union([z.string().trim().max(32), z.literal(''), z.null()])
  .optional()
  .transform((value) => {
    if (value === undefined) return undefined
    if (value == null || value === '') return null
    const digits = value.replace(/\D/g, '')
    return /^\d{8,15}$/.test(digits) ? digits : null
  })

export const shopPoliciesSchema = z.object({
  has_physical_store: z.boolean().optional(),
  address: optionalNote,
  hours: optionalNote,
  default_delivery_business_days: optionalDays,
  delivery_fee: optionalMoney,
  free_delivery_above: optionalMoney,
  same_day_delivery: z.boolean().optional(),
  next_day_delivery: z.boolean().optional(),
  service_area: optionalNote,
  returns_allowed: z.boolean().nullable().optional(),
  return_days: optionalCount,
  exchange_allowed: z.boolean().optional(),
  refund_days_after_cancel: optionalCount,
  return_note: optionalNote,
  current_offer_note: optionalNote,
  pickup_note: optionalNote,
  courier_tracking: z.boolean().optional(),
  customer_whatsapp: optionalCustomerWhatsapp,
  dine_in_enabled: z.boolean().optional(),
  dine_in_note: optionalNote,
  pickup_enabled: z.boolean().optional(),
  local_delivery_enabled: z.boolean().optional(),
  store_lat: z.union([z.coerce.number().min(-90).max(90), z.null()]).optional().nullable(),
  store_lng: z.union([z.coerce.number().min(-180).max(180), z.null()]).optional().nullable(),
  local_delivery_radius_km: z
    .union([z.coerce.number().positive().max(200), z.null()])
    .optional()
    .nullable(),
  local_delivery_fee: optionalMoney,
  local_free_delivery_above: optionalMoney,
  local_delivery_note: optionalNote,
})

const optionalUrl = z
  .union([z.string().trim().url('Must be a valid URL'), z.literal('')])
  .optional()
  .nullable()
  .transform((v) => (v === '' ? null : v ?? undefined))

export const updateStoreSchema = z
  .object({
    name: z.string().trim().min(1, 'Store name cannot be empty').max(200).optional(),
    slug: z
      .string()
      .trim()
      .min(3, 'Slug must be at least 3 characters')
      .max(63, 'Slug must be at most 63 characters')
      .transform((s) => s.toLowerCase())
      .refine((s) => isValidSubdomainSlug(s), {
        message:
          'Slug must be 3–63 chars, lowercase letters/numbers/hyphens only, and not a reserved name',
      })
      .optional(),
    description: z.union([z.string().trim().max(2000), z.null()]).optional(),
    logo_url: optionalUrl,
    banner_url: optionalUrl,
    whatsapp_number: optionalContactNumberPatch,
    currency: z
      .string()
      .trim()
      .min(3, 'Currency must be 3 letters')
      .max(3, 'Use a 3-letter currency code')
      .transform((s) => s.toUpperCase())
      .optional(),
    timezone: z.string().trim().min(1).max(64).optional(),
    industry: z.union([z.string().trim().max(1000), z.null()]).optional(),
    country: z.string().trim().min(1, 'Country is required').max(100).optional(),
    ai_system_prompt: z.union([z.string().trim().max(8000), z.null()]).optional(),
    ai_language: z.union([z.string().trim().max(16), z.null()]).optional(),
    is_active: z.boolean().optional(),
    // null resets the theme to defaults
    theme_config: themeConfigSchema.nullable().optional(),
    shop_policies: shopPoliciesSchema.optional(),
  })
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: 'At least one field is required to update',
  })

export type CreateStoreBody = z.infer<typeof createStoreSchema>
export type UpdateStoreBody = z.infer<typeof updateStoreSchema>

export const myStoreQuerySchema = z.object({
  store_id: z.coerce.number().int().positive().optional(),
})

export type MyStoreQuery = z.infer<typeof myStoreQuerySchema>

export const requiredStoreQuerySchema = z.object({
  store_id: z.coerce.number().int().positive(),
})

export type RequiredStoreQuery = z.infer<typeof requiredStoreQuerySchema>

export const inviteStaffSchema = z.object({
  email: z.string().trim().email('Invalid email address'),
})

export type InviteStaffBody = z.infer<typeof inviteStaffSchema>

export const staffParamsSchema = z.object({
  id: z.coerce.number().int().positive(),
})

export type StaffParams = z.infer<typeof staffParamsSchema>

export const staffStoreQuerySchema = z.object({
  store_id: z.coerce.number().int().positive(),
})

export type StaffStoreQuery = z.infer<typeof staffStoreQuerySchema>
