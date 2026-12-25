// Копирование картинки из контекстного меню напрямую по srcURL, который определил Chromium
// в момент правого клика. Это исключает промахи и двойной сдвиг координат у webContents.copyImageAt
// в <webview> (Google Картинки, Pinterest, сетки превью, масштаб, прокрутка, iframe).

import { clipboard, ClipboardItem, nativeImage, type BrowserWindow, type WebContents, type WebFrameMain } from 'electron'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import { buildRefererCandidates, fetchWithSession, type SessionFetchResponse } from './sessionFetch'

const MAX_BYTES = 40 * 1024 * 1024
/** Порог для передачи base64 в renderer executeJavaScript, чтобы не гонять по IPC десятки мегабайт. */
const MAX_DECODE_IPC_BYTES = 16 * 1024 * 1024
const FETCH_TIMEOUT = 10_000
const IMAGE_ACCEPT = 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
const DECODABLE_MIMES = new Set([
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/avif',
  'image/gif',
  'image/bmp',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/svg+xml'
])

const EXT_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.ico': 'image/x-icon',
  '.svg': 'image/svg+xml'
}

/** Определить MIME по первым байтам, если сервер отдал пустой или общий Content-Type. */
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

/**
 * Декодировать байты картинки в NativeImage. PNG/JPEG разбирает nativeImage сразу;
 * WebP/AVIF/GIF/BMP/ICO/SVG декодирует Chromium в окне интерфейса в полноценный PNG без потери качества.
 */
async function decodeBytes(bytes: Buffer, mimeHint: string, hostWin: BrowserWindow | null): Promise<Electron.NativeImage | null> {
  if (!bytes.length || bytes.length > MAX_BYTES) return null
  const direct = nativeImage.createFromBuffer(bytes)
  if (!direct.isEmpty()) return direct

  const mime = (sniffMime(bytes) || mimeHint.split(';')[0].trim().toLowerCase()).toLowerCase()
  if (!DECODABLE_MIMES.has(mime) || bytes.length > MAX_DECODE_IPC_BYTES || !hostWin || hostWin.isDestroyed()) return null

  const dataUrl = `data:${mime};base64,${bytes.toString('base64')}`
  try {
    const wc = hostWin.webContents
    const pngDataUrl = await new Promise<string | null>((resolve) => {
      let settled = false
      const finish = (v: string | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        wc.removeListener('destroyed', onGone)
        resolve(v)
      }
      const onGone = (): void => finish(null)
      const timer = setTimeout(() => finish(null), 12_000)
      timer.unref?.()
      wc.once('destroyed', onGone)
      void wc
        .executeJavaScript(
          `((src) => new Promise((resolve) => {
        const img = new Image();
        const timer = setTimeout(() => resolve(null), 10000);
        const done = (v) => { clearTimeout(timer); resolve(v); };
        img.onload = () => {
          try {
            let w = img.naturalWidth || img.width || 512;
            let h = img.naturalHeight || img.height || 512;
            const maxDim = 4096;
            if (w > maxDim || h > maxDim) {
              const k = maxDim / Math.max(w, h);
              w = Math.max(1, Math.round(w * k));
              h = Math.max(1, Math.round(h * k));
            }
            const c = document.createElement('canvas');
            c.width = Math.max(1, w);
            c.height = Math.max(1, h);
            const ctx = c.getContext('2d');
            if (!ctx) return done(null);
            ctx.drawImage(img, 0, 0, c.width, c.height);
            done(c.toDataURL('image/png'));
          } catch { done(null); }
        };
        img.onerror = () => done(null);
        img.src = src;
      }))(${JSON.stringify(dataUrl)})`
        )
        .then((res) => finish(typeof res === 'string' ? res : null))
        .catch(() => finish(null))
    })
    if (!pngDataUrl || pngDataUrl.length < 32) return null
    const decoded = nativeImage.createFromDataURL(pngDataUrl)
    return decoded.isEmpty() ? null : decoded
  } catch {
    return null
  }
}

