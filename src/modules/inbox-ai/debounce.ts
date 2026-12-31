type PendingJob = {
  timeout: ReturnType<typeof setTimeout>
  messageId: number
  run: () => Promise<void>
}

const pending = new Map<string, PendingJob>()

const DEBOUNCE_MS = 800

export function scheduleDebouncedInboxAi(
  key: string,
  messageId: number,
  run: () => Promise<void>,
  waitMs: number = DEBOUNCE_MS
): void {
  const existing = pending.get(key)
  if (existing) {
    clearTimeout(existing.timeout)
  }

  const timeout = setTimeout(() => {
    pending.delete(key)
    void run().catch((err) => {
      console.error('[inbox-ai] debounced job failed', err)
    })
  }, waitMs)

  pending.set(key, { timeout, messageId, run })
}

const running = new Map<string, Promise<void>>()

/** One job at a time per chat, in order, so two replies never overlap. */
export function runInChatOrder(key: string, job: () => Promise<void>): Promise<void> {
  const next = (running.get(key) ?? Promise.resolve()).catch(() => undefined).then(job)
  running.set(key, next)
  const forget = () => {
    if (running.get(key) === next) running.delete(key)
  }
  void next.then(forget, forget)
  return next
}

/** Stops every reply that is still waiting for its short delay, and returns them. */
export function takePendingInboxAi(): Array<{ key: string; messageId: number; run: () => Promise<void> }> {
  const jobs = [...pending].map(([key, job]) => {
    clearTimeout(job.timeout)
    return { key, messageId: job.messageId, run: job.run }
  })
  pending.clear()
  return jobs
}

export function runningChats(): Promise<void>[] {
  return [...running.values()]
}

export function getDebouncedMessageId(key: string): number | null {
  return pending.get(key)?.messageId ?? null
}
