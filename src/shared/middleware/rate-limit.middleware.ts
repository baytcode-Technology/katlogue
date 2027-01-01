import { isIP } from 'node:net'
import type { NextFunction, Request, Response } from 'express'

const MAX_TRACKED = 50_000
const counts = new Map<string, { count: number; resetAt: number }>()

function makeRoom(now: number): void {
  if (counts.size < MAX_TRACKED) return
  for (const [key, entry] of counts) if (entry.resetAt <= now) counts.delete(key)
  for (const key of counts.keys()) {
    if (counts.size < MAX_TRACKED) return
    counts.delete(key)
  }
}

const plain = (address: string) => address.trim().replace(/^::ffff:/i, '')

/** One home or phone owns a whole /64 of IPv6 addresses, so those count as one. */
function network(address: string): string {
  if (isIP(address) !== 6) return address
  const [head, tail] = address.toLowerCase().split('::')
  const start = head ? head.split(':') : []
  const end = tail ? tail.split(':') : []
  const groups =
    tail === undefined ? start : [...start, ...Array<string>(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end]
  return groups.slice(0, 4).map((group) => group.replace(/^0+(?=.)/, '')).join(':')
}

/**
 * The visitor's address. Behind the web server on this machine, that is the last address it
 * wrote down; anything before it can be made up by the visitor. Null when it is not known:
 * then nobody is counted by address, rather than everybody as one visitor.
 */
export function visitorAddress(req: Pick<Request, 'headers' | 'socket'>): string | null {
  const direct = plain(req.socket.remoteAddress ?? '')
  if (isIP(direct) && direct !== '::1' && !direct.startsWith('127.')) return network(direct)
  const forwarded = plain(String(req.headers['x-forwarded-for'] ?? '').split(',').pop() ?? '')
  return isIP(forwarded) ? network(forwarded) : null
}

/**
 * Refuses a request once `max` were made in `minutes` for the same key. Shoppers on mobile data
 * share addresses, so limits by address must stay generous. RATE_LIMITS=0 turns all of them off.
 */
export function rateLimit(input: {
  name: string
  max: number
  minutes: number
  key: (req: Request) => string | null
  message?: string
}) {
  const windowMs = input.minutes * 60_000
  return (req: Request, res: Response, next: NextFunction) => {
    if (process.env.RATE_LIMITS?.trim() === '0') return next()
    const who = input.key(req)
    if (who === null) return next()

    const now = Date.now()
    const key = `${input.name}:${who}`
    let entry = counts.get(key)
    if (!entry || entry.resetAt <= now) {
      makeRoom(now)
      entry = { count: 0, resetAt: now + windowMs }
      counts.set(key, entry)
    }
    entry.count += 1
    if (entry.count <= input.max) return next()

    // Once per window, and without the phone number or email.
    if (entry.count === input.max + 1) console.warn('[rate-limit] %s reached', input.name)
    res.setHeader('Retry-After', String(Math.ceil((entry.resetAt - now) / 1000)))
    return res.status(429).json({
      success: false,
      error: {
        message: input.message ?? 'Too many tries. Please wait a few minutes and try again.',
        code: 'RATE_LIMITED',
      },
    })
  }
}
