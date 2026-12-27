import { z } from 'zod'
import { entityId, optionalEntityId } from '../../../shared/validations/zod-helpers.js'

export const productStatusSchema = z.enum(['active', 'draft', 'unlisted'])

export const createProductVariantSchema = z.object({
  name: z.string().trim().min(1, 'Variant name is required').max(200),
  options: z.record(z.string(), z.unknown()).default({}),
  price: z.union([z.null(), z.coerce.number().min(0, 'Price must be 0 or greater')]).optional(),
  price_delta: z.coerce.number().optional(),
  compare_at_price: z.coerce
    .number()
    .min(0, 'Compare at price must be 0 or greater')
    .nullable()
    .optional(),
  stock_qty: z.coerce.number().int().min(0, 'Stock must be 0 or greater').default(0),
  mark_as_sold: z.boolean().default(false),
  mark_as_non_inventory: z.boolean().default(false),
  sku: z.string().trim().max(100).optional(),
  image_url: z.string().url('Variant image must be a valid URL').optional(),
  is_active: z.boolean().default(true),
  sort_order: z.coerce.number().int().default(0),
})

export const createProductSchema = z.object({
  store_id: entityId('Invalid store id'),
  name: z.string().trim().min(1, 'Product name is required').max(500),
  base_price: z.coerce.number().min(0, 'Base price must be 0 or greater'),
  category_id: optionalEntityId('Invalid category id'),
  description: z.string().trim().max(5000).optional(),
  sku: z.string().trim().max(100).optional(),
  compare_at_price: z
    .union([
      z.coerce.number().min(0, 'Compare at price must be 0 or greater'),
      z.null(),
    ])
    .optional(),
  track_inventory: z.boolean().default(false),
  stock_qty: z.coerce.number().int().min(0, 'Stock quantity must be 0 or greater').default(0),
  mark_as_sold: z.boolean().default(false),
  mark_as_non_inventory: z.boolean().default(false),
  images: z
    .array(z.string().url('Each image must be a valid URL'))
    .min(1, 'At least one product image is required')
    .max(15, 'Maximum 15 product images'),
  thumbnail_url: z.string().url('Thumbnail URL is required'),
  status: productStatusSchema.default('active'),
  is_active: z.boolean().optional(),
  sort_order: z.coerce.number().int().default(0),
  metadata: z.record(z.string(), z.unknown()).default({}),
  customer_photo_count: z.coerce.number().int().min(0).max(6).default(0),
  delivery_business_days: z.coerce.number().int().min(1).max(90).nullable().optional(),
  restock_note: z.union([z.string().trim().max(500), z.null()]).optional(),
  variants: z.array(createProductVariantSchema).default([]),
})
  .refine((data) => data.images.includes(data.thumbnail_url), {
    message: 'Thumbnail URL must be one of the product images',
    path: ['thumbnail_url'],
  })

export type CreateProductBody = z.infer<typeof createProductSchema>

export const productIdParamSchema = z.object({
  productId: entityId('Invalid product id'),
})

const optionalUrl = z.union([z.string().url('Must be a valid URL'), z.null()])
const optionalCategoryId = z.union([entityId('Invalid category id'), z.null()])

export const updateProductSchema = z
  .object({
    name: z.string().trim().min(1, 'Product name cannot be empty').max(500).optional(),
    base_price: z.coerce.number().min(0, 'Base price must be 0 or greater').optional(),
    category_id: optionalCategoryId.optional(),
    description: z.union([z.string().trim().max(5000), z.null()]).optional(),
    sku: z.union([z.string().trim().max(100), z.null()]).optional(),
    compare_at_price: z.union([
      z.coerce.number().min(0, 'Compare at price must be 0 or greater'),
      z.null(),
    ]).optional(),
    track_inventory: z.boolean().optional(),
    stock_qty: z.coerce.number().int().min(0, 'Stock quantity must be 0 or greater').optional(),
    mark_as_sold: z.boolean().optional(),
    mark_as_non_inventory: z.boolean().optional(),
    images: z
      .array(z.string().url('Each image must be a valid URL'))
      .min(1, 'At least one product image is required')
      .max(15, 'Maximum 15 product images')
      .optional(),
    thumbnail_url: optionalUrl.optional(),
    status: productStatusSchema.optional(),
    is_active: z.boolean().optional(),
    sort_order: z.coerce.number().int().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
    customer_photo_count: z.coerce.number().int().min(0).max(6).optional(),
    delivery_business_days: z.union([z.coerce.number().int().min(1).max(90), z.null()]).optional(),
    restock_note: z.union([z.string().trim().max(500), z.null()]).optional(),
  })
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: 'At least one field is required to update',
  })

export type UpdateProductBody = z.infer<typeof updateProductSchema>
export type ProductIdParam = z.infer<typeof productIdParamSchema>

export const setProductSoldOutSchema = z.object({
  sold: z.boolean(),
})

export type SetProductSoldOutBody = z.infer<typeof setProductSoldOutSchema>

export const productVariantParamsSchema = z.object({
  productId: entityId('Invalid product id'),
  variantId: entityId('Invalid variant id'),
})

export const updateProductVariantSchema = z
  .object({
    name: z.string().trim().min(1, 'Variant name cannot be empty').max(200).optional(),
    options: z.record(z.string(), z.unknown()).optional(),
    price: z.union([z.null(), z.coerce.number().min(0, 'Price must be 0 or greater')]).optional(),
    price_delta: z.coerce.number().optional(),
    compare_at_price: z.union([
      z.coerce.number().min(0, 'Compare at price must be 0 or greater'),
      z.null(),
    ]).optional(),
    stock_qty: z.coerce.number().int('Stock must be a whole number').optional(),
    mark_as_sold: z.boolean().optional(),
    mark_as_non_inventory: z.boolean().optional(),
    sku: z.union([z.string().trim().max(100), z.null()]).optional(),
    image_url: z.union([z.string().url('Variant image must be a valid URL'), z.null()]).optional(),
    is_active: z.boolean().optional(),
    sort_order: z.coerce.number().int().optional(),
  })
  .refine((data) => Object.values(data).some((value) => value !== undefined), {
    message: 'At least one field is required to update',
  })

export type ProductVariantParams = z.infer<typeof productVariantParamsSchema>
export type UpdateProductVariantBody = z.infer<typeof updateProductVariantSchema>
