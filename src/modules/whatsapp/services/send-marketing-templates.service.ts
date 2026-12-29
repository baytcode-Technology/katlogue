import { AppError } from '../../../shared/errors/app.error.js'
import { assertMarketingAccess, assertPremiumAccess } from '../../../shared/lib/subscription.js'
import { areSilverGoldPlansReady } from '../../../shared/lib/plan-rollout.js'
import { isPlaceholderNumber } from '../../../shared/utils/phone.js'
import * as customerRepository from '../../customers/repositories/customer.repository.js'
import * as storeRepository from '../../stores/repositories/store.repository.js'
import { sendWhatsAppTemplateMessage } from './send-template-message.service.js'

const MAX_MARKETING_RECIPIENTS = 50

export async function sendWhatsAppMarketingTemplates(input: {
  ownerId: string
  storeId: number
  templateName: string
  languageCode?: string
  customerIds?: number[]
}) {
  await storeRepository.assertStoreMember(input.storeId, input.ownerId)
  const store = await storeRepository.findStoreById(input.storeId)
  if (!store) throw new AppError(404, 'Store not found', 'STORE_NOT_FOUND')
  if (await areSilverGoldPlansReady()) {
    assertMarketingAccess(store)
  } else {
    assertPremiumAccess(store)
  }

  const customers = await customerRepository.findCustomersByStoreId(input.storeId)
  const selected = input.customerIds?.length
    ? customers.filter((customer) => input.customerIds!.includes(customer.id))
    : customers

  const recipients = selected
    .filter((customer) => customer.whatsapp_number && !isPlaceholderNumber(customer.whatsapp_number))
    .slice(0, MAX_MARKETING_RECIPIENTS)

  if (recipients.length === 0) {
    throw new AppError(400, 'No customers with a WhatsApp number were found', 'NO_RECIPIENTS')
  }

  const results: Array<{ customer_id: number; ok: boolean; error?: string }> = []
  for (const customer of recipients) {
    try {
      await sendWhatsAppTemplateMessage({
        storeId: input.storeId,
        ownerId: input.ownerId,
        to: customer.whatsapp_number,
        templateName: input.templateName,
        languageCode: input.languageCode,
      })
      results.push({ customer_id: customer.id, ok: true })
    } catch (err) {
      results.push({
        customer_id: customer.id,
        ok: false,
        error: err instanceof Error ? err.message : 'Send failed',
      })
    }
  }

  return {
    attempted: results.length,
    sent: results.filter((row) => row.ok).length,
    failed: results.filter((row) => !row.ok).length,
    results,
  }
}
