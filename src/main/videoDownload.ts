// Прямое скачивание видео со страницы по ПКМ (Pinterest, YouTube, TikTok, Instagram, X, Reddit,
// VK, Vimeo, HLS/DASH и любые сайты с <video>). Работает в три уровня:
//   1) прямой файл (<video src="…mp4"> / plain blob: / перехваченный .mp4/.webm) — сразу через сессию вкладки;
//   2) yt-dlp по адресу пина/поста/страницы (через ретранслятор и куки вкладки, с живым прогрессом);
//   3) перехваченный сетью поток (.m3u8 / .mpd / .mp4), сопоставленный с poster/вкладкой.
// Загрузка живёт в общем списке загрузок Masaki (кольцо прогресса, отмена, история, «открыть»).

import type { Session, WebContents, WebFrameMain } from 'electron'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type { CopiedInfo, PageVideoHint } from '../shared/types'
import { getDownloadDir, startCustomDownload, type CustomDownloadHandle } from './downloads'
import { buildRefererCandidates, fetchWithSession, type SessionFetchResponse } from './sessionFetch'
import { ensureYtDlp, generalRelayFor, killProcessTree, siteCookieFile, trackChild, trackTempFile, ytdlpDir } from './ytdlp'

const CHUNK_IDLE_TIMEOUT_MS = 30_000
const BLOB_TIMEOUT_MS = 30_000
const MAX_BLOB_BYTES = 64 * 1024 * 1024
const YTDLP_MAX_TIMEOUT_MS = 15 * 60_000

const pathKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)
const inFlightPaths = new Set<string>()

/** Выбрать уникальный целевой путь в зафиксированной папке загрузок и зарезервировать его до завершения записи. */
function reserveUniquePath(dir: string, name: string): { filePath: string; release: () => void } {
  const ext = path.extname(name)
  const base = path.basename(name, ext)
  let candidate = path.join(dir, name)
  for (let i = 1; fs.existsSync(candidate) || inFlightPaths.has(pathKey(candidate)); i++) {
    candidate = path.join(dir, `${base} (${i})${ext}`)
  }
  const key = pathKey(candidate)
  inFlightPaths.add(key)
  let released = false
  return {
    filePath: candidate,
    release: () => {
      if (released) return
      released = true
      inFlightPaths.delete(key)
    }
  }
}

/** Перемещение файла с откатом на копирование+удаление при EXDEV (смена диска) или блокировке. */
async function moveFile(src: string, dst: string): Promise<void> {
  try {
    await fs.promises.rename(src, dst)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code
    if (code === 'EXDEV' || code === 'EPERM' || code === 'EACCES') {
      await fs.promises.copyFile(src, dst)
      await fs.promises.rm(src, { force: true }).catch(() => undefined)
      return
    }
    throw err
  }
}

export interface SniffedMedia {
  url: string
  kind: 'file' | 'hls' | 'dash'
  mime: string
  contentLength: number
  time: number
}

const MAX_SNIFFED = 30
const tabMedia = new Map<number, SniffedMedia[]>()

