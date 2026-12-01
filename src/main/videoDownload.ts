// Прямое скачивание видео со страницы по ПКМ (Pinterest, YouTube, TikTok, Instagram, X, Reddit,
// VK, Vimeo, HLS/DASH и любые сайты с <video>). Работает в три уровня:
//   1) прямой файл (<video src="…mp4"> / plain blob: / перехваченный .mp4/.webm) — сразу через сессию вкладки;
//   2) yt-dlp по адресу пина/поста/страницы (через ретранслятор и куки вкладки, с живым прогрессом);
//   3) перехваченный сетью поток (.m3u8 / .mpd / .mp4), сопоставленный с poster/вкладкой.
// Загрузка живёт в общем списке загрузок Masaki (кольцо прогресса, отмена, история, «открыть»).

import { app, type WebContents, type WebFrameMain } from 'electron'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { fileURLToPath } from 'url'
import type { CopiedInfo, PageVideoHint } from '../shared/types'
import { startCustomDownload, uniqueDownloadPath, type CustomDownloadHandle } from './downloads'
import { buildRefererCandidates, fetchWithSession, type SessionFetchResponse } from './sessionFetch'
import { ensureYtDlp, generalRelayFor, siteCookieFile, ytdlpDir } from './ytdlp'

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
  contents: WebContents,
  url: string,
  referer: string,
  baseName: string,
  dl: CustomDownloadHandle,
  signal: AbortSignal
): Promise<{ path: string; size: number; mime: string } | null> {
  const referers = buildRefererCandidates(url, referer)
  const ua = contents.getUserAgent()

  let res: SessionFetchResponse | null = null
  for (const ref of referers) {
    try {
      const headers: Record<string, string> = { Accept: '*/*' }
      if (ua) headers['User-Agent'] = ua
      if (ref) headers.Referer = ref

      const r = await fetchWithSession(contents.session, url, {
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
  const finalPath = uniqueDownloadPath(baseName + ext)
  const partPath = finalPath + '.masakipart'
  const mime = ct.startsWith('video/') ? ct : mimeFromExt(ext)
  dl.update({ filename: path.basename(finalPath), filePath: finalPath, total, mime })

  const out = fs.createWriteStream(partPath)
  const reader = res.body.getReader()
  let received = 0
  try {
    for (;;) {
      if (signal.aborted) throw new Error('отменено')
      const { done, value } = await reader.read()
      if (done) break
      if (!value || !value.length) continue
      const buf = Buffer.from(value)
      if (!out.write(buf)) {
        await new Promise<void>((resolve, reject) => {
          out.once('drain', resolve)
          out.once('error', reject)
        })
      }
      received += buf.length
      dl.update({ received, total })
    }
    await new Promise<void>((resolve, reject) => {
      out.end(() => resolve())
      out.once('error', reject)
    })
    if (received < 1024) {
      fs.rmSync(partPath, { force: true })
      return null
    }
    fs.renameSync(partPath, finalPath)
    return { path: finalPath, size: received, mime }
  } catch (e) {
    out.destroy()
    res.cancel()
    await reader.cancel().catch(() => undefined)
    fs.rmSync(partPath, { force: true })
    if (signal.aborted) throw e
    return null
  }
}

/** Обычный (не MSE) blob: URL — например, Telegram Web или предпросмотр файла прямо во вкладке. */
async function downloadPlainBlob(
  contents: WebContents,
  blobUrl: string,
  frameUrl: string,
  baseName: string,
  dl: CustomDownloadHandle
): Promise<{ path: string; size: number; mime: string } | null> {
  const frame = findFrame(contents, frameUrl)
  if (!frame) return null
  try {
    // Для MediaSource-блобов (YouTube, Pinterest HLS) fetch мгновенно отклоняет с TypeError — без задержек.
    const res = (await frame.executeJavaScript(
      `((u) => fetch(u).then(async (r) => {
        if (!r.ok) return null;
        const b = await r.blob();
        if (!b || b.size < 1024 || b.size > ${120 * 1024 * 1024}) return null;
        const data = await new Promise((resolve) => {
          const fr = new FileReader();
          fr.onload = () => resolve(typeof fr.result === 'string' ? fr.result : null);
          fr.onerror = () => resolve(null);
          fr.readAsDataURL(b);
        });
        return data ? { data, type: b.type || 'video/mp4' } : null;
      }).catch(() => null))(${JSON.stringify(blobUrl)})`
    )) as { data: string; type: string } | null
    if (!res?.data) return null
    const idx = res.data.indexOf(',')
    if (idx < 0) return null
    const bytes = Buffer.from(res.data.slice(idx + 1), 'base64')
    if (bytes.length < 1024) return null
    const ext = extFromMimeOrUrl(res.type, '')
    const finalPath = uniqueDownloadPath(baseName + ext)
    fs.writeFileSync(finalPath, bytes)
    const mime = res.type.startsWith('video/') ? res.type : mimeFromExt(ext)
    dl.update({ filename: path.basename(finalPath), filePath: finalPath, received: bytes.length, total: bytes.length, mime })
    return { path: finalPath, size: bytes.length, mime }
  } catch {
    return null
  }
}

/** Скачать видео через встроенный yt-dlp (поддерживает Pinterest, YouTube, Reels, X, Reddit, HLS, DASH…). */
async function downloadViaYtDlp(
  contents: WebContents,
  targetUrl: string,
  referer: string,
  baseName: string,
  dl: CustomDownloadHandle,
  registerChild: (child: ChildProcess | null) => void,
  signal: AbortSignal
): Promise<{ path: string; size: number; mime: string }> {
  if (signal.aborted) throw new Error('отменено')
  const exe = await ensureYtDlp()
  if (signal.aborted) throw new Error('отменено')

  const loopback = isLoopbackUrl(targetUrl)
  const ses = contents.session
  const proxy = loopback ? null : await generalRelayFor(ses)
  const cookies = loopback ? null : await siteCookieFile(ses, [targetUrl, referer])
  const stageDir = path.join(app.getPath('downloads'), `.masaki-video-${crypto.randomBytes(6).toString('hex')}`)
  fs.mkdirSync(stageDir, { recursive: true })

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
    '--user-agent',
    contents.getUserAgent(),
    '--',
    targetUrl
  ]

  try {
    const resultFile = await new Promise<string>((resolve, reject) => {
      if (signal.aborted) return reject(new Error('отменено'))
      const child = spawn(exe, args, { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, windowsHide: true })
      registerChild(child)
      let outBuf = ''
      let errBuf = ''
      let printedFile = ''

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
        try {
          child.kill()
        } catch {
          // уже завершился
        }
      }
      signal.addEventListener('abort', onAbort, { once: true })
      child.on('error', (e) => {
        signal.removeEventListener('abort', onAbort)
        registerChild(null)
        reject(e)
      })
      child.on('close', (code) => {
        signal.removeEventListener('abort', onAbort)
        registerChild(null)
        if (outBuf) parseLine(outBuf)
        if (signal.aborted) return reject(new Error('отменено'))
        if (code === 0) {
          if (printedFile && fs.existsSync(printedFile)) return resolve(printedFile)
          const files = fs
            .readdirSync(stageDir)
            .filter((f) => !f.endsWith('.part') && !f.endsWith('.ytdl'))
            .map((f) => path.join(stageDir, f))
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
    const finalPath = uniqueDownloadPath(baseName + ext)
    fs.renameSync(resultFile, finalPath)
    const size = fs.statSync(finalPath).size
    return { path: finalPath, size, mime: mimeFromExt(ext) }
  } finally {
    registerChild(null)
    if (cookies) fs.rmSync(cookies, { force: true })
    fs.rmSync(stageDir, { recursive: true, force: true })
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
  const pageUrl = hint.pageUrl || contents.getURL()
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
    wcId: contents.id,
    onCancel: () => {
      controller.abort()
      try {
        activeChild?.kill()
      } catch {
        // уже завершён
      }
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
    if (hint.src.startsWith('file:') && (pageUrl.startsWith('file:') || contents.getURL().startsWith('file:'))) {
      const srcPath = fileURLToPath(hint.src)
      if (fs.existsSync(srcPath)) {
        const ext = path.extname(srcPath) || '.mp4'
        const finalPath = uniqueDownloadPath(baseName + ext)
        await fs.promises.copyFile(srcPath, finalPath)
        const size = (await fs.promises.stat(finalPath)).size
        return finish({ path: finalPath, size, mime: mimeFromExt(ext) })
      }
    }

    // 1. Прямые адреса на самом <video> / <source>.
    const directCandidates = [hint.src, ...(hint.sources ?? [])].filter((u) => /^https?:\/\//i.test(u))
    for (const u of directCandidates) {
      if (controller.signal.aborted) return false
      if (HLS_EXT.test(u) || DASH_EXT.test(u)) {
        try {
          return finish(await downloadViaYtDlp(contents, u, pageUrl, baseName, dl, (c) => (activeChild = c), controller.signal))
        } catch (e) {
          if (controller.signal.aborted) return false
          lastError = (e as Error).message
        }
      } else {
        const direct = await downloadDirectStream(contents, u, pageUrl, baseName, dl, controller.signal)
        if (direct) return finish(direct)
      }
    }

    // 2. Обычный blob: (не MediaSource) — Telegram Web, локальные редакторы, предпросмотр файлов.
    if (hint.src.startsWith('blob:')) {
      const blobRes = await downloadPlainBlob(contents, hint.src, hint.pageUrl, baseName, dl)
      if (blobRes) return finish(blobRes)
    }

    // 3. Перехваченные сетью медиа-потоки этой вкладки, отсортированные по совпадению с обложкой и типу.
    const tokens = idTokens(hint.poster)
    const sniffed = [...(tabMedia.get(contents.id) ?? [])]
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
      const direct = await downloadDirectStream(contents, exactFile.item.url, pageUrl, baseName, dl, controller.signal)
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
        return finish(await downloadViaYtDlp(contents, u, pageUrl, baseName, dl, (c) => (activeChild = c), controller.signal))
      } catch (e) {
        if (controller.signal.aborted) return false
        lastError = (e as Error).message
      }
    }

    // 5. Запасной путь — перехваченные сетью .mp4/.webm/.m3u8/.mpd этой вкладки (работает на любых сайтах).
    for (const { item } of sniffed.slice(0, 4)) {
      if (controller.signal.aborted) return false
      if (item.kind === 'file') {
        const direct = await downloadDirectStream(contents, item.url, pageUrl, baseName, dl, controller.signal)
        if (direct) return finish(direct)
      } else {
        try {
          return finish(await downloadViaYtDlp(contents, item.url, pageUrl, baseName, dl, (c) => (activeChild = c), controller.signal))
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
