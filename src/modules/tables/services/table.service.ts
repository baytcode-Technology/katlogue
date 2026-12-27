import * as storeRepository from '../../stores/repositories/store.repository.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as orderRepository from '../../orders/repositories/order.repository.js'
import * as tableRepository from '../repositories/table.repository.js'
import type { StoreTable } from '../types/table.types.js'

export async function listTables(ownerId: string, storeId: number): Promise<StoreTable[]> {
  await storeRepository.assertStoreMember(storeId, ownerId)
  const tables = await tableRepository.listTablesByStore(storeId)
  const openOrders = await orderRepository.findOpenDineInOrders(storeId)
  const openByTable = new Map<number, number>()
  for (const order of openOrders) {
    if (order.table_id != null && !openByTable.has(order.table_id)) {
      openByTable.set(order.table_id, order.id)
    }
  }
  return tables.map((table) => ({
    ...table,
    open_order_id: openByTable.get(table.id) ?? null,
  }))
}

/** Matches the unique index in migration 073: lower(trim(name)). */
function tableNameKey(name: string): string {
  return name.trim().toLowerCase()
}

function assertTableNamesAvailable(names: string[], existing: StoreTable[]): void {
  const existingByKey = new Map(existing.map((table) => [tableNameKey(table.name), table]))
  const seen = new Set<string>()
  for (const name of names) {
    const key = tableNameKey(name)
    const match = existingByKey.get(key)
    if (match) {
      throw new AppError(
        409,
        match.is_active
          ? `Table "${match.name}" already exists`
          : `Table "${match.name}" already exists but is off. Turn it on instead.`,
        'TABLE_EXISTS'
      )
    }
    if (seen.has(key)) {
      throw new AppError(409, `Table "${name.trim()}" is listed twice`, 'TABLE_EXISTS')
    }
    seen.add(key)
  }
}

export async function createTable(
  ownerId: string,
  storeId: number,
  input: { name: string; sort_order?: number }
): Promise<StoreTable> {
  await storeRepository.assertStoreMember(storeId, ownerId)
  const existing = await tableRepository.listTablesByStore(storeId)
  assertTableNamesAvailable([input.name], existing)
  const [table] = await tableRepository.insertTables([
    {
      store_id: storeId,
      name: input.name.trim(),
      sort_order: input.sort_order ?? existing.length,
    },
  ])
  return table
}

export async function createTables(
  ownerId: string,
  storeId: number,
  names: string[]
): Promise<StoreTable[]> {
  await storeRepository.assertStoreMember(storeId, ownerId)
  const existing = await tableRepository.listTablesByStore(storeId)
  assertTableNamesAvailable(names, existing)
  return tableRepository.insertTables(
    names.map((name, index) => ({
      store_id: storeId,
      name: name.trim(),
      sort_order: existing.length + index,
    }))
  )
}

export async function updateStoreTable(
  ownerId: string,
  storeId: number,
  tableId: number,
  patch: { name?: string; sort_order?: number; is_active?: boolean }
): Promise<StoreTable> {
  await storeRepository.assertStoreMember(storeId, ownerId)
  const existing = await tableRepository.findTableById(tableId)
  if (!existing || existing.store_id !== storeId) {
    throw new AppError(404, 'Table not found', 'TABLE_NOT_FOUND')
  }
  if (patch.name !== undefined) {
    const others = (await tableRepository.listTablesByStore(storeId)).filter(
      (table) => table.id !== tableId
    )
    assertTableNamesAvailable([patch.name], others)
  }
  return tableRepository.updateTable(tableId, {
    ...(patch.name !== undefined ? { name: patch.name.trim() } : {}),
    ...(patch.sort_order !== undefined ? { sort_order: patch.sort_order } : {}),
    ...(patch.is_active !== undefined ? { is_active: patch.is_active } : {}),
  })
}

export async function deleteStoreTable(
  ownerId: string,
  storeId: number,
  tableId: number
): Promise<void> {
  await storeRepository.assertStoreMember(storeId, ownerId)
  const existing = await tableRepository.findTableById(tableId)
  if (!existing || existing.store_id !== storeId) {
    throw new AppError(404, 'Table not found', 'TABLE_NOT_FOUND')
  }
  const openOrder = await orderRepository.findOpenDineInOrder(storeId, tableId)
  if (openOrder) {
    throw new AppError(
      409,
      `Table "${existing.name}" has an open order. Finish or cancel that order first.`,
      'TABLE_HAS_OPEN_ORDER'
    )
  }
  await tableRepository.deleteTable(tableId)
}
