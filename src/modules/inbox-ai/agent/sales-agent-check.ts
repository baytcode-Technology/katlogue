import type { CatalogMatch } from '../services/catalog-search.service.js'
import { isHonestProductClosing } from '../services/build-localized-reply.service.js'

const MONEY =
  /(?:[₹$€£]|\b(?:rs|inr|aed|sar|qar|omr|kwd|bhd|usd|eur|gbp)\b\.?)\s*(\d[\d,]*(?:\.\d+)?)|(\d[\d,]*(?:\.\d+)?)\s*(?:[₹$€£]|\/-|\b(?:rs|rupees|roopa|inr|aed|sar|qar|omr|kwd|bhd|usd|eur|gbp)\b)/gi
const ORDER_NUMBER = /\b[A-Z]{3}\d{2}-\d+\b/g
/** Orders exist only after the payment screenshot is checked. */
const BOOKED_CLAIM = /\b(?:order\s+)?(?:book|confirm|place)\s+(?:cheythu|cheythath\w*|cheythit+und\w*|aayi|ayi|aakki)\b(?!\s*(?:illa|tharam))|\b(?:is|has been|have) (?:now )?booked\b|(?:^|[.!?]\s*)booked\b|['’]ve booked\b|\bbook (?:kar )?(?:kiya|kiye|diya|diye|ho gay[ae])\b/i
const LINK = /https?:\/\/[^\s)]+/gi
const INDIC_OR_ARABIC = /[\u0600-\u06FF\u0900-\u0DFF]/

/** Small words that English sentences cannot avoid and other languages in English letters do not use. */
const ENGLISH_GLUE =
  /^(?:the|is|are|was|we|you|your|our|it|its|have|has|for|of|and|to|with|this|that|would|will|can|do|does|not|please|if|or|at|by|in|on|be|like|want|know)$/i

export function readsAsEnglish(text: string): boolean {
  const words = text.match(/[A-Za-z']+/g) ?? []
  const glue = words.filter((word) => ENGLISH_GLUE.test(word)).length
  return glue >= 3 && glue / words.length >= 0.25
}

/** Words only an English sentence has. Works on a reply that is mostly product names or a list of fields. */
export function hasEnglishSentence(text: string): boolean {
  return /\b(?:the|your|you|are|have)\b/i.test(text)
}

function asNumber(value: string): number {
  return Number(value.replace(/,/g, ''))
}

function numbersIn(text: string): Set<number> {
  return new Set((text.match(/\d[\d,]*(?:\.\d+)?/g) ?? []).map(asNumber))
}

/** WhatsApp shows markdown as raw symbols. */
export function plainMessage(text: string): string {
  return text
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)]+)\)/g, '$1 $2')
    .replace(/\*\*|__|`|^#+\s*/gm, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function mentions(text: string, value: string): boolean {
  const word = value.trim()
  if (!word || /^\d$/.test(word)) return false
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  // "S" is a size, the s in "it's" is not.
  const flags = word.length === 1 ? 'u' : 'iu'
  return new RegExp(`(?<![\\p{L}\\p{N}'’])${escaped}(?![\\p{L}\\p{N}])`, flags).test(text)
}

/** Facts the reply may never get wrong. Any problem goes back to the model to correct. */
export function factProblems(input: {
  message: string
  /** Everything tools, shop settings, and the chat already said. */
  facts: string
  /** Links the shop itself gave. */
  links: string
  cards: CatalogMatch[]
  knowsOrder: boolean
  checkoutOpen: boolean
}): string[] {
  const problems: string[] = []

  const allowed = numbersIn(
    input.facts.replace(LINK, ' ').replace(/"(?:productId|variantId)":\s*\d+/g, ' ')
  )
  for (const hit of input.message.matchAll(MONEY)) {
    const amount = asNumber(hit[1] ?? hit[2])
    const multiple = input.cards.some(
      (card) => card.price > 0 && amount % card.price === 0 && amount / card.price <= 20
    )
    if (!allowed.has(amount) && !multiple) {
      problems.push(`The amount ${hit[0].trim()} is not in any tool result or shop fact.`)
    }
  }

  for (const raw of input.message.match(LINK) ?? []) {
    const link = raw.replace(/[.,!?]+$/, '').replace(/\/$/, '')
    const known = (input.links.match(LINK) ?? []).some(
      (item) => item.replace(/[.,!?]+$/, '').replace(/\/$/, '') === link
    )
    if (!known) problems.push(`The link ${raw} is not from this shop. Leave product links out; cards carry them.`)
  }

  for (const number of input.message.match(ORDER_NUMBER) ?? []) {
    if (!input.facts.includes(number)) problems.push(`Order number ${number} was not returned by a tool.`)
  }

  if (!input.knowsOrder && (!isHonestProductClosing(input.message) || BOOKED_CLAIM.test(input.message))) {
    problems.push('No order is placed yet. Do not say an order is placed, confirmed, or being shipped.')
  }
  if (input.checkoutOpen && !input.knowsOrder && /\bcancell?ed\b|\bcancel (?:cheythu|aakki|aayi|kar diya|ho gaya)\b/i.test(input.message)) {
    problems.push('The checkout is still open. Call cancel_checkout first if the customer wants to stop.')
  }
  return problems
}

/** Likely slips. Sent back once; the model may keep its wording if it is right. */
export function wordingProblems(input: {
  message: string
  customerText: string
  newestText: string
  /** The customer's language, as the model understood it. */
  language: string
  cards: CatalogMatch[]
}): string[] {
  const problems: string[] = []
  const otherLanguage = input.language !== '' && !/^english$/i.test(input.language)
  if (otherLanguage && readsAsEnglish(input.message)) {
    problems.push(`The customer writes ${input.language} but your message is English. Write it in ${input.language}.`)
  }
  if (/\bcheckout\b|\bpayment request\b|\baddress complete\b/i.test(input.message)) {
    problems.push('Words like "checkout", "payment request" and "address complete" sound like a system. Say it the way a shopkeeper would.')
  }
  if (INDIC_OR_ARABIC.test(input.message) && !INDIC_OR_ARABIC.test(input.customerText)) {
    problems.push('The customer typed in English letters. Write the reply in English letters too.')
  }

  if (INDIC_OR_ARABIC.test(input.newestText) && !INDIC_OR_ARABIC.test(input.message)) {
    problems.push('The customer typed in their own script. Write the reply in that same script.')
  }

  if (input.cards.length === 1) {
    const [card] = input.cards
    for (const [key, values] of Object.entries(card.variantBoard?.optionValues ?? {})) {
      const shown = String(card.variant?.options?.[key] ?? '').trim()
      const named = values.filter((value) => mentions(input.message, value))
      if (!shown || named.length === 0) continue
      if (named.some((value) => value.toLowerCase() === shown.toLowerCase())) continue
      problems.push(
        `Your message talks about ${key} ${named.join(', ')} but the card is ${key} ${shown}. Pick the card for what you are offering, or fix the message.`
      )
    }
  }
  return problems
}
