import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as updateOrderItemsService from '../services/update-order-items.service.js'
import type { OrderIdParam, UpdateOrderItemsBody } from '../validations/update-order.validation.js'

export const updateOrderItems = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) {
    throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')
  }

  const body = req.body as UpdateOrderItemsBody
  const { orderId } = req.params as unknown as OrderIdParam
  const result = await updateOrderItemsService.updateMerchantOrderItems(
    req.authUser.id,
    body.store_id,
    orderId,
    {
      items: body.items,
      fulfillment_type: body.fulfillment_type,
      table_id: body.table_id,
      table_number: body.table_number,
      shipping_address: body.shipping_address,
    }
  )

  res.status(200).json({
    success: true,
    message: 'Order items updated successfully',
    data: result,
  })
})