const VIDEO_EXT = /\.(mp4|webm|m4v|mov|ogv|mkv)(?:$|[?#])/i
const HLS_EXT = /\.m3u8(?:$|[?#])/i
const DASH_EXT = /\.mpd(?:$|[?#])/i
const SEGMENT_URL = /(\.(ts|m4s|m4a|cmfv|cmfa)(?:$|[?#])|\/init\.mp4(?:$|[?#])|[?&](range|bytestart|byteend|sq)=|googlevideo\.com\/videoplayback)/i

function headerValue(headers: Record<string, string[]> | undefined, name: string): string {
  if (!headers) return ''
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === name && Array.isArray(v) && v.length) return String(v[0])
  }
  return ''
}

/**
 * Пассивный наблюдатель onResponseStarted: запоминает видеопотоки (.m3u8, .mpd, .mp4, .webm) вкладки,
 * чтобы можно было скачать видео даже на сайтах без поддержки yt-dlp или при blob:/MSE плеере.
 */
export function noteMediaResponse(details: Electron.OnResponseStartedListenerDetails): void {
  const rt = details.resourceType
  if (rt === 'image' || rt === 'stylesheet' || rt === 'script' || rt === 'font' || rt === 'ping' || rt === 'cspReport') return
  const wcId = details.webContentsId
  if (typeof wcId !== 'number' || wcId < 0) return
  if (details.statusCode < 200 || details.statusCode >= 300) return
  const url = details.url
  if (!/^https?:\/\//i.test(url) || SEGMENT_URL.test(url)) return

  const ct = headerValue(details.responseHeaders, 'content-type').split(';')[0].trim().toLowerCase()
  const cl = Number(headerValue(details.responseHeaders, 'content-length')) || 0

  let kind: SniffedMedia['kind'] | null = null
  if (ct === 'application/vnd.apple.mpegurl' || ct === 'application/x-mpegurl' || ct === 'audio/mpegurl' || HLS_EXT.test(url)) {
    kind = 'hls'
  } else if (ct === 'application/dash+xml' || DASH_EXT.test(url)) {
    kind = 'dash'
  } else if (
    (ct.startsWith('video/') && ct !== 'video/mp2t' && ct !== 'video/mp2p') ||
    (VIDEO_EXT.test(url) && (!ct || ct === 'application/octet-stream' || ct === 'binary/octet-stream'))
  ) {
    // Отсекаем крошечные куски-заголовки (< 16 КБ) без потери полноценных роликов без Content-Length.
    if (cl > 0 && cl < 16_384) return
    kind = 'file'
  }
  if (!kind) return

  let list = tabMedia.get(wcId)
  if (!list) {
    list = []
    tabMedia.set(wcId, list)
  }
  const existing = list.findIndex((x) => x.url === url)
  const entry: SniffedMedia = { url, kind, mime: ct, contentLength: cl, time: Date.now() }
  if (existing >= 0) list.splice(existing, 1)
  list.push(entry)
  if (list.length > MAX_SNIFFED) list.splice(0, list.length - MAX_SNIFFED)
}

export function clearTabMedia(wcId: number): void {
  tabMedia.delete(wcId)
}

let ffmpegChecked: boolean | null = null
function hasFfmpeg(): boolean {
  if (ffmpegChecked !== null) return ffmpegChecked
  const local = path.join(ytdlpDir(), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  if (fs.existsSync(local)) {
    ffmpegChecked = true
    return true
  }
  const res = spawnSync(process.platform === 'win32' ? 'where.exe' : 'which', ['ffmpeg'], { windowsHide: true, timeout: 2500 })
  ffmpegChecked = res.status === 0
  return ffmpegChecked
}

function sanitizeBaseName(raw: string, fallback = 'video'): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\.+$/, '')
    .slice(0, 90)
    .trim()
  return cleaned || fallback
}

function extFromMimeOrUrl(mime: string, url: string): string {
  const m = mime.toLowerCase()
  if (m.includes('webm')) return '.webm'
  if (m.includes('quicktime')) return '.mov'
  if (m.includes('matroska')) return '.mkv'
  if (m.includes('ogg')) return '.ogv'
  if (m.includes('mp4') || m.includes('m4v')) return '.mp4'
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase()
    if (['.mp4', '.webm', '.mov', '.m4v', '.mkv', '.ogv'].includes(ext)) return ext
  } catch {
    // оставляем .mp4 по умолчанию
  }
  return '.mp4'
}

function mimeFromExt(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.webm':
      return 'video/webm'
    case '.mov':
      return 'video/quicktime'
    case '.mkv':
      return 'video/x-matroska'
    case '.ogv':
      return 'video/ogg'
    default:
      return 'video/mp4'
  }
}

/** Токены-идентификаторы (>= 10 символов) из URL обложки — на Pinterest совпадают с хешем видеопотока. */
function idTokens(rawUrl: string): string[] {
  if (!rawUrl) return []
  try {
    const u = new URL(rawUrl)
    return u.pathname
      .split(/[/.\\-_]+/)
      .filter((t) => t.length >= 10 && /^[a-z0-9]+$/i.test(t) && !/^(originals|thumbnails|videos|images|default)$/i.test(t))
  } catch {
    return []
  }
}

/** Похожа ли ссылка карточки в ленте на конкретный пост/пин/ролик (Pinterest, Reels, X, Reddit, YouTube…). */
const POST_LINK = /\/(pin|reel|reels|p|status|shorts|video|videos|clip|clips|comments|v|tv|watch)\b|[?&]v=[\w-]{6,}/i

function looksLikeFeedRoot(url: string): boolean {
  try {
    const u = new URL(url)
    return u.pathname === '/' || /^\/(home|feed|explore|search|ideas|following)\/?$/i.test(u.pathname)
  } catch {
    return false
  }
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname.toLowerCase()
    return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]'
  } catch {
    return false
  }
}

function findFrame(contents: WebContents, frameUrl: string): WebFrameMain | null {
  try {
    const main = contents.mainFrame
    if (!main) return null
    if (!frameUrl) return main
    return main.framesInSubtree.find((f) => f.url === frameUrl) ?? main
  } catch {
    return null
  }
}

/** Прямое потоковое скачивание файла видео через сессию вкладки (или defaultSession + куки при webRequest-расширениях). */
async function downloadDirectStream(
  ses: Session,
  ua: string,
  downloadDir: string,
  url: string,
  referer: string,
  baseName: string,
  dl: CustomDownloadHandle,
  signal: AbortSignal
): Promise<{ path: string; size: number; mime: string } | null> {
  const referers = buildRefererCandidates(url, referer)

  let res: SessionFetchResponse | null = null
  for (const ref of referers) {
    try {
      const headers: Record<string, string> = { Accept: '*/*' }
      if (ua) headers['User-Agent'] = ua
      if (ref) headers.Referer = ref

      const r = await fetchWithSession(ses, url, {
        headers,
        timeoutMs: 20_000,
        signal
      })
      if (r.ok) {
        res = r
        break
      }
      const status = r.status
      r.cancel()
      if (status !== 400 && status !== 401 && status !== 403 && status !== 431) return null
    } catch {
      if (signal.aborted) throw new Error('отменено')
      return null
    }
  }
  if (!res || !res.body) return null

  const ct = res.contentType
  // Если сервер вместо видео отдал HTML или плейлист — передадим адрес дальше в yt-dlp.
  if (ct.startsWith('text/') || ct.includes('mpegurl') || ct.includes('dash+xml') || ct.includes('json')) {
    res.cancel()
    return null
  }
  const total = res.contentLength
  const ext = extFromMimeOrUrl(ct, url)
  const reserved = reserveUniquePath(downloadDir, baseName + ext)
  const finalPath = reserved.filePath
  const partPath = `${finalPath}.${crypto.randomBytes(6).toString('hex')}.masakipart`
  const untrackPart = trackTempFile(partPath)
  const mime = ct.startsWith('video/') ? ct : mimeFromExt(ext)
  dl.update({ filename: path.basename(finalPath), filePath: finalPath, total, mime })

  const out = fs.createWriteStream(partPath)
  let streamError: Error | null = null
  out.on('error', (err) => {
    streamError = err
  })
  const reader = res.body.getReader()
  let received = 0

  const readChunkWithTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('таймаут потока видео')), CHUNK_IDLE_TIMEOUT_MS)
          timer.unref?.()
        })
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  try {
    for (;;) {
      if (signal.aborted) throw new Error('отменено')
      if (streamError) throw streamError
      const { done, value } = await readChunkWithTimeout()
      if (done) break
      if (!value || !value.length) continue
      const buf = Buffer.from(value)
      if (!out.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          const onDrain = (): void => {
            out.off('error', onErr)
            resolve()
          }
          const onErr = (err: Error): void => {
            out.off('drain', onDrain)
            reject(err)
          }
          out.once('drain', onDrain)
          out.once('error', onErr)
        })
      }
      received += buf.length
      dl.update({ received, total })
    }
    if (streamError) throw streamError
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.once('error', reject)
    })
    if (received < 1024) {
      try {
        fs.rmSync(partPath, { force: true })
      } catch {
        // игнорируем
      }
      return null
    }
    await moveFile(partPath, finalPath)
    return { path: finalPath, size: received, mime }
  } catch (e) {
    out.destroy()
    res.cancel()
    await reader.cancel().catch(() => undefined)
    try {
      fs.rmSync(partPath, { force: true })
    } catch {
      // игнорируем
    }
    if (signal.aborted) throw e
    return null
  } finally {
    untrackPart()
    reserved.release()
  }
}

