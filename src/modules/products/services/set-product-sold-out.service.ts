import * as productRepository from '../repositories/product.repository.js'
import * as variantRepository from '../repositories/product-variant.repository.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { summarizeVariants } from './list-products.service.js'
import type { ProductListItem } from '../types/product.types.js'

export async function setProductSoldOut(
  ownerId: string,
  productId: number,
  sold: boolean,
): Promise<ProductListItem> {
  const product = await productRepository.findProductById(productId)
  if (!product) {
    throw new AppError(404, 'Product not found', 'PRODUCT_NOT_FOUND')
  }

  await productRepository.assertStoreOwner(product.store_id, ownerId)
  const variants = await variantRepository.findVariantsByProductId(productId)

  if (variants.length > 0) {
    await variantRepository.updateVariantsByProductId(productId, { mark_as_sold: sold })
    const updatedVariants = await variantRepository.findVariantsByProductId(productId)
    return {
      ...product,
      variant_summary: summarizeVariants(updatedVariants),
    }
  }

  const updated = await productRepository.updateProduct(productId, {
    mark_as_sold: sold,
    ...(sold ? { mark_as_non_inventory: false } : {}),
  })

  return {
    ...updated,
    variant_summary: null,
  }
}
