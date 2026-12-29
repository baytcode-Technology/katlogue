import { z } from 'zod'
import { optionalEntityId } from '../../../shared/validations/zod-helpers.js'

export const sendTemplateSchema = z.object({
  storeId: optionalEntityId('Invalid store id'),
  store_id: optionalEntityId('Invalid store id'),
  to: z
    .string()
    .trim()
    .min(8, 'Recipient number is required')
    .max(20, 'Recipient number is too long'),
  templateName: z.string().trim().min(1, 'Template name is required'),
  languageCode: z.string().trim().min(2).max(10).optional(),
})

export type SendTemplateBody = z.infer<typeof sendTemplateSchema>

export const sendMarketingSchema = z.object({
  store_id: z.coerce.number().int().positive(),
  templateName: z.string().trim().min(1, 'Template name is required'),
  languageCode: z.string().trim().min(2).max(10).optional(),
  customer_ids: z.array(z.coerce.number().int().positive()).max(50).optional(),
})
