import { supabaseAdmin } from '../../../config/supabase.js'
import { AppError } from '../../../shared/errors/app.error.js'
import type { StoreTable } from '../types/table.types.js'

export async function listTablesByStore(storeId: number): Promise<StoreTable[]> {
  const { data, error } = await supabaseAdmin
    .from('store_tables')
    .select('*')
    .eq('store_id', storeId)
    .order('sort_order', { ascending: true })
    .order('id', { ascending: true })

  if (error) {
    throw new AppError(400, error.message, 'TABLE_LIST_FAILED')
  }

  return (data ?? []) as StoreTable[]
}

export async function findTableById(tableId: number): Promise<StoreTable | null> {
  const { data, error } = await supabaseAdmin
    .from('store_tables')
    .select('*')
    .eq('id', tableId)
    .maybeSingle()

  if (error) {
    throw new AppError(400, error.message, 'TABLE_LOOKUP_FAILED')
  }

  return (data as StoreTable | null) ?? null
}

/** Inserts every row in one statement, so either all tables are added or none. */
export async function insertTables(
  rows: Array<{ store_id: number; name: string; sort_order: number }>
): Promise<StoreTable[]> {
  const { data, error } = await supabaseAdmin
    .from('store_tables')
    .insert(rows)
    .select()
    .order('sort_order', { ascending: true })

  if (error) {
    if (error.code === '23505') {
      throw new AppError(409, 'A table with this name already exists', 'TABLE_EXISTS')
    }
    throw new AppError(400, error.message, 'TABLE_CREATE_FAILED')
  }

  return (data ?? []) as StoreTable[]
}

export async function deleteTable(tableId: number): Promise<void> {
  const { error } = await supabaseAdmin.from('store_tables').delete().eq('id', tableId)
  if (error) {
    throw new AppError(400, error.message, 'TABLE_DELETE_FAILED')
  }
}

export async function updateTable(
  tableId: number,
  patch: Partial<Pick<StoreTable, 'name' | 'sort_order' | 'is_active'>>
): Promise<StoreTable> {
  const { data, error } = await supabaseAdmin
    .from('store_tables')
    .update({ ...patch, updated_at: new Date().toISOString() })
    .eq('id', tableId)
    .select()
    .single()

  if (error) {
    if (error.message.includes('store_tables_store_name_unique') || error.code === '23505') {
      throw new AppError(409, 'A table with this name already exists', 'TABLE_EXISTS')
    }
    throw new AppError(400, error.message, 'TABLE_UPDATE_FAILED')
  }

  return data as StoreTable
}
