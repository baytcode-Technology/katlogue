import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { sendWhatsAppMarketingTemplates } from '../services/send-marketing-templates.service.js'

export const sendMarketing = asyncHandler(async (req: Request, res: Response) => {
  if (!req.authUser) throw new AppError(401, 'Unauthorized', 'UNAUTHORIZED')

  const body = req.body as {
    store_id: number
    templateName: string
    languageCode?: string
    customer_ids?: number[]
  }

  const data = await sendWhatsAppMarketingTemplates({
    ownerId: req.authUser.id,
    storeId: body.store_id,
    templateName: body.templateName,
    languageCode: body.languageCode,
    customerIds: body.customer_ids,
  })

  res.status(200).json({
    success: true,
    message: 'Marketing templates sent',
    data,
  })
})