function findFrame(contents: WebContents, frameURL?: string): WebFrameMain | null {
  try {
    const main = contents.mainFrame
    if (!main) return null
    if (!frameURL) return main
    return main.framesInSubtree.find((f) => f.url === frameURL) ?? main
  } catch {
    return null
  }
}

async function readResponseBytes(res: SessionFetchResponse): Promise<Buffer | null> {
  if (!res.ok) {
    res.cancel()
    return null
  }
  if (res.contentLength > MAX_BYTES) {
    res.cancel()
    return null
  }
  if (!res.body) return null
  const chunks: Buffer[] = []
  let total = 0
  const reader = res.body.getReader()
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.length
      if (total > MAX_BYTES) {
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

/**
 * Скачать картинку через сессию вкладки (или через defaultSession + куки сессии при баге Electron 44 с webRequest).
 * При 400/401/403/431 пробуем сменить Referer (origin → без Referer → origin самой картинки).
 */
async function fetchHttpImage(contents: WebContents, srcURL: string, referer: string): Promise<{ bytes: Buffer; mime: string } | null> {
  const referers = buildRefererCandidates(srcURL, referer)
  const ua = contents.getUserAgent()

  for (const ref of referers) {
    try {
      const headers: Record<string, string> = { Accept: IMAGE_ACCEPT }
      if (ua) headers['User-Agent'] = ua
      if (ref) headers.Referer = ref

      const res = await fetchWithSession(contents.session, srcURL, {
        headers,
        timeoutMs: FETCH_TIMEOUT,
        signal: AbortSignal.timeout(FETCH_TIMEOUT * 2)
      })
      if (res.ok) {
        const mime = res.contentType
        const bytes = await readResponseBytes(res)
        if (bytes && bytes.length > 0) return { bytes, mime }
        return null
      }
      const status = res.status
      res.cancel()
      // Сетевые ошибки вроде 404/500 сменой Referer не починить; пробуем другой Referer лишь при 400/401/403/431.
      if (status !== 400 && status !== 401 && status !== 403 && status !== 431) return null
    } catch {
      return null
    }
  }
  return null
}

/** Прочитать blob: картинку или уже загруженный <img> (включая открытые ShadowRoot) прямо из фрейма вкладки. */
async function readFromFrame(contents: WebContents, srcURL: string, frameURL: string, hostWin: BrowserWindow | null): Promise<Electron.NativeImage | null> {
  const frame = findFrame(contents, frameURL)
  if (!frame) return null
  if (srcURL.startsWith('blob:')) {
    try {
      const dataUrl = (await frame.executeJavaScript(
        `((u) => fetch(u, { signal: AbortSignal.timeout(10000) }).then((r) => r.ok ? r.blob() : null).then((b) => {
          if (!b || b.size > ${MAX_DECODE_IPC_BYTES}) return null;
          return new Promise((res) => {
            const fr = new FileReader();
            fr.onload = () => res(typeof fr.result === 'string' ? fr.result : null);
            fr.onerror = () => res(null);
            fr.readAsDataURL(b);
          });
        }).catch(() => null))(${JSON.stringify(srcURL)})`
      )) as string | null
      if (dataUrl) return decodeDataUrl(dataUrl, hostWin)
    } catch {
      // перейдём к запасному пути
    }
  }
  // Запасной путь для уже загруженного <img> (включая Shadow DOM), если повторный fetch получил 403/404 или одноразовую ссылку.
  try {
    const pngDataUrl = (await frame.executeJavaScript(
      `((u) => {
        const seen = new Set();
        const findImg = (root, depth) => {
          if (!root || depth > 8 || seen.has(root)) return null;
          seen.add(root);
          for (const i of root.querySelectorAll('img')) {
            if ((i.currentSrc === u || i.src === u) && i.complete && i.naturalWidth > 0) return i;
          }
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) {
              const hit = findImg(el.shadowRoot, depth + 1);
              if (hit) return hit;
            }
          }
          return null;
        };
        const im = findImg(document, 0);
        if (!im) return null;
        try {
          let w = im.naturalWidth;
          let h = im.naturalHeight;
          const maxDim = 4096;
          if (w > maxDim || h > maxDim) {
            const k = maxDim / Math.max(w, h);
            w = Math.max(1, Math.round(w * k));
            h = Math.max(1, Math.round(h * k));
          }
          const c = document.createElement('canvas');
          c.width = w;
          c.height = h;
          const ctx = c.getContext('2d');
          if (!ctx) return null;
          ctx.drawImage(im, 0, 0, w, h);
          const out = c.toDataURL('image/png');
          return out.length <= ${Math.ceil(MAX_DECODE_IPC_BYTES * 1.4)} ? out : null;
        } catch { return null; }
      })(${JSON.stringify(srcURL)})`
    )) as string | null
    if (!pngDataUrl || pngDataUrl.length < 32) return null
    const img = nativeImage.createFromDataURL(pngDataUrl)
    return img.isEmpty() ? null : img
  } catch {
    return null
  }
}

/** Найти <img> в точке (x, y) (включая открытые ShadowRoot), чтобы уточнить src/размеры без лишних задержек. */
async function probeImageAt(
  contents: WebContents,
  x: number,
  y: number,
  frameURL?: string
): Promise<{ src: string; width: number; height: number } | null> {
  const frame = findFrame(contents, frameURL)
  if (!frame || contents.isDestroyed()) return null
  try {
    const z = contents.getZoomFactor() || 1
    const cx = x / z
    const cy = y / z
    const hit = (await Promise.race([
      frame.executeJavaScript(
        `((px, py) => {
          const seen = new Set();
          const probe = (root, depth) => {
            if (!root || depth > 8 || seen.has(root)) return null;
            seen.add(root);
            let list;
            try { list = root.elementsFromPoint(px, py); } catch { return null; }
            for (const el of list) {
              if (el instanceof HTMLImageElement && el.complete && el.naturalWidth > 0) {
                return { src: el.currentSrc || el.src || '', width: el.naturalWidth, height: el.naturalHeight };
              }
              if (el.shadowRoot && !seen.has(el.shadowRoot)) {
                const inner = probe(el.shadowRoot, depth + 1);
                if (inner) return inner;
              }
            }
            return null;
          };
          return probe(document, 0);
        })(${JSON.stringify(cx)}, ${JSON.stringify(cy)})`
      ),
      new Promise<null>((r) => setTimeout(() => r(null), 500))
    ])) as { src: string; width: number; height: number } | null
    return hit && typeof hit.width === 'number' && typeof hit.height === 'number' ? hit : null
  } catch {
    return null
  }
}

async function decodeDataUrl(srcURL: string, hostWin: BrowserWindow | null): Promise<Electron.NativeImage | null> {
  const m = /^data:([^;,]*)(;[^,]*)?,([\s\S]*)$/i.exec(srcURL)
  if (!m) return null
  const mime = (m[1] || 'image/png').toLowerCase()
  const meta = (m[2] || '').toLowerCase()
  const payload = m[3]
  try {
    const bytes = meta.includes(';base64')
      ? Buffer.from(payload.replace(/\s+/g, ''), 'base64')
      : Buffer.from(decodeURIComponent(payload), 'utf8')
    return decodeBytes(bytes, mime, hostWin)
  } catch {
    return null
  }
}

async function resolveImageBySrc(contents: WebContents, srcURL: string, frameURL: string, hostWin: BrowserWindow | null): Promise<Electron.NativeImage | null> {
  if (!srcURL) return null
  if (srcURL.startsWith('data:')) {
    return decodeDataUrl(srcURL, hostWin)
  }
  if (srcURL.startsWith('blob:')) {
    return readFromFrame(contents, srcURL, frameURL, hostWin)
  }
  if (srcURL.startsWith('file:')) {
    // Читаем локальный файл только если сама страница открыта по file://.
    if (!contents.getURL().startsWith('file:') && !frameURL.startsWith('file:')) return null
    try {
      const filePath = fileURLToPath(srcURL)
      const st = await fs.promises.stat(filePath)
      if (!st.isFile() || st.size > MAX_BYTES) return null
      const bytes = await fs.promises.readFile(filePath)
      return decodeBytes(bytes, EXT_MIME[path.extname(filePath).toLowerCase()] ?? '', hostWin)
    } catch {
      return null
    }
  }
  if (/^https?:\/\//i.test(srcURL)) {
    const fetched = await fetchHttpImage(contents, srcURL, frameURL || contents.getURL())
    if (fetched) {
      const img = await decodeBytes(fetched.bytes, fetched.mime, hostWin)
      if (img) return img
    }
    return readFromFrame(contents, srcURL, frameURL, hostWin)
  }
  return null
}

async function clipboardPngHashAndImage(): Promise<{ hash: string; img: Electron.NativeImage } | null> {
  try {
    if (!(await clipboard.has('image/png'))) return null
    for (const item of await clipboard.read()) {
      if (!item.types.includes('image/png')) continue
      const blob = (await item.getType('image/png')) as Blob
      const buf = Buffer.from(await blob.arrayBuffer())
      const img = nativeImage.createFromBuffer(buf)
      if (!img.isEmpty()) {
        return { hash: crypto.createHash('sha256').update(buf).digest('hex'), img }
      }
    }
  } catch {
    // буфер занят другой программой
  }
  return null
}

async function writePngClipboard(png: Buffer): Promise<boolean> {
  // На Windows буфер обмена может на мгновение занять другая программа (история буфера, скриншотер).
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })])
      return true
    } catch {
      await new Promise((r) => setTimeout(r, 60))
    }
  }
  return false
}

