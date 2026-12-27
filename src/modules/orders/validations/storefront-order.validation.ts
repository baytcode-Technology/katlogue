import { z } from 'zod'
import { optionalTrimmedString, optionalEntityId, orderItemSchema } from '../../../shared/validations/zod-helpers.js'
import { storefrontShippingAddressSchema } from '../../../shared/validations/shipping-address.validation.js'

const optionalCoord = (min: number, max: number) =>
  z.preprocess(
    (v) => (v === '' || v === null ? undefined : v),
    z.coerce.number().min(min).max(max).optional()
  )

export const storefrontFulfillmentAddressSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(200),
  phone_number: z.string().trim().min(8, 'Phone number is required').max(20),
  whatsapp_number: z.string().trim().min(8).max(20).optional(),
  address: z.string().trim().max(500).optional(),
  city: z.string().trim().max(100).optional(),
  district: z.string().trim().max(100).optional(),
  state: z.string().trim().max(100).optional(),
  postcode: z.string().trim().max(20).optional(),
  landmark: z.string().trim().max(200).optional(),
  lat: optionalCoord(-90, 90),
  lng: optionalCoord(-180, 180),
})

export const storefrontCreateOrderSchema = z.object({
  items: z.array(orderItemSchema).min(1, 'At least one item is required'),
  payment_method: z.enum(['razorpay', 'cod', 'upi'], {
    message: 'Payment method is required',
  }),
  payment_proof_url: optionalTrimmedString(2000).refine((val) => !val || /^https?:\/\//i.test(val), {
    message: 'payment_proof_url must be a valid URL',
  }).optional(),
  shipping_address: storefrontFulfillmentAddressSchema,
  notes: optionalTrimmedString(1000),
  conversation_id: optionalEntityId('Invalid conversation id'),
  fulfillment_type: z.enum(['courier', 'local_delivery', 'pickup']).optional(),
}).superRefine((val, ctx) => {
  if (val.payment_method === 'upi') {
    if (!val.payment_proof_url) {
      ctx.addIssue({
        code: 'custom',
        message: 'payment_proof_url is required for UPI orders',
        path: ['payment_proof_url'],
      })
    }
  }

  const mode = val.fulfillment_type
  if (!mode || mode === 'courier') {
    const parsed = storefrontShippingAddressSchema.safeParse(val.shipping_address)
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: 'custom',
          message: issue.message,
          path: ['shipping_address', ...issue.path],
        })
      }
    }
    return
  }

  if (mode === 'pickup') {
    return
  }

  if (!val.shipping_address.whatsapp_number && !val.shipping_address.phone_number) {
    ctx.addIssue({
      code: 'custom',
      message: 'WhatsApp number is required',
      path: ['shipping_address', 'whatsapp_number'],
    })
  }
  if (!val.shipping_address.landmark?.trim()) {
    ctx.addIssue({
      code: 'custom',
      message: 'Landmark is required',
      path: ['shipping_address', 'landmark'],
    })
  }
  if (val.shipping_address.lat == null || val.shipping_address.lng == null) {
    ctx.addIssue({
      code: 'custom',
      message: 'Map location is required',
      path: ['shipping_address', 'lat'],
    })
  }
})

export type StorefrontCreateOrderBody = z.infer<typeof storefrontCreateOrderSchema>
