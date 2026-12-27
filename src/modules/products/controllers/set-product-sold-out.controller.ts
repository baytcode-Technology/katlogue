import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as setProductSoldOutService from '../services/set-product-sold-out.service.js'
import type { ProductIdParam } from '../validations/product.validation.js'

export const setProductSoldOut = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) {
    throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  }

  const { productId } = req.params as unknown as ProductIdParam
  const sold = Boolean((req.body as { sold?: boolean }).sold)
  const product = await setProductSoldOutService.setProductSoldOut(
    req.authUser.id,
    productId,
    sold,
  )

  res.status(200).json({
    success: true,
    message: sold ? 'Product marked sold out' : 'Product marked available',
    data: product,
  })
})
