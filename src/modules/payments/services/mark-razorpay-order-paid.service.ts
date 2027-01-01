import * as orderRepository from '../../orders/repositories/order.repository.js'
import { holdStockAgain } from '../../orders/services/order-stock.service.js'
import { notifyLatePayment } from '../../notifications/services/send-store-notification.service.js'
import type { Order, Payment } from '../../orders/types/order.types.js'

export async function markRazorpayOrderPaid(input: {
  payment: Payment
  providerPaymentId: string
  paidAt?: string
}): Promise<{ order: Order; payment: Payment }> {
  const paidAt = input.paidAt ?? new Date().toISOString()

  if (input.payment.status === 'paid' && input.payment.provider_payment_id) {
    const order = await orderRepository.findOrderById(input.payment.order_id)
    if (!order) {
      throw new Error('Order not found after paid payment')
    }
    // Otherwise the server stopped between the two updates below: finish the order now.
    if (order.payment_status !== 'pending') return { order, payment: input.payment }
  }

  const payment = await orderRepository.updatePayment(input.payment.id, {
    status: 'paid',
    provider_payment_id: input.providerPaymentId,
    paid_at: paidAt,
  })

  const order = await orderRepository.updateOrder(input.payment.order_id, {
    payment_status: 'paid',
    order_status: 'confirmed',
  })

  const stock = await holdStockAgain(order)
  if (stock !== 'not_needed') {
    void notifyLatePayment({
      storeId: order.store_id,
      orderId: order.id,
      orderNumber: order.order_number,
      short: stock === 'short',
    }).catch((err) => {
      console.error('[notifications] late payment push failed', err)
    })
  }

  return { order, payment }
}
