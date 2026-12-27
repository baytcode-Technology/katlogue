import {
  adjustProductStock,
  findProductsByIds,
} from '../../products/repositories/product.repository.js'
import * as variantRepository from '../../products/repositories/product-variant.repository.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import {
  shouldDecrementProductStock,
  shouldDecrementVariantStock,
} from '../../products/utils/product-inventory.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import type { Store } from '../../stores/types/store.types.js'
import { AppError } from '../../../shared/errors/app.error.js'
import { parseShopPolicies } from '../../../shared/lib/shop-policies.js'
import * as orderRepository from '../repositories/order.repository.js'
import type { Order, OrderItem, OrderItemInput } from '../types/order.types.js'
import {
  assertFulfillmentEnabled,
  assertLocalDeliveryDetails,
  assertPickupDetails,
  localDeliveryFee,
  readDineInTableNumber,
  resolveDineInTable,
} from './fulfillment.service.js'
import type { CreateOrderResult } from '../types/order.types.js'
import type { FulfillmentType } from '../types/order.types.js'

type BuiltLine = {
  product: Product
  variant: ProductVariant | null
  quantity: number
  unit_price: number
  line_total: number
  input: OrderItemInput
}

async function buildLines(
  storeId: number,
  items: OrderItemInput[],
  offline: boolean
): Promise<BuiltLine[]> {
  const productIds = [...new Set(items.map((item) => item.product_id))]
  const products = await findProductsByIds(storeId, productIds)
  if (products.length !== productIds.length) {
    throw new AppError(400, 'One or more products are invalid for this store', 'INVALID_PRODUCT')
  }
  const variantsByProduct = await variantRepository.findVariantsByProductIds(productIds)
  const byId = new Map(products.map((product) => [product.id, product]))
  const lines: BuiltLine[] = []

  for (const item of items) {
    const product = byId.get(item.product_id)
    if (!product || !product.is_active) {
      throw new AppError(400, `Product is not available: ${item.product_id}`, 'PRODUCT_INACTIVE')
    }
    const productVariants = variantsByProduct.get(product.id) ?? []
    let variant: ProductVariant | null = null
    if (productVariants.length > 0) {
      if (!item.variant_id) {
        throw new AppError(400, `Please select a variant for ${product.name}`, 'VARIANT_REQUIRED')
      }
      variant = await variantRepository.findVariantById(item.variant_id)
      if (!variant || variant.product_id !== product.id || !variant.is_active) {
        throw new AppError(400, `Invalid variant for ${product.name}`, 'INVALID_VARIANT')
      }
    } else if (item.variant_id) {
      throw new AppError(400, `Product ${product.name} has no variants`, 'INVALID_VARIANT')
    }
    if (!offline) {
      // Stock is checked on replace against the restored quantity later for storefront orders.
    }
    const unit_price = variantSellingPrice(product.base_price, variant)
    lines.push({
      product,
      variant,
      quantity: item.quantity,
      unit_price,
      line_total: unit_price * item.quantity,
      input: item,
    })
  }
  return lines
}

function snapshot(line: BuiltLine): Record<string, unknown> {
  return {
    product: {
      id: line.product.id,
      name: line.product.name,
      description: line.product.description,
      sku: line.product.sku,
      base_price: line.product.base_price,
      compare_at_price: line.product.compare_at_price,
      thumbnail_url: line.product.thumbnail_url,
    },
    variant: line.variant
      ? {
          id: line.variant.id,
          name: line.variant.name,
          options: line.variant.options,
          price: line.variant.price,
          price_delta: line.variant.price_delta,
          compare_at_price: line.variant.compare_at_price,
          sku: line.variant.sku,
          image_url: line.variant.image_url,
        }
      : null,
  }
}

async function adjustLineStock(line: { product: Product; variant: ProductVariant | null; quantity: number }, deltaSign: 1 | -1) {
  const delta = deltaSign * line.quantity
  if (line.variant) {
    if (!shouldDecrementVariantStock(line.product, line.variant)) return
    await variantRepository.adjustVariantStock(line.variant.id, delta)
    return
  }
  if (!shouldDecrementProductStock(line.product)) return
  await adjustProductStock(line.product.id, delta)
}

async function restoreItems(storeId: number, items: OrderItem[]) {
  for (const item of items) {
    const products = await findProductsByIds(storeId, [item.product_id])
    const product = products[0]
    if (!product) continue
    const variant = item.variant_id ? await variantRepository.findVariantById(item.variant_id) : null
    await adjustLineStock({ product, variant, quantity: item.quantity }, 1)
  }
}

async function decrementLines(lines: BuiltLine[]) {
  for (const line of lines) {
    await adjustLineStock(line, -1)
  }
}

function lineKey(productId: number, variantId: number | null) {
  return `${productId}:${variantId ?? 'base'}`
}

