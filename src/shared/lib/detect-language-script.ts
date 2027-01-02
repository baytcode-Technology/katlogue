/**
 * Shared script detection for merchant Chat with us and customer Chat Boat.
 * Manglish = Malayalam typed with Latin letters.
 */

export type ScriptStyle = 'malayalam_script' | 'latin' | 'other'

const MALAYALAM_SCRIPT = /[\u0D00-\u0D7F]/
const TAMIL_SCRIPT = /[\u0B80-\u0BFF]/
const DEVANAGARI_SCRIPT = /[\u0900-\u097F]/
const ARABIC_SCRIPT = /[\u0600-\u06FF]/

const MANGLISH_PATTERN =
  /\b(undo|undu|und|unda|ond|onde|olla|ullo|ollo|ulla|illa|ille|aanu|aahn|aan|aano|vendam|vehnam|venam|vendath|ethra|ethokke|ethrayaanu|vila|kittumo|kitteela|kittiyilla|kittan|ayakkavo|ayackavo|ayakku|ayack|cheyyam|cheyyan|cheyyamo|edukkam|koodi|entha|enthu|enik+|enick|ente|njan|ningal|pattiya|pattumo|sheri|seri|mathi|mathre|thaa|tharumo|adipoli|kollam|evide|eppo|ippo|appo|oru|ithu|ith|ithinte|alle|pole|sadhanam|saadhanam|manasilayilla|avumbol|parayane|cheyy\w*|cheyu\w*|ka+ni\w*|ka+nu\w*|ka+nan\w*|kahn[aiu]\w*|ayac?k\w*|ayach\w*|a+dyam|ve+nam|vehnd\w*|venda+|tharu\w*|\w{3,}inte)\b/i

/** Formal translator Malayalam that should never go out as shop talk. */
const STIFF_MALAYALAM =
  /ഞങ്ങളുടെ സ്ഥാപനത്തിൽ|പ്രസ്തുത|ലഭ്യമാണ്|ആദരപൂർവ്വം|സ്വാഗതം ആശംസ/

export function detectLanguageAndScript(text: string): {
  language: string
  scriptStyle: ScriptStyle
} {
  if (MALAYALAM_SCRIPT.test(text)) {
    return { language: 'Malayalam', scriptStyle: 'malayalam_script' }
  }
  if (TAMIL_SCRIPT.test(text)) return { language: 'Tamil', scriptStyle: 'other' }
  if (DEVANAGARI_SCRIPT.test(text)) return { language: 'Hindi', scriptStyle: 'other' }
  if (ARABIC_SCRIPT.test(text)) return { language: 'Arabic', scriptStyle: 'other' }
  if (MANGLISH_PATTERN.test(text)) return { language: 'Malayalam', scriptStyle: 'latin' }
  return { language: 'English', scriptStyle: 'latin' }
}

/** Small words that English sentences cannot avoid and other languages in English letters do not use. */
const ENGLISH_GLUE =
  /^(?:the|is|are|was|we|you|your|our|it|its|have|has|for|of|and|to|with|this|that|would|will|can|do|does|not|please|if|or|at|by|in|on|be|like|want|know)$/i

export function readsAsEnglish(text: string, least = 3): boolean {
  const words = text.match(/[A-Za-z']+/g) ?? []
  const glue = words.filter((word) => ENGLISH_GLUE.test(word)).length
  return glue >= least && glue / words.length >= 0.25
}

export function hasMalayalamScript(text: string): boolean {
  return MALAYALAM_SCRIPT.test(text)
}

export function hasTamilScript(text: string): boolean {
  return TAMIL_SCRIPT.test(text)
}

export function hasDevanagariScript(text: string): boolean {
  return DEVANAGARI_SCRIPT.test(text)
}

export function isStiffTranslationMalayalam(text: string): boolean {
  return STIFF_MALAYALAM.test(text)
}

/** English how-to body for Help Center Malayalam-script wrap (lead is added in code). */
export function isEnglishSupportBodyValid(text: string): boolean {
  const trimmed = text.trim()
  if (!trimmed) return false
  if (hasTamilScript(trimmed) || hasDevanagariScript(trimmed)) return false
  if (hasMalayalamScript(trimmed)) return false
  if (isStiffTranslationMalayalam(trimmed)) return false
  return true
}
