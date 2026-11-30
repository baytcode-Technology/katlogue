import { parseShopPolicies } from '../../../shared/lib/shop-policies.js'
import * as storeStaffRepository from '../repositories/store-staff.repository.js'
import * as storeRepository from '../repositories/store.repository.js'
import type { Store, UpdateStoreInput } from '../types/store.types.js'

export async function updateMyStore(
  ownerId: string,
  storeId: number,
  input: UpdateStoreInput
): Promise<Store> {
  const store = await storeStaffRepository.resolveOwnedStore(ownerId, storeId)
  await storeRepository.assertStoreOwner(store.id, ownerId)
  const patch: UpdateStoreInput = { ...input }
  if (input.shop_policies) {
    const overlay = Object.fromEntries(
      Object.entries(input.shop_policies).filter(([, value]) => value !== undefined),
    )
    patch.shop_policies = parseShopPolicies({
      ...parseShopPolicies(store.shop_policies),
      ...overlay,
    })
  }
  return storeRepository.updateStore(store.id, patch)
}
