import { app, nativeImage, type DownloadItem, type Session, type WebContents } from 'electron'
import fs from 'fs'
import path from 'path'
import type { DownloadInfo } from '../shared/types'
import { JsonFile } from './store'

// История загрузок, как chrome://downloads: что скачивали, когда и откуда — и есть ли файл ещё на диске.
// Сами файлы Masaki не трогает: «убрать из списка» стирает только запись.

/** Сколько записей помнить; старые уходят из списка, файлы остаются в папке. */
const KEEP = 50_000
const PROGRESS_THROTTLE_MS = 150
const PROGRESS_SAVE_MS = 5000
const EXIST_CONCURRENCY = 32
const file = new JsonFile<DownloadInfo[]>('downloads.json')
const STATES = new Set(['progressing', 'completed', 'cancelled', 'interrupted'])
const IMAGE = /\.(png|jpe?g|gif|webp|bmp|avif|heic|ico|tiff?)$/i

let list: DownloadInfo[] = []
/** Живые DownloadItem: interrupted бывает и до done — пока объект жив, загрузку ещё можно отменить. */
const items = new Map<string, { item: DownloadItem; info(): DownloadInfo }>()
/** Программные загрузки (например, видео по ПКМ через fetch/yt-dlp): живут в том же списке и прогрессе. */
const customItems = new Map<string, { cancel(): void }>()
const sourceTabs = new Map<string, number>()
let saveTimer: NodeJS.Timeout | undefined
let dirty = false
let customDownloadDir = ''
let askDownloadPath = false
const pendingSaveAs: { wcId?: number; url?: string; at: number }[] = []

export function setDownloadConfig(dir: string, askPath: boolean): void {
  customDownloadDir = typeof dir === 'string' ? dir.trim() : ''
  askDownloadPath = !!askPath
}

export function getSystemDownloadDir(): string {
  return app.getPath('downloads')
}

export function getDownloadDir(): string {
  if (process.env.MASAKI_DOWNLOADS) return process.env.MASAKI_DOWNLOADS
  if (customDownloadDir) {
    try {
      if (fs.existsSync(customDownloadDir) && fs.statSync(customDownloadDir).isDirectory()) {
        return customDownloadDir
      }
    } catch {
      // если путь недоступен (например, отмонтированный диск) — тихо падаем на системную папку
    }
  }
  return app.getPath('downloads')
}

/** Пометить ближайшую загрузку (из «Сохранить как…») для обязательного показа системного диалога. */
export function markNextSaveAs(wcId?: number, url?: string): void {
  const now = Date.now()
  while (pendingSaveAs.length && now - pendingSaveAs[0].at > 15_000) pendingSaveAs.shift()
  pendingSaveAs.push({ wcId, url, at: now })
}

function consumeSaveAs(wcId?: number, url?: string): boolean {
  const now = Date.now()
  for (let i = pendingSaveAs.length - 1; i >= 0; i--) {
    if (now - pendingSaveAs[i].at > 15_000) pendingSaveAs.splice(i, 1)
  }
  const idx = pendingSaveAs.findIndex((p) => (url && p.url === url) || (wcId != null && p.wcId === wcId))
  if (idx < 0) return false
  pendingSaveAs.splice(idx, 1)
  return true
}

export function tabHasDownload(wcId: number): boolean {
  return [...sourceTabs.values()].includes(wcId)
}

export function hasActiveDownloads(): boolean {
  return items.size > 0 || customItems.size > 0
}
const MAX_THUMBS = 200
const thumbs = new Map<string, string | null>()
const pendingThumbs = new Map<string, Promise<string | null>>()
let send: (d: DownloadInfo) => void = () => {}
let completed: (p: string) => void = () => {}
let incognito = (): boolean => false

function valid(d: unknown): d is DownloadInfo {
  const x = d as DownloadInfo
  return (
    !!x &&
    typeof x.id === 'string' &&
    typeof x.filename === 'string' &&
    typeof x.url === 'string' &&
    typeof x.path === 'string' &&
    STATES.has(x.state) &&
    Number.isFinite(x.received) &&
    Number.isFinite(x.total) &&
    Number.isFinite(x.startedAt)
  )
}

export async function initDownloads(hooks: {
  send(d: DownloadInfo): void
  completed(p: string): void
  isIncognito?: () => boolean
}): Promise<void> {
  send = hooks.send
  completed = hooks.completed
  incognito = hooks.isIncognito ?? (() => false)
  if (incognito()) {
    list = []
    return
  }
  const saved = await file.read()
  // Masaki закрылся посреди загрузки: она прервана, а объекта, который можно отменить, больше нет.
  list = (Array.isArray(saved) ? saved : [])
    .filter(valid)
    .slice(0, KEEP)
    .map((d) => ({ ...d, state: d.state === 'progressing' ? 'interrupted' : d.state, canCancel: false, paused: false, canResume: false, exists: undefined }))
}

