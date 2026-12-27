import { Router } from 'express'
import { requireAuth } from '../../../shared/middleware/auth.middleware.js'
import {
  validateBody,
  validateParams,
  validateQuery,
} from '../../../shared/middleware/validate.middleware.js'
import {
  createTable,
  createTables,
  deleteTable,
  listTables,
  updateTable,
} from '../controllers/table.controller.js'
import {
  createTableSchema,
  createTablesSchema,
  listTablesQuerySchema,
  tableIdParamSchema,
  updateTableSchema,
} from '../validations/table.validation.js'

const router = Router()

router.get('/', validateQuery(listTablesQuerySchema), requireAuth, listTables)
router.post('/', validateBody(createTableSchema), requireAuth, createTable)
router.post('/bulk', validateBody(createTablesSchema), requireAuth, createTables)
router.patch(
  '/:tableId',
  validateParams(tableIdParamSchema),
  validateBody(updateTableSchema),
  requireAuth,
  updateTable
)
router.delete(
  '/:tableId',
  validateParams(tableIdParamSchema),
  validateQuery(listTablesQuerySchema),
  requireAuth,
  deleteTable
)

export default router
