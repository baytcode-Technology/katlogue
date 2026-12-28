import { randomBytes } from 'crypto'
import {
  appendOrderToCustomer,
  findCustomerById,
  findOrCreateByWhatsApp,
  resolveStorefrontCustomer,
} from '../../customers/repositories/customer.repository.js'
import { toOrderShippingSnapshot } from '../../customers/lib/shipping-addresses.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import {
  assertPaymentMethodEnabled,
  parseStoredPaymentConfig,
  toPublicPaymentMethods,
} from '../../payments/lib/payment-config.js'
import { assertPaymentProofUrlForStore } from '../../payments/lib/payment-proof-url.js'
import { assertCustomerPhotoUrlForStore } from '../../uploads/lib/customer-photo-url.js'
import { createRazorpayOrder } from '../../payments/services/razorpay.service.js'
import {
  adjustProductStock,
  findProductsByIds,
} from '../../products/repositories/product.repository.js'
import * as variantRepository from '../../products/repositories/product-variant.repository.js'
import type { Product } from '../../products/types/product.types.js'
import type { ProductVariant } from '../../products/types/product-variant.types.js'
import { variantSellingPrice } from '../../products/lib/variant-price.js'
import {
  effectiveProductStockQty,
  effectiveVariantStockQty,
  shouldDecrementProductStock,
  shouldDecrementVariantStock,
  shouldValidateProductStock,
  shouldValidateVariantStock,
} from '../../products/utils/product-inventory.js'
import { AppError } from '../../../shared/errors/app.error.js'
import {
  assertWithinMonthlyOrderLimit,
  hasPremiumAccess,
} from '../../../shared/lib/subscription.js'
import { normalizeWhatsAppNumber } from '../../../shared/utils/phone.js'
import {
  parseShopPolicies,
  resolvePromisedByDate,
} from '../../../shared/lib/shop-policies.js'
import { notifyNewOrder } from '../../notifications/services/send-store-notification.service.js'
import { emitToStore } from '../../../websocket/index.js'
import { SOCKET_EVENTS } from '../../../websocket/events.js'
import type { OptionalShippingAddress } from '../../../shared/validations/shipping-address.validation.js'
import type { StorefrontShippingAddress } from '../../../shared/validations/shipping-address.validation.js'
import * as orderRepository from '../repositories/order.repository.js'
import type {
  CreateOrderInput,
  CreateOrderResult,
  FulfillmentType,
  OrderItemInput,
} from '../types/order.types.js'
import {
  assertFulfillmentEnabled,
  assertLocalDeliveryDetails,
  assertPickupDetails,
  localDeliveryFee,
  localPromisedBy,
  readDineInTableNumber,
  resolveDineInTable,
} from './fulfillment.service.js'
import { appendItemsToOpenOrder } from './update-order-items.service.js'
import * as whatsappChatRepository from '../../whatsapp/repositories/whatsapp-chat.repository.js'
import * as instagramChatRepository from '../../instagram/repositories/instagram-chat.repository.js'
import { sendOrderPlacedChatConfirm } from '../../inbox-ai/services/send-order-placed-confirm.service.js'
import { maybeAutoSendStorefrontWhatsAppConfirm } from '../../inbox-ai/services/storefront-order-confirm.service.js'

async function resolveStoreConversation(
  storeId: number,
  conversationId: number
): Promise<boolean> {
  const wa = await whatsappChatRepository.findConversationById({
    storeId,
    conversationId,
  })
  if (wa) return true
  const ig = await instagramChatRepository.findConversationById({
    storeId,
    conversationId,
  })
  return Boolean(ig)
}

type LineItem = {
  input: OrderItemInput
  product: Product
  variant: ProductVariant | null
  unit_price: number
  line_total: number
}