/** Обычный (не MSE) blob: URL — например, Telegram Web или предпросмотр файла прямо во вкладке. */
async function downloadPlainBlob(
  contents: WebContents,
  downloadDir: string,
  blobUrl: string,
  frameUrl: string,
  baseName: string,
  dl: CustomDownloadHandle,
  signal: AbortSignal
): Promise<{ path: string; size: number; mime: string } | null> {
  if (signal.aborted || contents.isDestroyed()) return null
  const frame = findFrame(contents, frameUrl)
  if (!frame) return null
  let reserved: { filePath: string; release: () => void } | null = null
  try {
    // Для MediaSource-блобов (YouTube, Pinterest HLS) fetch мгновенно отклоняет с TypeError — без задержек.
    const res = await new Promise<{ data: string; type: string } | null>((resolve) => {
      let settled = false
      const done = (v: { data: string; type: string } | null): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onCancel)
        if (!contents.isDestroyed()) contents.removeListener('destroyed', onCancel)
        resolve(v)
      }
      const onCancel = (): void => done(null)
      const timer = setTimeout(onCancel, BLOB_TIMEOUT_MS)
      timer.unref?.()
      signal.addEventListener('abort', onCancel, { once: true })
      contents.once('destroyed', onCancel)
      void frame
        .executeJavaScript(
          `((u) => fetch(u, { signal: AbortSignal.timeout(20000) }).then(async (r) => {
        if (!r.ok) return null;
        const b = await r.blob();
        if (!b || b.size < 1024 || b.size > ${MAX_BLOB_BYTES}) return null;
        const data = await new Promise((resolve) => {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : null);
          fr.onerror = () => resolve(null);
          fr.readAsDataURL(b);
        });
        return data ? { data, type: b.type || 'video/mp4' } : null;
      }).catch(() => null))(${JSON.stringify(blobUrl)})`
        )
        .then((val) => done((val as { data: string; type: string } | null) ?? null))
        .catch(() => done(null))
    })
    if (signal.aborted || !res?.data) return null
    const idx = res.data.indexOf(',')
    if (idx < 0) return null
    const bytes = Buffer.from(res.data.slice(idx + 1), 'base64')
    if (bytes.length < 1024 || bytes.length > MAX_BLOB_BYTES) return null
    const ext = extFromMimeOrUrl(res.type, '')
    reserved = reserveUniquePath(downloadDir, baseName + ext)
    const finalPath = reserved.filePath
    await fs.promises.writeFile(finalPath, bytes)
    const mime = res.type.startsWith('video/') ? res.type : mimeFromExt(ext)
    dl.update({ filename: path.basename(finalPath), filePath: finalPath, received: bytes.length, total: bytes.length, mime })
    return { path: finalPath, size: bytes.length, mime }
  } catch {
    return null
  } finally {
    reserved?.release()
  }
}