export async function appendItemsToOpenOrder(input: {
  store: Store
  order: Order
  items: OrderItemInput[]
  offline: boolean
}): Promise<CreateOrderResult> {
  const existingItems = await orderRepository.findOrderItemsByOrderIds([input.order.id])
  const merged = new Map<string, OrderItemInput>()
  for (const item of existingItems) {
    merged.set(lineKey(item.product_id, item.variant_id), {
      product_id: item.product_id,
      quantity: item.quantity,
      ...(item.variant_id ? { variant_id: item.variant_id } : {}),
    })
  }
  for (const item of input.items) {
    const key = lineKey(item.product_id, item.variant_id ?? null)
    const current = merged.get(key)
    merged.set(key, {
      product_id: item.product_id,
      quantity: (current?.quantity ?? 0) + item.quantity,
      ...(item.variant_id ? { variant_id: item.variant_id } : {}),
    })
  }

  const updated = await replaceOrderItems({
    ownerId: null,
    store: input.store,
    order: input.order,
    items: [...merged.values()],
    offline: input.offline,
  })

  const payment = await orderRepository.findPaymentByOrderId(input.order.id)
  return {
    order: updated.order,
    items: updated.items,
    payment: payment!,
    customer_id: updated.order.customer_id,
    payment_method: 'cod',
    checkout_token: updated.order.checkout_token,
  }
}

export async function replaceOrderItems(input: {
  ownerId: string | null
  store: Store
  order: Order
  items: OrderItemInput[]
  offline: boolean
  fulfillment_type?: FulfillmentType | null
  table_id?: number | null
  table_number?: string
  shipping_address?: Record<string, unknown>
}): Promise<{ order: Order; items: OrderItem[] }> {
  if (input.order.order_status === 'completed' || input.order.order_status === 'cancelled') {
    throw new AppError(400, 'Completed or cancelled orders cannot be edited', 'ORDER_LOCKED')
  }
  if (input.items.length === 0) {
    throw new AppError(400, 'At least one item is required', 'ITEMS_REQUIRED')
  }

  const policies = parseShopPolicies(input.store.shop_policies)
  const nextType = input.fulfillment_type === undefined ? input.order.fulfillment_type : input.fulfillment_type
  if (nextType) {
    assertFulfillmentEnabled(policies, nextType, input.order.source)
  }
  let nextTableId = input.table_id === undefined ? input.order.table_id : input.table_id
  let nextAddress = {
    ...(input.shipping_address ?? (input.order.shipping_address as Record<string, unknown>)),
  }
  if (nextType === 'dine_in') {
    const resolved = await resolveDineInTable(
      input.store.id,
      nextTableId ?? undefined,
      readDineInTableNumber(nextAddress, input.table_number)
    )
    nextTableId = resolved.tableId
    nextAddress = { ...nextAddress }
    if (resolved.tableNumber) {
      nextAddress.table_number = resolved.tableNumber
    } else {
      delete nextAddress.table_number
    }
  }
  if (nextType === 'pickup' && input.order.source !== 'offline') {
    assertPickupDetails(nextAddress)
  }
  if (nextType === 'local_delivery') {
    assertLocalDeliveryDetails(policies, nextAddress)
  }

  const oldItems = await orderRepository.findOrderItemsByOrderIds([input.order.id])
  const lines = await buildLines(input.store.id, input.items, input.offline)
  await restoreItems(input.store.id, oldItems)
  await orderRepository.deleteOrderItems(input.order.id)
  const items = await orderRepository.insertOrderItems(
    lines.map((line) => ({
      order_id: input.order.id,
      product_id: line.product.id,
      variant_id: line.variant?.id ?? null,
      quantity: line.quantity,
      unit_price: line.unit_price,
      snapshot: snapshot(line),
    }))
  )
  await decrementLines(lines)

  const subtotal = lines.reduce((sum, line) => sum + line.line_total, 0)
  const shippingFee = nextType === 'local_delivery' ? localDeliveryFee(policies, subtotal) : Number(input.order.shipping_fee) || 0
  const total = subtotal + (nextType === 'local_delivery' ? shippingFee : Number(input.order.shipping_fee) || 0)
  const paidAndHigher = input.order.payment_status === 'paid' && total > Number(input.order.total)

  const order = await orderRepository.updateOrder(input.order.id, {
    subtotal,
    shipping_fee: nextType === 'local_delivery' ? shippingFee : input.order.shipping_fee,
    total,
    shipping_address: nextAddress,
    ...(nextType || input.order.fulfillment_type
      ? {
          fulfillment_type: nextType,
          table_id: nextType === 'dine_in' ? nextTableId : null,
        }
      : {}),
    ...(paidAndHigher ? { payment_status: 'pending' as const } : {}),
  })

  const payment = await orderRepository.findPaymentByOrderId(input.order.id)
  if (payment) {
    await orderRepository.updatePayment(payment.id, {
      amount: total,
      ...(paidAndHigher ? { status: 'pending' } : {}),
    })
  }

  return { order, items }
}

export async function updateMerchantOrderItems(
  ownerId: string,
  storeId: number,
  orderId: number,
  input: {
    items: OrderItemInput[]
    fulfillment_type?: FulfillmentType | null
    table_id?: number | null
    table_number?: string
    shipping_address?: Record<string, unknown>
  }
) {
  await storeRepository.assertStoreMember(storeId, ownerId)
  const store = await storeRepository.findStoreById(storeId)
  if (!store) throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  const order = await orderRepository.findOrderById(orderId)
  if (!order || order.store_id !== storeId) {
    throw new AppError(404, 'Order not found', 'ORDER_NOT_FOUND')
  }
  return replaceOrderItems({
    ownerId,
    store,
    order,
    items: input.items,
    offline: order.source === 'offline',
    fulfillment_type: input.fulfillment_type,
    table_id: input.table_id,
    table_number: input.table_number,
    shipping_address: input.shipping_address,
  })
}
