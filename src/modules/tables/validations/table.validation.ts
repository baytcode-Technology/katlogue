import { z } from 'zod'
import { entityId } from '../../../shared/validations/zod-helpers.js'

export const listTablesQuerySchema = z.object({
  store_id: entityId('Invalid store id'),
})

export const createTableSchema = z.object({
  store_id: entityId('Invalid store id'),
  name: z.string().trim().min(1, 'Table name is required').max(40),
  sort_order: z.coerce.number().int().min(0).max(9999).optional(),
})

export const createTablesSchema = z.object({
  store_id: entityId('Invalid store id'),
  names: z
    .array(z.string().trim().min(1, 'Table name is required').max(40))
    .min(1, 'Add at least one table')
    .max(100, 'Add up to 100 tables at a time'),
})

export const updateTableSchema = z
  .object({
    store_id: entityId('Invalid store id'),
    name: z.string().trim().min(1).max(40).optional(),
    sort_order: z.coerce.number().int().min(0).max(9999).optional(),
    is_active: z.boolean().optional(),
  })
  .refine(
    (data) =>
      data.name !== undefined || data.sort_order !== undefined || data.is_active !== undefined,
    { message: 'At least one field is required to update' }
  )

export const tableIdParamSchema = z.object({
  tableId: entityId('Invalid table id'),
})

export type ListTablesQuery = z.infer<typeof listTablesQuerySchema>
export type CreateTableBody = z.infer<typeof createTableSchema>
export type CreateTablesBody = z.infer<typeof createTablesSchema>
export type UpdateTableBody = z.infer<typeof updateTableSchema>
export type TableIdParam = z.infer<typeof tableIdParamSchema>