/** Скачать видео через встроенный yt-dlp (поддерживает Pinterest, YouTube, Reels, X, Reddit, HLS, DASH…). */
async function downloadViaYtDlp(
  ses: Session,
  ua: string,
  downloadDir: string,
  targetUrl: string,
  referer: string,
  baseName: string,
  dl: CustomDownloadHandle,
  registerChild: (child: ChildProcess | null) => void,
  signal: AbortSignal
): Promise<{ path: string; size: number; mime: string }> {
  let cookies: string | null = null
  let untrackCookies: (() => void) | null = null
  let stageDir: string | null = null
  let untrackStage: (() => void) | null = null
  let reserved: { filePath: string; release: () => void } | null = null

  try {
    if (signal.aborted) throw new Error('отменено')
    const exe = await ensureYtDlp()
    if (signal.aborted) throw new Error('отменено')

    const loopback = isLoopbackUrl(targetUrl)
    const proxy = loopback ? null : await generalRelayFor(ses)
    if (signal.aborted) throw new Error('отменено')
    cookies = loopback ? null : await siteCookieFile(ses, [targetUrl, referer])
    if (cookies) untrackCookies = trackTempFile(cookies)
    if (signal.aborted) throw new Error('отменено')

    stageDir = path.join(downloadDir, `.masaki-video-${crypto.randomBytes(6).toString('hex')}`)
    fs.mkdirSync(stageDir, { recursive: true })
    untrackStage = trackTempFile(stageDir)

    const ffmpeg = hasFfmpeg()
    const formatArgs = ffmpeg
      ? ['-f', 'bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b', '--merge-output-format', 'mp4']
      : ['-f', 'best[ext=mp4][vcodec!=none][acodec!=none]/best[vcodec!=none][acodec!=none]/best[ext=mp4]/best', '--downloader', 'm3u8:native']

    const args = [
      '--ignore-config',
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--socket-timeout',
      '20',
      '--retries',
      '3',
      '--fragment-retries',
      '5',
      ...formatArgs,
      '--js-runtimes',
      `node:${process.execPath}`,
      '--cache-dir',
      path.join(ytdlpDir(), 'cache'),
      '--progress-template',
      'download:MASAKI_PROG|%(progress.downloaded_bytes)s|%(progress.total_bytes)s|%(progress.total_bytes_estimate)s',
      '--print',
      'after_move:MASAKI_FILE|%(filepath)s',
      '-o',
      path.join(stageDir, 'video.%(ext)s'),
      ...(proxy ? ['--proxy', proxy] : []),
      ...(cookies ? ['--cookies', cookies] : []),
      ...(/^https?:/i.test(referer) ? ['--referer', referer] : []),
      ...(ua ? ['--user-agent', ua] : []),
      '--',
      targetUrl
    ]

    const activeStageDir = stageDir
    const resultFile = await new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('отменено'))
      const child = spawn(exe, args, {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        windowsHide: true,
        detached: process.platform !== 'win32'
      })
      const untrackChild = trackChild(child)
      registerChild(child)
      let outBuf = ''
      let errBuf = ''
      let printedFile = ''
      let timedOut = false

      const parseLine = (line: string): void => {
        const trimmed = line.trim()
        if (trimmed.startsWith('MASAKI_PROG|')) {
          const [, dlS, totS, estS] = trimmed.split('|')
          const received = Number(dlS)
          const total = Number(totS) || Number(estS) || 0
          if (Number.isFinite(received) && received >= 0) dl.update({ received, total })
        } else if (trimmed.startsWith('MASAKI_FILE|')) {
          const fp = trimmed.slice('MASAKI_FILE|'.length).trim()
          if (fp) printedFile = fp
        }
      }

      child.stdout.on('data', (chunk: Buffer) => {
        outBuf += chunk.toString('utf8')
        const lines = outBuf.split(/\r?\n/)
        outBuf = lines.pop() ?? ''
        for (const l of lines) parseLine(l)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        errBuf += chunk.toString('utf8')
      })
      const onAbort = (): void => {
        killProcessTree(child)
      }
      const timeoutTimer = setTimeout(() => {
        timedOut = true
        killProcessTree(child)
      }, YTDLP_MAX_TIMEOUT_MS)
      timeoutTimer.unref?.()
      signal.addEventListener('abort', onAbort, { once: true })
      child.on('error', (e) => {
        clearTimeout(timeoutTimer)
        signal.removeEventListener('abort', onAbort)
        untrackChild()
        registerChild(null)
        reject(e)
      })
      child.on('close', (code) => {
        clearTimeout(timeoutTimer)
        signal.removeEventListener('abort', onAbort)
        untrackChild()
        registerChild(null)
        if (outBuf) parseLine(outBuf)
        if (signal.aborted) return reject(new Error('отменено'))
        if (timedOut) return reject(new Error('превышено время скачивания видео'))
        if (code === 0) {
          if (printedFile && fs.existsSync(printedFile)) return resolve(printedFile)
          const files = fs
            .readdirSync(activeStageDir)
            .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
            .map((f) => path.join(activeStageDir, f))
          if (files.length) return resolve(files[0])
        }
        const errLine =
          errBuf
            .split('\n')
            .reverse()
            .find((l) => l.startsWith('ERROR')) ?? `yt-dlp завершился с кодом ${code}`
        reject(new Error(errLine.replace(/^ERROR:\s*(\[[^\]]+\]\s*[\w-]*:\s*)?/, '').slice(0, 200)))
      })
    })

    const ext = path.extname(resultFile) || '.mp4'
    reserved = reserveUniquePath(downloadDir, baseName + ext)
    const finalPath = reserved.filePath
    await moveFile(resultFile, finalPath)
    const size = (await fs.promises.stat(finalPath)).size
    return { path: finalPath, size, mime: mimeFromExt(ext) }
  } finally {
    registerChild(null)
    reserved?.release()
    if (cookies) {
      try {
        fs.rmSync(cookies, { force: true })
      } catch {
        // игнорируем
      }
      untrackCookies?.()
    }
    if (stageDir) {
      try {
        fs.rmSync(stageDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
      } catch {
        // игнорируем
      }
      untrackStage?.()
    }
  }
}

