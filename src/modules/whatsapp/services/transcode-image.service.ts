import { AppError } from '../../../shared/errors/app.error.js'

/** WhatsApp image messages accept only JPEG/PNG up to 5 MB; WebP/GIF upload fine but never deliver. */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024
const MAX_LONG_EDGE_PX = 1600
const JPEG_QUALITIES = [85, 75, 65, 55]

export async function transcodeImageForWhatsApp(input: {
  buffer: Buffer
  filename: string
}): Promise<{ buffer: Buffer; filename: string; mimeType: string }> {
  const { default: sharp } = await import('sharp')
  const filename = input.filename.replace(/\.[^./\\]+$/, '') + '.jpg'

  try {
    let edge = MAX_LONG_EDGE_PX
    while (edge >= 400) {
      for (const quality of JPEG_QUALITIES) {
        const buffer = await sharp(input.buffer, { animated: false })
          .rotate()
          .resize({ width: edge, height: edge, fit: 'inside', withoutEnlargement: true })
          .flatten({ background: '#ffffff' })
          .jpeg({ quality, mozjpeg: true })
          .toBuffer()
        if (buffer.length > 0 && buffer.length <= MAX_IMAGE_BYTES) {
          return { buffer, filename, mimeType: 'image/jpeg' }
        }
      }
      edge = Math.floor(edge * 0.75)
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Image transcode failed'
    throw new AppError(400, message, 'IMAGE_TRANSCODE_FAILED')
  }

  throw new AppError(400, 'Image is too large to send on WhatsApp', 'IMAGE_TRANSCODE_FAILED')
}