function buildLineItems(
  items: OrderItemInput[],
  products: Product[],
  variantsByProduct: Map<number, ProductVariant[]>,
  variantById: Map<number, ProductVariant>,
  offline: boolean
): LineItem[] {
  const byId = new Map(products.map((p) => [p.id, p]))
  const lines: LineItem[] = []

  for (const item of items) {
    const product = byId.get(item.product_id)
    if (!product) {
      throw new AppError(400, `Product not found: ${item.product_id}`, 'INVALID_PRODUCT')
    }
    if (!product.is_active) {
      throw new AppError(400, `Product is not available: ${product.name}`, 'PRODUCT_INACTIVE')
    }

    const productVariants = variantsByProduct.get(product.id) ?? []
    let variant: ProductVariant | null = null

    if (productVariants.length > 0) {
      if (!item.variant_id) {
        throw new AppError(
          400,
          `Please select a variant for ${product.name}`,
          'VARIANT_REQUIRED'
        )
      }
      variant = variantById.get(item.variant_id) ?? null
      if (!variant || variant.product_id !== product.id) {
        throw new AppError(400, `Invalid variant for ${product.name}`, 'INVALID_VARIANT')
      }
      if (!variant.is_active) {
        throw new AppError(400, `Variant is not available: ${variant.name}`, 'VARIANT_INACTIVE')
      }
      if (
        !offline &&
        shouldValidateVariantStock(product, variant) &&
        effectiveVariantStockQty(product, variant) < item.quantity
      ) {
        throw new AppError(
          400,
          `Insufficient stock for ${product.name} (${variant.name})`,
          'INSUFFICIENT_STOCK'
        )
      }
    } else if (item.variant_id) {
      throw new AppError(400, `Product ${product.name} has no variants`, 'INVALID_VARIANT')
    } else if (
      !offline &&
      shouldValidateProductStock(product) &&
      effectiveProductStockQty(product) < item.quantity
    ) {
      throw new AppError(
        400,
        `Insufficient stock for ${product.name}`,
        'INSUFFICIENT_STOCK'
      )
    }

    const unit_price = variantSellingPrice(product.base_price, variant)

    lines.push({
      input: item,
      product,
      variant,
      unit_price,
      line_total: unit_price * item.quantity,
    })
  }

  return lines
}

function assertLineCustomerPhotos(
  storeId: number,
  line: LineItem,
  mode: 'storefront' | 'chat'
): void {
  const perUnit = line.product.customer_photo_count ?? 0
  if (perUnit <= 0) return

  if (mode === 'chat') {
    throw new AppError(
      400,
      `${line.product.name} must be ordered on the website so the photos can be added.`,
      'CUSTOMER_PHOTOS_REQUIRED'
    )
  }

  const needed = perUnit * line.input.quantity
  const urls = line.input.customer_photo_urls ?? []
  if (urls.length !== needed) {
    throw new AppError(
      400,
      `${line.product.name} needs ${needed} photo${needed === 1 ? '' : 's'}.`,
      'CUSTOMER_PHOTOS_REQUIRED'
    )
  }

  const seen = new Set<string>()
  for (const url of urls) {
    if (seen.has(url)) {
      throw new AppError(
        400,
        `Each photo for ${line.product.name} must be a different file.`,
        'CUSTOMER_PHOTOS_REQUIRED'
      )
    }
    seen.add(url)
    assertCustomerPhotoUrlForStore(url, storeId)
  }
}

function buildItemSnapshot(
  product: Product,
  variant: ProductVariant | null,
  item: { customer_photo_urls?: string[]; customer_note?: string }
): Record<string, unknown> {
  const perUnit = product.customer_photo_count ?? 0
  const note = item.customer_note?.trim() ?? ''
  return {
    product: {
      id: product.id,
      name: product.name,
      description: product.description,
      sku: product.sku,
      base_price: product.base_price,
      compare_at_price: product.compare_at_price,
      thumbnail_url: product.thumbnail_url,
    },
    variant: variant
      ? {
          id: variant.id,
          name: variant.name,
          options: variant.options,
          price: variant.price,
          price_delta: variant.price_delta,
          compare_at_price: variant.compare_at_price,
          sku: variant.sku,
          image_url: variant.image_url,
        }
      : null,
    ...(perUnit > 0 && item.customer_photo_urls?.length
      ? { customer_photos: item.customer_photo_urls }
      : {}),
    ...(perUnit > 0 && note ? { customer_note: note } : {}),
  }
}