/**
 * Скачать видео, по которому кликнули ПКМ. Возвращает true при успехе.
 * Ход загрузки сразу появляется в кнопке загрузок / доке / masaki://downloads.
 */
export async function downloadPageVideo(
  contents: WebContents,
  hint: PageVideoHint,
  onToast: (c: CopiedInfo) => void
): Promise<boolean> {
  if (contents.isDestroyed()) return false
  // Фиксируем контекст вкладки и папку загрузок до первого await — закрытие вкладки или смена настроек не сломает процесс.
  const ses = contents.session
  const ua = contents.getUserAgent()
  const initialUrl = contents.getURL()
  const downloadDir = getDownloadDir()
  const wcId = contents.id

  const pageUrl = hint.pageUrl || initialUrl
  const hostFallback = (() => {
    try {
      return new URL(hint.linkUrl || pageUrl).hostname.replace(/^www\./, '') + ' video'
    } catch {
      return 'video'
    }
  })()
  const baseName = sanitizeBaseName(hint.title || '', sanitizeBaseName(hostFallback, 'video'))
  const displayUrl = (hint.src && /^https?:\/\//i.test(hint.src) ? hint.src : '') || hint.linkUrl || pageUrl

  const controller = new AbortController()
  let activeChild: ChildProcess | null = null
  const dl = startCustomDownload({
    filename: baseName + '.mp4',
    url: displayUrl,
    pageUrl: hint.linkUrl || pageUrl,
    mime: 'video/mp4',
    wcId,
    onCancel: () => {
      controller.abort()
      killProcessTree(activeChild)
    }
  })

  const finish = (res: { path: string; size: number; mime: string }): true => {
    dl.finish(res.path, res.size, res.mime)
    onToast({ title: 'Видео скачано', text: path.basename(res.path) })
    return true
  }

  let lastError = 'Не удалось определить поток видео'

  try {
    // 0. Локальный файл (file:// — только если сама страница открыта по file://).
    if (hint.src.startsWith('file:') && (pageUrl.startsWith('file:') || initialUrl.startsWith('file:'))) {
      const srcPath = fileURLToPath(hint.src)
      if (fs.existsSync(srcPath)) {
        const ext = path.extname(srcPath) || '.mp4'
        const reserved = reserveUniquePath(downloadDir, baseName + ext)
        try {
          await fs.promises.copyFile(srcPath, reserved.filePath)
          const size = (await fs.promises.stat(reserved.filePath)).size
          return finish({ path: reserved.filePath, size, mime: mimeFromExt(ext) })
        } finally {
          reserved.release()
        }
      }
    }

    // 1. Прямые адреса на самом <video> / <source>.
    const directCandidates = [hint.src, ...(hint.sources ?? [])].filter((u) => /^https?:\/\//i.test(u))
    for (const u of directCandidates) {
      if (controller.signal.aborted) return false
      if (HLS_EXT.test(u) || DASH_EXT.test(u)) {
        try {
          return finish(await downloadViaYtDlp(ses, ua, downloadDir, u, pageUrl, baseName, dl, (c) => (activeChild = c), controller.signal))
        } catch (e) {
          if (controller.signal.aborted) return false
          lastError = (e as Error).message
        }
      } else {
        const direct = await downloadDirectStream(ses, ua, downloadDir, u, pageUrl, baseName, dl, controller.signal)
        if (direct) return finish(direct)
      }
    }

    // 2. Обычный blob: (не MediaSource) — Telegram Web, локальные редакторы, предпросмотр файлов.
    if (hint.src.startsWith('blob:')) {
      const blobRes = await downloadPlainBlob(contents, downloadDir, hint.src, hint.pageUrl, baseName, dl, controller.signal)
      if (blobRes) return finish(blobRes)
    }

    // 3. Перехваченные сетью медиа-потоки этой вкладки, отсортированные по совпадению с обложкой и типу.
    const tokens = idTokens(hint.poster)
    const sniffed = [...(tabMedia.get(wcId) ?? [])]
      .map((item) => {
        const posterMatch = tokens.some((t) => item.url.includes(t))
        let score = posterMatch ? 1000 : 0
        if (item.kind === 'file') score += 200 + Math.min(80, Math.round(item.contentLength / (1024 * 1024)))
        else if (item.kind === 'hls') score += /master|playlist/i.test(item.url) ? 170 : 140
        else if (item.kind === 'dash') score += 120
        score += Math.min(50, Math.max(0, 50 - (Date.now() - item.time) / 10_000))
        return { item, posterMatch, score }
      })
      .sort((a, b) => b.score - a.score)

    // Если среди перехваченных уже есть прямой MP4/WebM точно от этой обложки (часто на Pinterest) — качаем мгновенно.
    const exactFile = sniffed.find((s) => s.posterMatch && s.item.kind === 'file')
    if (exactFile) {
      const direct = await downloadDirectStream(ses, ua, downloadDir, exactFile.item.url, pageUrl, baseName, dl, controller.signal)
      if (direct) return finish(direct)
    }

    // 4. yt-dlp по ссылке пина/поста (в ленте Pinterest/Instagram/X/Reddit) или по самой странице видео.
    const pageCandidates: string[] = []
    if (hint.linkUrl && /^https?:\/\//i.test(hint.linkUrl) && POST_LINK.test(hint.linkUrl)) {
      pageCandidates.push(hint.linkUrl)
    }
    if (/^https?:\/\//i.test(pageUrl) && !pageCandidates.includes(pageUrl)) {
      // На главной ленте без конкретной ссылки пропускаем общую страницу, если есть перехваченный поток с этой обложкой.
      const hasPosterStream = sniffed.some((s) => s.posterMatch)
      if (!(looksLikeFeedRoot(pageUrl) && (pageCandidates.length > 0 || hasPosterStream))) {
        pageCandidates.push(pageUrl)
      }
    }
    for (const u of pageCandidates) {
      if (controller.signal.aborted) return false
      try {
        return finish(await downloadViaYtDlp(ses, ua, downloadDir, u, pageUrl, baseName, dl, (c) => (activeChild = c), controller.signal))
      } catch (e) {
        if (controller.signal.aborted) return false
        lastError = (e as Error).message
      }
    }

    // 5. Запасной путь — перехваченные сетью .mp4/.webm/.m3u8/.mpd этой вкладки (работает на любых сайтах).
    for (const { item } of sniffed.slice(0, 4)) {
      if (controller.signal.aborted) return false
      if (item.kind === 'file') {
        const direct = await downloadDirectStream(ses, ua, downloadDir, item.url, pageUrl, baseName, dl, controller.signal)
        if (direct) return finish(direct)
      } else {
        try {
          return finish(await downloadViaYtDlp(ses, ua, downloadDir, item.url, pageUrl, baseName, dl, (c) => (activeChild = c), controller.signal))
        } catch (e) {
          if (controller.signal.aborted) return false
          lastError = (e as Error).message
        }
      }
    }
  } catch (e) {
    if (controller.signal.aborted) return false
    lastError = (e as Error).message || lastError
  }

  if (controller.signal.aborted) return false
  dl.fail()
  onToast({ title: 'Не удалось скачать видео', text: lastError.slice(0, 140) })
  return false
}