function commitSave(): void {
  clearTimeout(saveTimer)
  saveTimer = undefined
  dirty = false
  if (incognito()) return
  file.write(
    list.slice(0, KEEP).map(({ exists: _, ...d }) => d),
    0
  )
}

export function flushDownloads(): void {
  if (incognito()) return
  if (dirty) commitSave()
  file.flushSync()
}

function scheduleSave(delay: number, keepExisting = false): void {
  if (incognito()) return
  dirty = true
  if (keepExisting && saveTimer) return
  clearTimeout(saveTimer)
  saveTimer = setTimeout(commitSave, delay)
}

function put(d: DownloadInfo, persist: 'now' | 'lifecycle' | 'progress' = 'lifecycle'): void {
  const i = list.findIndex((x) => x.id === d.id)
  if (i < 0) {
    list.unshift(d)
    if (list.length > KEEP) list.length = KEEP
  } else {
    list[i] = d
  }
  send(d)
  if (persist === 'progress') scheduleSave(PROGRESS_SAVE_MS, true)
  else scheduleSave(persist === 'now' ? 150 : 1000)
}

function uniquePath(dir: string, name: string): string {
  const ext = path.extname(name)
  const base = path.basename(name, ext)
  let candidate = path.join(dir, name)
  for (let i = 1; fs.existsSync(candidate); i++) candidate = path.join(dir, `${base} (${i})${ext}`)
  return candidate
}

/** Хост страницы, с которой скачали: подпись «откуда» понятнее адреса CDN. */
function hostOf(url: string): string | undefined {
  try {
    const u = new URL(url)
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.hostname.replace(/^www\./, '') : undefined
  } catch {
    return undefined
  }
}

export function trackDownload(item: DownloadItem, wc: WebContents | undefined): void {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const dir = getDownloadDir()
  const rawName = item.getFilename() || 'download'
  const target = uniquePath(dir, rawName)
  const saveAs = askDownloadPath || consumeSaveAs(wc?.id, item.getURL())
  if (saveAs) {
    // Без setSavePath Chromium сам открывает системный диалог «Сохранить как…» с выбором папки, имени и формата.
    item.setSaveDialogOptions({
      title: 'Сохранить как',
      defaultPath: target
    })
  } else {
    item.setSavePath(target)
  }
  if (wc && !wc.isDestroyed()) sourceTabs.set(id, wc.id)
  const page = wc && !wc.isDestroyed() ? hostOf(wc.getURL()) : undefined
  let endedAt: number | undefined
  let announced = !saveAs
  const info = (state = item.getState()): DownloadInfo => {
    const chosen = item.getSavePath()
    return {
      id,
      filename: path.basename(chosen || target),
      url: item.getURL(),
      path: chosen || target,
      state,
      canCancel: items.has(id),
      paused: items.has(id) && item.isPaused(),
      canResume: items.has(id) && (item.isPaused() || (state === 'interrupted' && item.canResume())),
      received: item.getReceivedBytes(),
      total: item.getTotalBytes(),
      startedAt: item.getStartTime() * 1000,
      endedAt,
      page,
      mime: item.getMimeType() || undefined,
      exists: state === 'completed' ? true : undefined
    }
  }
  items.set(id, { item, info })
  const initial = info()
  let lastSentAt = Date.now()
  let lastReceived = initial.received
  let lastState = initial.state
  let lastPaused = !!initial.paused
  let lastCanResume = !!initial.canResume
  if (announced) put(initial, 'lifecycle')
  item.on('updated', (_ev, state) => {
    if (!announced) {
      if (!item.getSavePath()) return
      announced = true
      put(info(state), 'lifecycle')
      lastSentAt = Date.now()
      lastReceived = item.getReceivedBytes()
      lastState = state
      lastPaused = item.isPaused()
      lastCanResume = lastPaused || (state === 'interrupted' && item.canResume())
      return
    }
    const received = item.getReceivedBytes()
    const paused = item.isPaused()
    const canResume = paused || (state === 'interrupted' && item.canResume())
    const now = Date.now()
    const changed = state !== lastState || paused !== lastPaused || canResume !== lastCanResume || (lastReceived === 0 && received > 0)
    if (!changed && now - lastSentAt < PROGRESS_THROTTLE_MS) return
    lastSentAt = now
    lastReceived = received
    lastState = state
    lastPaused = paused
    lastCanResume = canResume
    put(info(state), changed ? 'lifecycle' : 'progress')
  })
  item.once('done', (_ev, state) => {
    items.delete(id)
    sourceTabs.delete(id)
    endedAt = Date.now()
    // Пользователь нажал «Отмена» в системном диалоге «Сохранить как…» — пустую запись в историю не пишем.
    if (!announced && state === 'cancelled' && !item.getSavePath()) return
    announced = true
    put(info(state), 'now')
    if (state === 'completed') completed(item.getSavePath() || target)
  })
}

