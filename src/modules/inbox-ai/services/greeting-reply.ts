import { detectLanguageAndScript } from '../../../shared/lib/detect-language-script.js'
import { filterSessionHistory } from './conversation-history.service.js'
import type { ConversationHistoryLine } from './parse-customer-intent.service.js'

const BARE_HELLO_PATTERN = /^(hi|hello|hey|hai|namaste|welcome)[\s!.?,]*$/i

/** A hello with no question. "Hi, I need a shirt" is not one of these. */
export function isBareHello(text: string): boolean {
  return BARE_HELLO_PATTERN.test(text.trim())
}

const HELLO_WORD =
  /^(?:h+i+|h+e+l+o+|hlo+|helo+|he+y+|ha+i+|namaste|namaskaram|namaskar|vanakkam|assalamu|salam|greetings|good (?:morning|afternoon|evening)|gm|ഹായ്|ഹലോ|നമസ്കാരം|नमस्ते|हाय|हेलो|வணக்கம்)$/iu
const HELLO_FILLER = /^(?:sir|madam|maam|bro|brother|sis|dear|there|team|all|chetta|chechi|ji|alaikum|walaikum|wa|rahmatullah)$/iu

/** "Hi", "Hello sir 👋", "Good morning": a greeting that asks nothing. */
export function isOnlyHello(text: string): boolean {
  const words = text
    .toLowerCase()
    .replace(/good (morning|afternoon|evening)/g, 'good_$1')
    .replace(/[\p{Extended_Pictographic}\p{Emoji_Modifier}\u200d\ufe0f]/gu, ' ')
    .split(/[\s!.?,]+/u)
    .filter(Boolean)
    .map((word) => word.replace('_', ' '))
  return (
    words.length > 0 &&
    words.some((word) => HELLO_WORD.test(word)) &&
    words.every((word) => HELLO_WORD.test(word) || HELLO_FILLER.test(word))
  )
}

/** Customer hellos at the end of this visit, ignoring shop messages between them. */
export function trailingBareHellos(lines: ConversationHistoryLine[]): number {
  const session = filterSessionHistory(lines)
  let count = 0
  for (let i = session.length - 1; i >= 0; i -= 1) {
    const line = session[i]
    if (line.role !== 'customer') continue
    if (!isBareHello(line.text)) break
    count += 1
  }
  return count
}

export type GreetingKind = 'welcome' | 'short'

/**
 * First hello in this visit gets the catalog welcome. A later hello gets a
 * short line. A third hello in a row, with no real question between them, is
 * null so the caller can stay silent (a bot saying only hi).
 */
export function classifyBareHello(
  text: string,
  recentMessages: ConversationHistoryLine[],
  storeAlreadyGreeted: boolean
): GreetingKind | null {
  if (!isBareHello(text)) return null
  if (trailingBareHellos(recentMessages) >= 2) return null
  if (!storeAlreadyGreeted) return 'welcome'
  return 'short'
}

export function cannedGreetingText(input: {
  kind: GreetingKind
  customerText: string
  homeUrl: string
  departments: string[]
}): string {
  const detected = detectLanguageAndScript(input.customerText)
  const departments = input.departments.filter(Boolean).join(', ')
  const malayalamScript =
    detected.language === 'Malayalam' && detected.scriptStyle === 'malayalam_script'
  const manglish = detected.language === 'Malayalam'

  if (input.kind === 'short') {
    if (malayalamScript) return 'ഹലോ സാർ. എന്താണ് വേണ്ടത്?'
    if (manglish) return 'Hi sir, ethu vendath parayu.'
    return 'Hi sir, what do you need?'
  }

  if (malayalamScript) {
    return departments
      ? `സ്വാഗതം സാർ. Catalog ഇവിടെ: ${input.homeUrl}\n${departments}`
      : `സ്വാഗതം സാർ. Catalog ഇവിടെ: ${input.homeUrl}`
  }
  if (manglish) {
    return departments
      ? `Hi sir, swagatham. Catalog ithu: ${input.homeUrl}. Shopil: ${departments}.`
      : `Hi sir, swagatham. Catalog ithu: ${input.homeUrl}`
  }
  return departments
    ? `Hi, welcome. Browse our catalog.\n${input.homeUrl}\nWe sell: ${departments}.`
    : `Hi, welcome. Browse our catalog.\n${input.homeUrl}`
}