function normalizeShippingAddress(
  raw: OptionalShippingAddress | undefined,
  whatsappNumber?: string
): Record<string, unknown> {
  const address: Record<string, unknown> = { ...(raw ?? {}) }

  if (!address.address && typeof address.region === 'string' && address.region.trim()) {
    address.address = address.region
  }

  if (whatsappNumber) {
    address.whatsapp_number = normalizeWhatsAppNumber(whatsappNumber)
  } else if (typeof address.whatsapp_number === 'string' && address.whatsapp_number.trim()) {
    address.whatsapp_number = normalizeWhatsAppNumber(address.whatsapp_number)
  }

  if (typeof address.phone_number === 'string' && address.phone_number.trim()) {
    address.phone_number = normalizeWhatsAppNumber(address.phone_number)
  }

  return address
}

async function decrementInventory(lines: LineItem[]): Promise<void> {
  for (const line of lines) {
    const delta = -line.input.quantity
    if (line.variant) {
      if (!shouldDecrementVariantStock(line.product, line.variant)) continue
      await variantRepository.adjustVariantStock(line.variant.id, delta)
    } else {
      if (!shouldDecrementProductStock(line.product)) continue
      await adjustProductStock(line.product.id, delta)
    }
  }
}

export async function createOrder(
  storeId: number,
  storeCurrency: string,
  input: CreateOrderInput
): Promise<CreateOrderResult> {
  const isStorefront = input.source === 'storefront'
  const whatsapp = input.whatsapp_number?.trim()
  let shippingAddress: Record<string, unknown>
  let customerId: number | null = null

  const fulfillmentType = input.fulfillment_type
  const storefrontMode = fulfillmentType === 'pickup' || fulfillmentType === 'local_delivery'
  // Counter pickups on POS are allowed without a name or phone.
  const pickupContactRequired = isStorefront || input.offline !== true

  const storeForFulfillment = fulfillmentType
    ? await storeRepository.findStoreById(storeId)
    : null
  if (fulfillmentType && !storeForFulfillment) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }
  const fulfillmentPolicies = storeForFulfillment
    ? parseShopPolicies(storeForFulfillment.shop_policies)
    : null

  if (isStorefront && !storefrontMode) {
    const storefrontShipping = input.shipping_address as StorefrontShippingAddress
    const phone = storefrontShipping.phone_number?.trim() || ''

    if (!phone) {
      throw new AppError(400, 'Phone number is required', 'PHONE_REQUIRED')
    }

    const customer = await resolveStorefrontCustomer({
      storeId,
      phone,
      shippingAddress: storefrontShipping,
      name: storefrontShipping.name,
    })
    customerId = customer.id
    shippingAddress = toOrderShippingSnapshot(storefrontShipping, customer.whatsapp_number)
  } else if (isStorefront && storefrontMode) {
    shippingAddress = normalizeShippingAddress(input.shipping_address, whatsapp)
    const phone =
      (typeof shippingAddress.whatsapp_number === 'string' && shippingAddress.whatsapp_number) ||
      (typeof shippingAddress.phone_number === 'string' && shippingAddress.phone_number) ||
      ''
    if (!phone) {
      throw new AppError(400, 'Phone number is required', 'PHONE_REQUIRED')
    }
    if (fulfillmentType && fulfillmentPolicies) {
      assertFulfillmentEnabled(fulfillmentPolicies, fulfillmentType, input.source)
      if (fulfillmentType === 'pickup') {
        assertPickupDetails(shippingAddress, input.name, phone)
      }
      if (fulfillmentType === 'local_delivery') {
        assertLocalDeliveryDetails(fulfillmentPolicies, shippingAddress)
      }
    }
    const customer = await findOrCreateByWhatsApp(storeId, phone, {
      name: typeof shippingAddress.name === 'string' ? shippingAddress.name : input.name,
      email: input.email,
    })
    customerId = customer.id
    shippingAddress.whatsapp_number = customer.whatsapp_number
    shippingAddress.phone_number = phone
  } else {
    shippingAddress = normalizeShippingAddress(input.shipping_address, whatsapp)

    if (input.customer_id) {
      const customer = await findCustomerById(input.customer_id, storeId)
      if (!customer) {
        throw new AppError(404, 'Customer not found', 'CUSTOMER_NOT_FOUND')
      }
      customerId = customer.id
      if (!whatsapp && customer.whatsapp_number && !customer.whatsapp_number.startsWith('offline-')) {
        shippingAddress.whatsapp_number = customer.whatsapp_number
      }
      if (!input.name && customer.name) {
        shippingAddress.name = customer.name
      }
    } else if (whatsapp) {
      if (fulfillmentType && fulfillmentPolicies) {
        assertFulfillmentEnabled(fulfillmentPolicies, fulfillmentType, input.source)
        if (fulfillmentType === 'dine_in') {
          await resolveDineInTable(
            storeId,
            input.table_id,
            readDineInTableNumber(shippingAddress, input.table_number)
          )
        }
        if (fulfillmentType === 'pickup' && pickupContactRequired) {
          assertPickupDetails(shippingAddress, input.name, whatsapp)
        }
        if (fulfillmentType === 'local_delivery') {
          assertLocalDeliveryDetails(fulfillmentPolicies, shippingAddress)
        }
      }
      const customer = await findOrCreateByWhatsApp(storeId, whatsapp, {
        name: input.shipping_address?.name ?? input.name,
        email: input.email,
        address: shippingAddress,
      })
      customerId = customer.id
    } else if (fulfillmentType && fulfillmentPolicies) {
      assertFulfillmentEnabled(fulfillmentPolicies, fulfillmentType, input.source)
      if (fulfillmentType === 'dine_in') {
        await resolveDineInTable(
          storeId,
          input.table_id,
          readDineInTableNumber(shippingAddress, input.table_number)
        )
      }
      if (fulfillmentType === 'pickup' && pickupContactRequired) {
        assertPickupDetails(shippingAddress, input.name, whatsapp)
      }
      if (fulfillmentType === 'local_delivery') {
        assertLocalDeliveryDetails(fulfillmentPolicies, shippingAddress)
      }
    }
  }

  const productIds = [...new Set(input.items.map((i) => i.product_id))]
  const products = await findProductsByIds(storeId, productIds)

  if (products.length !== productIds.length) {
    throw new AppError(400, 'One or more products are invalid for this store', 'INVALID_PRODUCT')
  }

  const variantsByProduct = await variantRepository.findVariantsByProductIds(productIds)
  const variantIds = input.items
    .map((i) => i.variant_id)
    .filter((id): id is number => id !== undefined)

  const variantById = new Map<number, ProductVariant>()
  for (const id of variantIds) {
    const variant = await variantRepository.findVariantById(id)
    if (!variant) {
      throw new AppError(400, `Variant not found: ${id}`, 'INVALID_VARIANT')
    }
    const product = products.find((p) => p.id === variant.product_id)
    if (!product || product.store_id !== storeId) {
      throw new AppError(400, 'Variant does not belong to this store', 'INVALID_VARIANT')
    }
    variantById.set(id, variant)
  }

  const offline = input.offline === true
  const lines = buildLineItems(
    input.items,
    products,
    variantsByProduct,
    variantById,
    offline
  )
  const photoMode =
    input.source === 'storefront' ? 'storefront' : input.chat_checkout ? 'chat' : null
  if (photoMode) {
    for (const line of lines) {
      assertLineCustomerPhotos(storeId, line, photoMode)
    }
  }
  const subtotal = lines.reduce((sum, line) => sum + line.line_total, 0)

  const store = await storeRepository.findStoreById(storeId)
  if (!store) {
    throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  }

  if (!hasPremiumAccess(store)) {
    const monthlyOrders = await orderRepository.countOrdersInCurrentMonth(storeId)
    assertWithinMonthlyOrderLimit(monthlyOrders)
  }

  const storedPaymentConfig = parseStoredPaymentConfig(store.payment_config)
  if (input.source === 'storefront' || !input.offline) {
    assertPaymentMethodEnabled(storedPaymentConfig, input.payment_method)
  }

  const isCod = input.payment_method === 'cod'
  const isUpi = input.payment_method === 'upi'
  const paymentProvider = isCod ? 'manual' : isUpi ? 'upi_manual' : 'razorpay'
  // orders.payment_status uses order_payment_status (has confirming); payments.status uses payment_status (pending|paid|failed|refunded).
  const paymentRowStatus = 'pending'
  const orderStatus = isCod ? 'confirmed' : 'pending'
  const orderPaymentStatus = isUpi ? 'confirming' : 'pending'

  if (isUpi && isStorefront) {
    assertPaymentProofUrlForStore(String(input.payment_proof_url ?? ''), storeId)
  }

  const checkoutToken = randomBytes(24).toString('hex')
  const orderNumber = await orderRepository.allocateOrderNumber(storeId)
  const shopPolicies = parseShopPolicies(store.shop_policies)
  let resolvedTableId: number | null = null
  if (fulfillmentType) {
    assertFulfillmentEnabled(shopPolicies, fulfillmentType, input.source)
    if (fulfillmentType === 'dine_in') {
      const resolved = await resolveDineInTable(
        storeId,
        input.table_id,
        readDineInTableNumber(shippingAddress, input.table_number)
      )
      resolvedTableId = resolved.tableId
      if (resolved.tableNumber) {
        shippingAddress.table_number = resolved.tableNumber
      } else {
        delete shippingAddress.table_number
      }
      const openOrder = resolvedTableId
        ? await orderRepository.findOpenDineInOrder(storeId, resolvedTableId)
        : resolved.tableNumber
          ? await orderRepository.findOpenDineInOrderByTableNumber(storeId, resolved.tableNumber)
          : null
      if (openOrder) {
        return appendItemsToOpenOrder({
          store,
          order: openOrder,
          items: input.items,
          offline,
        })
      }
    }
    if (fulfillmentType === 'pickup' && pickupContactRequired) {
      assertPickupDetails(shippingAddress, input.name, whatsapp)
    }
    if (fulfillmentType === 'local_delivery') {
      assertLocalDeliveryDetails(shopPolicies, shippingAddress)
    }
  }

  const shippingFee =
    fulfillmentType === 'local_delivery' ? localDeliveryFee(shopPolicies, subtotal) : 0
  const orderTotal = subtotal + shippingFee
  const promisedBy =
    fulfillmentType === 'local_delivery'
      ? localPromisedBy(shopPolicies)
      : fulfillmentType === 'pickup' || fulfillmentType === 'dine_in'
        ? null
        : resolvePromisedByDate({
            shopDefaultDays: shopPolicies.default_delivery_business_days,
            productDays: lines.map((line) => line.product.delivery_business_days),
          })

  let conversationId = input.conversation_id ?? null
  if (conversationId) {
    const linked = await resolveStoreConversation(storeId, conversationId)
    if (!linked) conversationId = null
  }

  const order = await orderRepository.insertOrder({
    store_id: storeId,
    customer_id: customerId,
    conversation_id: conversationId,
    order_number: orderNumber,
    order_status: orderStatus,
    payment_status: orderPaymentStatus,
    fulfillment_status: 'unfulfilled',
    source: input.source ?? 'storefront',
    subtotal,
    discount_amount: 0,
    shipping_fee: shippingFee,
    tax_amount: 0,
    total: orderTotal,
    shipping_address: shippingAddress,
    notes: input.notes ?? null,
    checkout_token: checkoutToken,
    promised_by: promisedBy,
    ...(fulfillmentType
      ? {
          fulfillment_type: fulfillmentType,
          table_id: fulfillmentType === 'dine_in' ? resolvedTableId : null,
          shipping_method: fulfillmentType,
        }
      : {}),
  })

  try {
    const orderItems = await orderRepository.insertOrderItems(
      lines.map((line) => ({
        order_id: order.id,
        product_id: line.product.id,
        variant_id: line.variant?.id ?? null,
        quantity: line.input.quantity,
        unit_price: line.unit_price,
        snapshot: buildItemSnapshot(line.product, line.variant, line.input),
      }))
    )

    let payment = await orderRepository.insertPayment({
      order_id: order.id,
      store_id: storeId,
      provider: paymentProvider,
      amount: orderTotal,
      currency: storeCurrency,
      status: paymentRowStatus,
      payment_proof_url: isUpi ? input.payment_proof_url ?? null : null,
    })

    await decrementInventory(lines)

    const result: CreateOrderResult = {
      order,
      items: orderItems,
      payment,
      customer_id: customerId,
      payment_method: input.payment_method,
      checkout_token: checkoutToken,
    }

    if (input.payment_method === 'razorpay') {
      const razorpayOrder = await createRazorpayOrder({
        storedConfig: storedPaymentConfig,
        amount: orderTotal,
        currency: storeCurrency,
        receipt: orderNumber,
        notes: {
          store_id: String(storeId),
          order_id: String(order.id),
          payment_id: String(payment.id),
        },
      })
      payment = await orderRepository.updatePayment(payment.id, {
        provider_order_id: razorpayOrder.order_id,
      })
      result.payment = payment
      result.razorpay = razorpayOrder
    }

    if (isUpi) {
      const publicMethods = toPublicPaymentMethods(storedPaymentConfig)
      result.upi = {
        vpa: publicMethods.upi.vpa ?? '',
        qr_image_url: publicMethods.upi.qr_image_url,
        display_name: publicMethods.upi.display_name,
        amount: orderTotal,
        currency: storeCurrency,
        reference: orderNumber,
      }
    }

    const item_quantity = orderItems.reduce((sum, item) => sum + item.quantity, 0)

    const orderSource = input.source ?? 'storefront'
    emitToStore(storeId, SOCKET_EVENTS.ORDER_NEW, {
      storeId,
      order: {
        id: order.id,
        order_number: order.order_number,
        total: order.total,
        currency: storeCurrency,
        source: orderSource,
        store_slug: store.slug,
        item_quantity,
      },
    })

    void notifyNewOrder({
      storeId,
      storeSlug: store.slug,
      orderId: order.id,
      orderNumber: order.order_number,
      total: order.total,
      currency: storeCurrency,
      source: orderSource,
    }).catch((err) => {
      console.error('[notifications] order push failed', err)
    })

    if (conversationId) {
      try {
        await sendOrderPlacedChatConfirm({
          store,
          order,
          items: orderItems,
          conversationId,
        })
      } catch (err) {
        console.error('[inbox-ai] order confirm failed', err)
      }
    } else if (isStorefront && input.payment_method !== 'razorpay') {
      try {
        await maybeAutoSendStorefrontWhatsAppConfirm({
          store,
          order,
          items: orderItems,
        })
      } catch (err) {
        console.error('[inbox-ai] storefront WhatsApp confirm failed', err)
      }
    }

    if (isStorefront && customerId) {
      await appendOrderToCustomer(customerId, storeId, order.id, order.total)
    }

    await storeRepository.incrementOrderCount(storeId)

    return result
  } catch (err) {
    await orderRepository.deleteOrder(order.id)
    throw err
  }
}