const pathKey = (p: string): string => (process.platform === 'win32' ? p.toLowerCase() : p)

/** Вся история, свежие сверху; у завершённых — лежит ли файл на месте сейчас. */
export async function listDownloads(): Promise<DownloadInfo[]> {
  const snap = list.slice()
  const dlDir = getDownloadDir()
  const resolvedDir = pathKey(path.resolve(dlDir))
  const names = await fs.promises.readdir(dlDir).catch(() => null)
  const dirSet = names ? new Set(names.map((n) => pathKey(n))) : null

  const out: DownloadInfo[] = new Array(snap.length)
  const external: number[] = []
  for (let i = 0; i < snap.length; i++) {
    const d = snap[i]
    if (d.state !== 'completed') {
      out[i] = d
      continue
    }
    if (dirSet && pathKey(path.resolve(path.dirname(d.path))) === resolvedDir) {
      out[i] = { ...d, exists: dirSet.has(pathKey(path.basename(d.path))) }
    } else {
      out[i] = d
      external.push(i)
    }
  }

  if (external.length > 0) {
    let cursor = 0
    const workers = Array.from({ length: Math.min(EXIST_CONCURRENCY, external.length) }, async () => {
      while (cursor < external.length) {
        const idx = external[cursor++]
        const d = snap[idx]
        if (!d) continue
        const exists = await fs.promises.access(d.path).then(
          () => true,
          () => false
        )
        out[idx] = { ...d, exists }
      }
    })
    await Promise.all(workers)
  }

  return out
}

/** Завершённая загрузка из своего списка: только такие файлы можно открыть, показать или перетащить. */
export function isDownloadedFile(p: string): boolean {
  return list.some((d) => d.state === 'completed' && d.path === p)
}

export function uniqueDownloadPath(name: string): string {
  return uniquePath(getDownloadDir(), name)
}

export interface CustomDownloadHandle {
  id: string
  update(patch: { received?: number; total?: number; filename?: string; filePath?: string; mime?: string }): void
  finish(filePath: string, totalBytes?: number, mime?: string): void
  cancel(): void
  fail(): void
}

/**
 * Зарегистрировать загрузку, которую ведёт сам Masaki (скачивание видео со страницы):
 * она получает кольцо прогресса, кнопку отмены, запись на masaki://downloads и открытие файла.
 */
export function startCustomDownload(opts: {
  filename: string
  url: string
  pageUrl?: string
  mime?: string
  wcId?: number
  onCancel: () => void
}): CustomDownloadHandle {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()
  let filename = opts.filename
  let filePath = uniquePath(getDownloadDir(), filename)
  let received = 0
  let total = 0
  let mime = opts.mime
  let state: DownloadInfo['state'] = 'progressing'
  let endedAt: number | undefined
  let done = false
  let lastSentAt = startedAt
  let lastReceived = 0
  const page = opts.pageUrl ? hostOf(opts.pageUrl) : hostOf(opts.url)
  if (opts.wcId != null) sourceTabs.set(id, opts.wcId)

  const snapshot = (): DownloadInfo => ({
    id,
    filename,
    url: opts.url,
    path: filePath,
    state,
    canCancel: customItems.has(id),
    paused: false,
    canResume: false,
    received,
    total,
    startedAt,
    endedAt,
    page,
    mime,
    exists: state === 'completed' ? true : undefined
  })

  const end = (next: 'completed' | 'cancelled' | 'interrupted', finalPath?: string, finalTotal?: number, finalMime?: string): void => {
    if (done) return
    done = true
    customItems.delete(id)
    sourceTabs.delete(id)
    if (finalPath) {
      filePath = finalPath
      filename = path.basename(finalPath)
    }
    if (typeof finalTotal === 'number' && finalTotal >= 0) {
      total = finalTotal
      if (next === 'completed') received = finalTotal
    }
    if (finalMime) mime = finalMime
    state = next
    endedAt = Date.now()
    put(snapshot(), 'now')
    if (next === 'completed') completed(filePath)
  }

  customItems.set(id, {
    cancel: () => {
      if (done) return
      try {
        opts.onCancel()
      } finally {
        end('cancelled')
      }
    }
  })

  put(snapshot(), 'lifecycle')

  return {
    id,
    update(patch) {
      if (done) return
      let changed = false
      if (patch.filePath && patch.filePath !== filePath) {
        filePath = patch.filePath
        filename = path.basename(patch.filePath)
        changed = true
      } else if (patch.filename && patch.filename !== filename) {
        filename = patch.filename
        changed = true
      }
      if (patch.mime && patch.mime !== mime) {
        mime = patch.mime
        changed = true
      }
      if (typeof patch.total === 'number' && Number.isFinite(patch.total) && patch.total >= 0) {
        if (total === 0 && patch.total > 0) changed = true
        total = patch.total
      }
      if (typeof patch.received === 'number' && Number.isFinite(patch.received) && patch.received >= 0) {
        if (lastReceived === 0 && patch.received > 0) changed = true
        received = patch.received
      }
      const now = Date.now()
      if (!changed && now - lastSentAt < PROGRESS_THROTTLE_MS) return
      lastSentAt = now
      lastReceived = received
      put(snapshot(), changed ? 'lifecycle' : 'progress')
    },
    finish(finalPath, finalTotal, finalMime) {
      end('completed', finalPath, finalTotal, finalMime)
    },
    cancel() {
      end('cancelled')
    },
    fail() {
      end('interrupted')
    }
  }
}

