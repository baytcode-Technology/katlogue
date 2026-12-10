import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as uploadCustomerPhotoService from '../services/upload-customer-photo.service.js'

export const uploadCustomerPhoto = asyncHandler(async (req: Request, res: Response) => {
  if (!req.store) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }

  if (!req.file) {
    throw new AppError(400, 'Photo is required', 'CUSTOMER_PHOTO_REQUIRED')
  }

  const url = await uploadCustomerPhotoService.uploadCustomerPhoto(req.store.id, {
    buffer: req.file.buffer,
    mimetype: req.file.mimetype,
  })

  res.status(201).json({
    success: true,
    data: { url },
  })
})
