import { randomUUID } from 'crypto'
import { supabaseAdmin } from '../../../config/supabase.js'
import { env } from '../../../config/env.js'
import { AppError } from '../../../shared/errors/app.error.js'

const MAX_BYTES = 15 * 1024 * 1024

export type CustomerPhotoKind = 'image/jpeg' | 'image/png'

export function detectCustomerPhotoKind(buffer: Buffer): CustomerPhotoKind | null {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg'
  }
  if (
    buffer.length >= 8 &&
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47
  ) {
    return 'image/png'
  }
  return null
}

function bucketLimitBytes(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}

async function ensureCustomerPhotoBucket(bucket: string): Promise<void> {
  const { data: buckets, error: listError } = await supabaseAdmin.storage.listBuckets()
  if (listError) {
    throw new AppError(500, listError.message, 'STORAGE_LIST_FAILED')
  }

  const existing = buckets?.find((row) => row.name === bucket)
  if (!existing) {
    const { error: createError } = await supabaseAdmin.storage.createBucket(bucket, {
      public: true,
      fileSizeLimit: MAX_BYTES,
      allowedMimeTypes: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'],
    })
    if (createError) {
      const exists =
        createError.message.toLowerCase().includes('already exists') ||
        createError.message.toLowerCase().includes('duplicate')
      if (!exists) {
        throw new AppError(500, createError.message, 'BUCKET_NOT_FOUND')
      }
    }
    return
  }

  const limit = bucketLimitBytes(
    (existing as { file_size_limit?: number | string | null }).file_size_limit
  )
  if (limit != null && limit >= MAX_BYTES) return

  const existingMimes = (existing as { allowed_mime_types?: string[] | null }).allowed_mime_types
  const allowedMimeTypes = [
    ...new Set([
      'image/jpeg',
      'image/png',
      'image/webp',
      'image/gif',
      ...(existingMimes ?? []),
    ]),
  ]
  const { error: updateError } = await supabaseAdmin.storage.updateBucket(bucket, {
    public: existing.public,
    fileSizeLimit: MAX_BYTES,
    allowedMimeTypes,
  })
  if (updateError) {
    throw new AppError(500, updateError.message, 'BUCKET_LIMIT_UPDATE_FAILED')
  }
}

export async function uploadCustomerPhoto(
  storeId: number,
  file: { buffer: Buffer; mimetype: string }
): Promise<string> {
  const kind = detectCustomerPhotoKind(file.buffer)
  if (!kind) {
    throw new AppError(400, 'Only JPEG and PNG images are allowed', 'INVALID_CUSTOMER_PHOTO')
  }
  if (file.buffer.length > MAX_BYTES) {
    throw new AppError(400, 'Each photo must be 15MB or smaller', 'CUSTOMER_PHOTO_TOO_LARGE')
  }

  const bucket = env.SUPABASE_STORAGE_BUCKET
  await ensureCustomerPhotoBucket(bucket)

  const ext = kind === 'image/png' ? 'png' : 'jpg'
  const path = `${storeId}/customer-photos/${randomUUID()}.${ext}`
  const { error } = await supabaseAdmin.storage.from(bucket).upload(path, file.buffer, {
    contentType: kind,
    upsert: false,
  })

  if (error) {
    const msg = error.message.toLowerCase().includes('not found')
      ? `Storage bucket "${bucket}" not found. Create a public bucket named "${bucket}" in Supabase Storage.`
      : error.message
    throw new AppError(400, msg, 'UPLOAD_FAILED')
  }

  const { data } = supabaseAdmin.storage.from(bucket).getPublicUrl(path)
  return data.publicUrl
}