export function cancelDownload(id: string): boolean {
  const custom = customItems.get(id)
  if (custom) {
    custom.cancel()
    return true
  }
  const item = items.get(id)?.item
  if (!item) return false
  const state = item.getState()
  if (state !== 'progressing' && state !== 'interrupted') return false
  item.cancel()
  return true
}

export function pauseDownload(id: string): boolean {
  const entry = items.get(id)
  if (!entry || entry.item.getState() !== 'progressing' || entry.item.isPaused()) return false
  entry.item.pause()
  // Chromium не обязан прислать updated немедленно после нажатия — кнопку меняем сразу.
  put(entry.info())
  return true
}

export function resumeDownload(id: string): boolean {
  const entry = items.get(id)
  if (!entry) return false
  const { item } = entry
  const state = item.getState()
  if (!(state === 'progressing' && item.isPaused()) && !(state === 'interrupted' && item.canResume())) return false
  item.resume()
  put(entry.info())
  return true
}

export function removeDownload(id: string): boolean {
  if (items.has(id) || customItems.has(id)) return false
  const before = list.length
  list = list.filter((d) => d.id !== id)
  thumbs.delete(id)
  if (list.length === before) return false
  scheduleSave(500)
  return true
}

/** Очистить список; идущие загрузки остаются. */
export function clearDownloads(): void {
  list = list.filter((d) => items.has(d.id) || customItems.has(d.id))
  thumbs.clear()
  scheduleSave(500)
}

/** Скачать снова (файл удалили, загрузку отменили или она оборвалась): прежняя запись уступает место новой. */
export function retryDownload(id: string, ses: Session): boolean {
  const d = list.find((x) => x.id === id)
  if (!d || items.has(id) || customItems.has(id) || !/^https?:\/\//i.test(d.url)) return false
  removeDownload(id)
  ses.downloadURL(d.url)
  return true
}

function rememberThumb(id: string, url: string | null): void {
  if (thumbs.has(id)) thumbs.delete(id)
  else if (thumbs.size >= MAX_THUMBS) thumbs.delete(thumbs.keys().next().value!)
  thumbs.set(id, url)
}

/** Миниатюра картинки из папки загрузок (средствами системы) — для строки на странице загрузок. */
export async function downloadThumb(id: string): Promise<string | null> {
  if (thumbs.has(id)) {
    const cached = thumbs.get(id) ?? null
    rememberThumb(id, cached)
    return cached
  }
  const existing = pendingThumbs.get(id)
  if (existing) return existing
  const d = list.find((x) => x.id === id)
  if (!d || d.state !== 'completed' || !IMAGE.test(d.path)) return null
  const job = (async () => {
    const exists = await fs.promises.access(d.path).then(
      () => true,
      () => false
    )
    if (!exists) return null
    let url: string | null = null
    try {
      const img = await nativeImage.createThumbnailFromPath(d.path, { width: 96, height: 96 })
      url = img.isEmpty() ? null : img.toDataURL()
    } catch {
      url = null
    }
    rememberThumb(id, url)
    return url
  })().finally(() => {
    if (pendingThumbs.get(id) === job) pendingThumbs.delete(id)
  })
  pendingThumbs.set(id, job)
  return job
}