/**
 * Скопировать картинку в буфер обмена: сначала точно по srcURL (без промахов по координатам),
 * а copyImageAt оставляем запасным вариантом (например, если сервер заблокировал повторный запрос или вызвали без srcURL).
 */
export async function copyPageImage(
  contents: WebContents,
  opts: { x: number; y: number; srcURL?: string; frameURL?: string },
  hostWin: BrowserWindow | null,
  onCopied: (img: Electron.NativeImage) => void
): Promise<boolean> {
  if (contents.isDestroyed()) return false
  let probed: { src: string; width: number; height: number } | null = null
  const directSrc = opts.srcURL || ((probed = await probeImageAt(contents, opts.x, opts.y, opts.frameURL))?.src ?? '')
  if (directSrc) {
    const img = await resolveImageBySrc(contents, directSrc, opts.frameURL ?? '', hostWin)
    if (img && !img.isEmpty()) {
      const png = img.toPNG()
      if (await writePngClipboard(png)) {
        onCopied(img)
        return true
      }
    }
  }

  // Запасной путь через Chromium: координаты обязательно целые, иначе Electron бросает TypeError.
  // Сравниваем SHA-256 буфера до и после, чтобы не выдать чужую старую картинку за новую,
  // но при повторном копировании той же картинки с совпадающими размерами не крутим цикл 3 с впустую.
  const prev = await clipboardPngHashAndImage()
  if (prev && !probed) {
    probed = await probeImageAt(contents, opts.x, opts.y, opts.frameURL)
  }
  const prevSize = prev?.img.getSize()
  const sameDimsAsPrev =
    !!prevSize &&
    !!probed &&
    Math.abs(prevSize.width - probed.width) <= 1 &&
    Math.abs(prevSize.height - probed.height) <= 1

  const ix = Math.round(opts.x)
  const iy = Math.round(opts.y)
  try {
    contents.copyImageAt(ix, iy)
  } catch {
    return false
  }
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 60))
    if (contents.isDestroyed()) return false
    const now = await clipboardPngHashAndImage()
    if (!now) continue
    if (!prev || now.hash !== prev.hash) {
      onCopied(now.img)
      return true
    }
    if (sameDimsAsPrev && i >= 4) {
      onCopied(now.img)
      return true
    }
  }
  return false
}
