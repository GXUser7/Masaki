import { nativeImage, type Session } from 'electron'
import { buildRefererCandidates, fetchWithSession, type SessionFetchResponse } from './sessionFetch'

const LIMIT = 20 * 1024 * 1024
const IMAGE_ACCEPT = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
const RENDERER_DECODABLE = new Set([
  'image/webp',
  'image/gif',
  'image/avif',
  'image/bmp',
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon'
])

/** Определить MIME по первым байтам, если сервер отдал пустой или application/octet-stream Content-Type. */
function sniffMime(bytes: Buffer): string {
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WEBP') {
    return 'image/webp'
  }
  if (bytes.length >= 12 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = bytes.subarray(8, 12).toString('ascii')
    if (brand === 'avif' || brand === 'avis' || brand === 'mif1') return 'image/avif'
  }
  if (bytes.length >= 6) {
    const head6 = bytes.subarray(0, 6).toString('ascii')
    if (head6 === 'GIF87a' || head6 === 'GIF89a') return 'image/gif'
  }
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return 'image/bmp'
  if (bytes.length >= 4 && bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0x01 && bytes[3] === 0x00) return 'image/x-icon'
  const textHead = bytes.subarray(0, Math.min(bytes.length, 512)).toString('utf8').trimStart()
  if (/^(<\?xml[\s\S]{0,200})?<svg[\s>]/i.test(textHead)) return 'image/svg+xml'
  return ''
}

async function readBody(res: SessionFetchResponse): Promise<Buffer | null> {
  if (!res.ok || res.contentLength > LIMIT || !res.body) {
    res.cancel()
    return null
  }
  const chunks: Buffer[] = []
  let size = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      if (size > LIMIT) {
        res.cancel()
        await reader.cancel().catch(() => undefined)
        return null
      }
      chunks.push(Buffer.from(value))
    }
  } catch {
    res.cancel()
    return null
  }
  return Buffer.concat(chunks)
}

/** Загрузка только по жесту в доверенном интерфейсе. Ограничиваем и скачивание, и декодирование. */
export async function searchImage(ses: Session, source: string, referer = ''): Promise<string | null> {
  if (source.length > LIMIT * 1.4) return null
  if (/^blob:/i.test(source.trim())) {
    throw new Error('blob: URL нельзя загрузить в главном процессе — декодируйте изображение на стороне интерфейса')
  }
  try {
    let bytes: Buffer | null = null
    let mime = ''
    const dataType = /^data:(image\/[\w.+-]+);base64,/i.exec(source)
    if (dataType) {
      mime = dataType[1].toLowerCase()
      bytes = Buffer.from(source.slice(source.indexOf(',') + 1), 'base64')
    } else {
      const url = new URL(source)
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
      const referers = buildRefererCandidates(source, referer)
      for (const ref of referers) {
        try {
          const headers: Record<string, string> = { Accept: IMAGE_ACCEPT }
          if (ref) headers.Referer = ref
          const response = await fetchWithSession(ses, source, {
            headers,
            timeoutMs: 15_000,
            signal: AbortSignal.timeout(25_000)
          })
          if (response.ok) {
            mime = response.contentType
            bytes = await readBody(response)
            break
          }
          const status = response.status
          response.cancel()
          if (status !== 400 && status !== 401 && status !== 403 && status !== 431) return null
        } catch {
          return null
        }
      }
    }
    if (!bytes || !bytes.length || bytes.length > LIMIT) return null
    const image = nativeImage.createFromBuffer(bytes)
    // NativeImage понимает PNG/JPEG, но не все веб-форматы. Их декодирует Chromium
    // в renderer и превращает в PNG до показа в палитре/передачи Lens.
    if (image.isEmpty()) {
      const detected = sniffMime(bytes) || mime
      return RENDERER_DECODABLE.has(detected) ? `data:${detected};base64,${bytes.toString('base64')}` : null
    }
    const { width, height } = image.getSize()
    // В палитру и Lens передаём ограниченную копию, исходный файл не меняем.
    return Math.max(width, height) > 1600
      ? image.resize(width >= height ? { width: 1600 } : { height: 1600 }).toDataURL()
      : image.toDataURL()
  } catch {
    return null
  }
}
