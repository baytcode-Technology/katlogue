import { matchPresetReplyText } from '../services/match-preset-reply.service.js'

const rules = [
  {
    id: 1,
    match_text: 'opening time',
    reply_text: 'We are open 10am to 10pm.',
    enabled: true,
    sort_order: 0,
  },
  {
    id: 2,
    match_text: 'time',
    reply_text: 'Please ask for opening hours.',
    enabled: true,
    sort_order: 1,
  },
]

const exact = matchPresetReplyText('Opening time?', rules)
if (exact !== 'We are open 10am to 10pm.') {
  throw new Error(`expected opening-time reply, got ${exact}`)
}

const contains = matchPresetReplyText('what is your opening time today', rules)
if (contains !== 'We are open 10am to 10pm.') {
  throw new Error(`expected contains match, got ${contains}`)
}

const miss = matchPresetReplyText('do you have parking', rules)
if (miss !== null) {
  throw new Error(`expected no match, got ${miss}`)
}

console.log('preset-reply fixture ok')
