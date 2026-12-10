import { env } from '../../../config/env.js'
import { AppError } from '../../../shared/errors/app.error.js'

const ALLOWED_EXT = new Set(['.jpg', '.jpeg', '.png'])

export function assertCustomerPhotoUrlForStore(url: string, storeId: number): void {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new AppError(400, 'Invalid customer photo URL', 'INVALID_CUSTOMER_PHOTO_URL')
  }

  const bucket = env.SUPABASE_STORAGE_BUCKET
  const expectedPrefix = `/storage/v1/object/public/${bucket}/`
  if (!parsed.pathname.startsWith(expectedPrefix)) {
    throw new AppError(400, 'Customer photo URL must be a public storage URL', 'INVALID_CUSTOMER_PHOTO_URL')
  }

  const pathAfterPrefix = decodeURIComponent(parsed.pathname.slice(expectedPrefix.length))
  const expectedPathPrefix = `${storeId}/customer-photos/`
  if (!pathAfterPrefix.startsWith(expectedPathPrefix) || pathAfterPrefix.includes('..')) {
    throw new AppError(400, 'Customer photo does not belong to this store', 'INVALID_CUSTOMER_PHOTO_URL')
  }

  const dot = pathAfterPrefix.lastIndexOf('.')
  const ext = dot === -1 ? '' : pathAfterPrefix.slice(dot).toLowerCase()
  if (!ALLOWED_EXT.has(ext)) {
    throw new AppError(400, 'Customer photo must be a JPEG or PNG', 'INVALID_CUSTOMER_PHOTO_URL')
  }
}
