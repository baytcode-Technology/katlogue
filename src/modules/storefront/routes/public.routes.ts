import { Router, type Request } from 'express'
import { resolveStoreFromHost } from '../../../shared/middleware/resolve-store.middleware.js'
import { getPublicStore } from '../controllers/public-store.controller.js'
import { getPublicCategories } from '../controllers/public-categories.controller.js'
import { getPublicProducts } from '../controllers/public-products.controller.js'
import { getCatalog } from '../controllers/public-catalog.controller.js'
import { validateBody, validateQuery } from '../../../shared/middleware/validate.middleware.js'
import { catalogQuerySchema } from '../validations/catalog.validation.js'
import { createOrder } from '../../orders/controllers/create-order.controller.js'
import { getPublicOrderStatus } from '../../orders/controllers/get-public-order-status.controller.js'
import { storefrontCreateOrderSchema } from '../../orders/validations/storefront-order.validation.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { publicOrderStatusQuerySchema } from '../../payments/validations/payment-config.validation.js'
import { verifyRazorpayPaymentBodySchema } from '../../payments/validations/verify-razorpay-payment.validation.js'
import { customerPhotoUpload, paymentProofUpload } from '../../../shared/middleware/upload.middleware.js'
import { uploadCustomerPhoto } from '../../uploads/controllers/upload-customer-photo.controller.js'
import { uploadPaymentProof } from '../../uploads/controllers/upload-payment-proof.controller.js'
import { verifyRazorpayPayment } from '../../orders/controllers/verify-razorpay-payment.controller.js'
import { rateLimit, visitorAddress } from '../../../shared/middleware/rate-limit.middleware.js'
import { phoneTail } from '../../../shared/utils/phone.js'
import { resolvePublicHost } from '../controllers/resolve-host.controller.js'

const router = Router()

const shopAndAddress = (req: Request) => {
  const address = visitorAddress(req)
  return address && `${req.store?.id}|${address}`
}
const shopAndPhone = (req: Request) =>
  `${req.store?.id}|${phoneTail(String(req.body.shipping_address?.phone_number ?? ''))}`

const ORDER_MESSAGE = 'Too many orders in a short time. Please wait a few minutes and try again.'
const orderLimits = [
  rateLimit({ name: 'orders by address', max: 40, minutes: 10, key: shopAndAddress, message: ORDER_MESSAGE }),
  rateLimit({ name: 'orders by phone', max: 15, minutes: 10, key: shopAndPhone, message: ORDER_MESSAGE }),
]
const proofLimit = rateLimit({ name: 'payment screenshots', max: 40, minutes: 10, key: shopAndAddress })
// One framed order can need dozens of photos.
const photoLimit = rateLimit({ name: 'customer photos', max: 300, minutes: 10, key: shopAndAddress })

router.get('/resolve-host', resolvePublicHost)
router.use(resolveStoreFromHost)

router.get('/store', getPublicStore)
router.get('/catalog', validateQuery(catalogQuerySchema), getCatalog)
router.get('/categories', getPublicCategories)
router.get('/products', getPublicProducts)
/**
 * Retired: a phone number is not proof of identity, so this must never return customer data.
 * Kept as a fixed JSON 404 because deployed storefronts treat that as "new customer".
 */
router.get('/customers/by-phone', (_req, _res, next) => {
  next(new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND'))
})
router.post('/orders', validateBody(storefrontCreateOrderSchema), ...orderLimits, createOrder)
router.post(
  '/uploads/payment-proof',
  proofLimit,
  paymentProofUpload,
  uploadPaymentProof
)
router.post(
  '/uploads/customer-photo',
  photoLimit,
  customerPhotoUpload,
  uploadCustomerPhoto
)
router.get(
  '/orders/:orderId/status',
  validateQuery(publicOrderStatusQuerySchema),
  getPublicOrderStatus
)
router.post(
  '/orders/:orderId/verify-payment',
  validateBody(verifyRazorpayPaymentBodySchema),
  verifyRazorpayPayment
)

export default router
