import type { Request, Response } from 'express'
import { asyncHandler } from '../../../shared/helpers/async-handler.js'
import { AppError } from '../../../shared/errors/app.error.js'
import * as orderRepository from '../repositories/order.repository.js'
import type { z } from 'zod'
import { publicOrderStatusQuerySchema } from '../../payments/validations/payment-config.validation.js'
import { orderWhatsAppConfirmSentAt } from '../../inbox-ai/lib/order-confirm-persist.js'

type PublicOrderStatusQuery = z.infer<typeof publicOrderStatusQuerySchema>

function snapshotName(snapshot: Record<string, unknown>, key: 'product' | 'variant'): string | null {
  const value = snapshot[key]
  if (!value || typeof value !== 'object') return null
  const name = (value as { name?: unknown }).name
  return typeof name === 'string' && name.trim() ? name : null
}

function snapshotNote(snapshot: Record<string, unknown>): string | null {
  const note = snapshot.customer_note
  return typeof note === 'string' && note.trim() ? note.trim() : null
}

function addressText(address: Record<string, unknown> | null, key: string): string | null {
  const value = address?.[key]
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export const getPublicOrderStatus = asyncHandler(async (req: Request, res: Response) => {
  if (!req.store) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }

  const orderId = Number(req.params.orderId)
  if (!Number.isFinite(orderId) || orderId <= 0) {
    throw new AppError(400, 'Invalid order id', 'VALIDATION_ERROR')
  }
  const { token } = req.validatedQuery as PublicOrderStatusQuery

  const order = await orderRepository.findOrderByIdAndCheckoutToken(orderId, token)
  if (!order || order.store_id !== req.store.id) {
    throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND')
  }

  const [items, payment] = await Promise.all([
    orderRepository.findOrderItemsByOrderIds([order.id]),
    orderRepository.findPaymentByOrderId(order.id),
  ])

  const shippingAddress =
    order.shipping_address && typeof order.shipping_address === 'object'
      ? (order.shipping_address as Record<string, unknown>)
      : null
  const tableNumber =
    typeof shippingAddress?.table_number === 'string' ? shippingAddress.table_number.trim() : ''

  res.status(200).json({
    success: true,
    data: {
      order_id: order.id,
      order_number: order.order_number,
      order_status: order.order_status,
      payment_status: order.payment_status,
      payment_method: payment?.provider ?? null,
      fulfillment_type: order.fulfillment_type ?? order.shipping_method ?? null,
      table_number: tableNumber || null,
      promised_by: order.promised_by ?? null,
      tracking_number: order.tracking_number ?? null,
      whatsapp_confirm_sent: Boolean(orderWhatsAppConfirmSentAt(order)),
      customer_name: addressText(shippingAddress, 'name'),
      customer_phone:
        addressText(shippingAddress, 'phone_number') ||
        addressText(shippingAddress, 'whatsapp_number'),
      currency: req.store.currency?.trim() || 'INR',
      subtotal: order.subtotal,
      discount_amount: order.discount_amount,
      shipping_fee: order.shipping_fee,
      tax_amount: order.tax_amount,
      total: order.total,
      items: items.map((item) => ({
        id: item.id,
        quantity: item.quantity,
        unit_price: item.unit_price,
        total_price: item.total_price,
        product_name: snapshotName(item.snapshot ?? {}, 'product') ?? 'Item',
        variant_name: snapshotName(item.snapshot ?? {}, 'variant'),
        customer_note: snapshotNote(item.snapshot ?? {}),
      })),
    },
  })
})
