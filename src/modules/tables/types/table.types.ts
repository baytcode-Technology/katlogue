export type StoreTable = {
  id: number
  store_id: number
  name: string
  sort_order: number
  is_active: boolean
  created_at: string
  updated_at: string
  open_order_id?: number | null
}
