import { readFileSync } from 'fs'
import { join } from 'path'

const read = (...path: string[]) => {
  try {
    return readFileSync(join(process.cwd(), '.git', ...path), 'utf8').trim()
  } catch {
    return ''
  }
}

function currentCommit(): string | null {
  const given = process.env.GIT_COMMIT || process.env.RAILWAY_GIT_COMMIT_SHA
  if (given) return given
  const head = read('HEAD')
  if (!head.startsWith('ref: ')) return head || null
  const ref = head.slice(5)
  const packed = read('packed-refs').split('\n').find((line) => line.endsWith(` ${ref}`))
  return read(...ref.split('/')) || packed?.split(' ')[0] || null
}

/** Read once at startup, so it names the running code and not a later `git pull`. */
export const buildVersion = {
  commit: currentCommit()?.slice(0, 7) ?? null,
  started_at: new Date().toISOString(),
}
