import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as tableService from '../services/table.service.js'
import type {
  CreateTableBody,
  CreateTablesBody,
  ListTablesQuery,
  TableIdParam,
  UpdateTableBody,
} from '../validations/table.validation.js'

export const listTables = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const { store_id } = req.validatedQuery as ListTablesQuery
  const tables = await tableService.listTables(req.authUser.id, store_id)
  res.status(200).json({
    success: true,
    message: 'Tables fetched successfully',
    data: { store_id, tables, count: tables.length },
  })
})

export const createTable = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const body = req.body as CreateTableBody
  const table = await tableService.createTable(req.authUser.id, body.store_id, {
    name: body.name,
    sort_order: body.sort_order,
  })
  res.status(201).json({
    success: true,
    message: 'Table created successfully',
    data: { table },
  })
})

export const createTables = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const body = req.body as CreateTablesBody
  const tables = await tableService.createTables(req.authUser.id, body.store_id, body.names)
  res.status(201).json({
    success: true,
    message: 'Tables created successfully',
    data: { tables, count: tables.length },
  })
})

export const deleteTable = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const { tableId } = req.params as unknown as TableIdParam
  const { store_id } = req.validatedQuery as ListTablesQuery
  await tableService.deleteStoreTable(req.authUser.id, store_id, tableId)
  res.status(200).json({
    success: true,
    message: 'Table deleted successfully',
    data: { table_id: tableId },
  })
})

export const updateTable = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  const { tableId } = req.params as unknown as TableIdParam
  const body = req.body as UpdateTableBody
  const table = await tableService.updateStoreTable(req.authUser.id, body.store_id, tableId, {
    name: body.name,
    sort_order: body.sort_order,
    is_active: body.is_active,
  })
  res.status(200).json({
    success: true,
    message: 'Table updated successfully',
    data: { table },
  })
})
