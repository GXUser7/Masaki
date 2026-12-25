import { ipcMain, webContents, type BrowserWindow, type NavigationEntry, type WebContents } from 'electron'
import { randomUUID } from 'crypto'
import { tabHasDownload } from './downloads'

interface Snapshot {
  entries: NavigationEntry[]
  index: number
  scroll: [number, number]
}
interface HibernatedEntry {
  snap: Snapshot
  at: number
}
interface PendingAttach {
  key: string
  stale: NodeJS.Timeout
}

const HIBERNATED_MAX = 30
const HIBERNATED_TTL_MS = 6 * 60 * 60_000
const ATTACH_STALE_MS = 10_000

const saved = new Map<string, Snapshot>()
/** Снимки вкладок, сохранённые перед выгрузкой окна в глубоком сне в трее (очередь по URL с TTL). */
const hibernatedByUrl = new Map<string, HibernatedEntry[]>()
const RESUME = 'about:blank#masaki-resume='
/** Очередь ожидающих привязки снимков отдельно для каждого хост-окна (без глобальной гонки). */
const pendingAttaches = new WeakMap<WebContents, PendingAttach[]>()
const restoring = new WeakMap<WebContents, string>()

function pruneHibernated(now = Date.now()): void {
  for (const [url, list] of hibernatedByUrl) {
    const kept = list.filter((e) => now - e.at <= HIBERNATED_TTL_MS)
    if (kept.length) hibernatedByUrl.set(url, kept)
    else hibernatedByUrl.delete(url)
  }
}

/** Освободить все снимки в памяти при перезагрузке/краше UI (session.json не хранит resumeKey). */
export function clearSavedTabSnapshots(): void {
  saved.clear()
}

/** Переносит текущие снимки в карту по URL, чтобы после пересоздания окна из трея восстановились история и прокрутка. */
export function preserveForHibernation(): void {
  hibernatedByUrl.clear()
  const now = Date.now()
  let total = 0
  for (const snap of saved.values()) {
    const cur = snap.entries[snap.index]?.url
    if (cur && /^https?:\/\//i.test(cur)) {
      let bucket = hibernatedByUrl.get(cur)
      if (!bucket) {
        bucket = []
        hibernatedByUrl.set(cur, bucket)
      }
      bucket.push({ snap, at: now })
      total++
      if (total >= HIBERNATED_MAX) break
    }
  }
  saved.clear()
}

function enqueueAttach(host: WebContents, key: string): void {
  let queue = pendingAttaches.get(host)
  if (!queue) {
    queue = []
    pendingAttaches.set(host, queue)
  }
  const entry: PendingAttach = {
    key,
    stale: setTimeout(() => {
      const q = pendingAttaches.get(host)
      if (!q) return
      const idx = q.indexOf(entry)
      if (idx >= 0) q.splice(idx, 1)
      if (!q.length) pendingAttaches.delete(host)
    }, ATTACH_STALE_MS)
  }
  entry.stale.unref()
  queue.push(entry)
}

function dequeueAttach(host: WebContents | null | undefined): string | undefined {
  if (!host) return undefined
  const queue = pendingAttaches.get(host)
  if (!queue || !queue.length) return undefined
  const entry = queue.shift()!
  clearTimeout(entry.stale)
  if (!queue.length) pendingAttaches.delete(host)
  return entry.key
}

/** Electron разрешает restore только до первой загрузки, даже about:blank считается загрузкой. */
export function prepareTabRestore(host: WebContents, params: Record<string, string>): void {
  if (params.src?.startsWith(RESUME)) {
    const key = params.src.slice(RESUME.length)
    params.src = ''
    enqueueAttach(host, key)
    return
  }
  if (params.src) {
    pruneHibernated()
    const bucket = hibernatedByUrl.get(params.src)
    if (bucket && bucket.length) {
      const item = bucket.shift()!
      if (!bucket.length) hibernatedByUrl.delete(params.src)
      const key = randomUUID()
      saved.set(key, item.snap)
      params.src = ''
      enqueueAttach(host, key)
    }
  }
}

/** Привязка гостя по hostWebContents, если он уже известен в web-contents-created. */
export function noteTabCreation(contents: WebContents): void {
  if (restoring.has(contents)) return
  const key = dequeueAttach(contents.hostWebContents)
  if (key) restoring.set(contents, key)
}

/** Надёжная привязка в did-attach-webview, когда hostWebContents уже точно равен host. */
export function noteTabAttach(host: WebContents, contents: WebContents): void {
  if (restoring.has(contents)) return
  const url = contents.getURL()
  if (url && url !== 'about:blank') return
  const key = dequeueAttach(host)
  if (key) restoring.set(contents, key)
}

export function restoreAttachedTab(contents: WebContents): void {
  const key = restoring.get(contents)
  if (!key) return
  restoring.delete(contents)
  const snapshot = saved.get(key)
  saved.delete(key)
  if (!snapshot) { void contents.loadURL('about:blank').catch(() => undefined); return }
  void contents.navigationHistory.restore({ entries: snapshot.entries, index: snapshot.index }).then(async () => {
    if (!contents.isDestroyed()) await contents.executeJavaScript(`scrollTo(${snapshot.scroll[0]}, ${snapshot.scroll[1]})`)
  }).catch(() => {
    if (!contents.isDestroyed()) void contents.loadURL(snapshot.entries[snapshot.index].url).catch(() => undefined)
  })
}

/** Состояние выгруженных страниц не пишется на диск и не отправляется в синхронизацию. */
export function initTabMemory(window: () => BrowserWindow | null): void {
  const protectedFrames = new Map<number, Set<string>>()
  const frameKey = (frame: Electron.WebFrameMain): string => `${frame.processId}:${frame.routingId}`
  const isProtected = (contents: WebContents): boolean =>
    contents.mainFrame.framesInSubtree.some((frame) => protectedFrames.get(contents.id)?.has(frameKey(frame)))
  ipcMain.on('tab-memory:protect', (event, value: unknown) => {
    const contents = event.sender
    if (contents.getType() !== 'webview' || contents.hostWebContents !== window()?.webContents || !event.senderFrame) return
    let frames = protectedFrames.get(contents.id)
    if (!frames) {
      frames = new Set()
      protectedFrames.set(contents.id, frames)
      contents.once('destroyed', () => protectedFrames.delete(contents.id))
    }
    const current = new Set(contents.mainFrame.framesInSubtree.map(frameKey))
    for (const key of frames) if (!current.has(key)) frames.delete(key)
    if (value === true) frames.add(frameKey(event.senderFrame))
    else frames.delete(frameKey(event.senderFrame))
  })
  const guest = (event: Electron.IpcMainInvokeEvent, id: unknown): WebContents | null => {
    if (event.sender !== window()?.webContents || typeof id !== 'number') return null
    const contents = webContents.fromId(id)
    return contents && !contents.isDestroyed() && contents.getType() === 'webview' &&
      contents.hostWebContents === event.sender ? contents : null
  }
  ipcMain.handle('tab-memory:save', async (event, id: unknown) => {
    const contents = guest(event, id)
    // isBeingCaptured() у встроенного webview бывает true из-за самого отображения в окне.
    // Камера/звонки защищены preload, PiP проверяется отдельно ниже.
    if (!contents || contents.isLoading() || contents.isCurrentlyAudible() || tabHasDownload(contents.id) || isProtected(contents)) return null
    const url = contents.getURL()
    // Служебные страницы автоматически не перезагружаем.
    if (!/^https?:\/\//i.test(url)) return null
    // Фрейм с зацикленным скриптом или остановленным потоком не ответит никогда: без лимита вкладка
    // переставала бы выгружаться навсегда. Молчание считаем «вкладку не трогать».
    const FRAME_TIMEOUT = 3000
    const ask = (frame: Electron.WebFrameMain): Promise<{ blocked: boolean; scroll: [number, number] } | null> =>
      Promise.race([
        frame.executeJavaScript(`(() => {
        const form = document.createElement('form')
        const changed = el => {
          const initial = el.cloneNode(true)
          initial.removeAttribute('form')
          form.replaceChildren(initial)
          HTMLFormElement.prototype.reset.call(form)
          return el instanceof HTMLSelectElement ? [...el.options].some((o, i) => o.selected !== initial.options[i].selected) :
            el instanceof HTMLInputElement && /^(checkbox|radio)$/.test(el.type) ? el.checked !== initial.checked :
            el.value !== initial.value
        }
        const visible = el => {
          if (el instanceof HTMLInputElement && /^(hidden|button|submit|reset|image)$/.test(el.type)) return false
          const r = el.getBoundingClientRect()
          return r.width > 0 || r.height > 0
        }
        return {
          blocked: !!document.pictureInPictureElement || [...document.querySelectorAll('input:not([type="hidden"]), textarea, select')].some(el => visible(el) && changed(el)),
          scroll: [scrollX, scrollY]
        }
      })()`) as Promise<{ blocked: boolean; scroll: [number, number] }>,
        new Promise<null>((resolve) => setTimeout(() => resolve(null), FRAME_TIMEOUT))
      ]).catch(() => null)
    try {
      // Проверяем все доступные фреймы: заполненная форма внутри iframe тоже должна остаться в памяти.
      // Скрытые/песочные сторонние iframe (OAuth, аналитика, реклама) при отказе executeJavaScript не должны
      // навсегда блокировать выгрузку всей вкладки — обязателен только главный фрейм.
      const [main, ...subs] = await Promise.all(contents.mainFrame.framesInSubtree.map(ask))
      if (!main || main.blocked || subs.some((s) => s?.blocked)) return null
      if (contents.isDestroyed() || contents.getURL() !== url || contents.isLoading() ||
          contents.isCurrentlyAudible() || tabHasDownload(contents.id) || isProtected(contents)) return null
      const entries = contents.navigationHistory.getAllEntries()
      if (!entries.length || entries.some((entry) => !/^https?:\/\//i.test(entry.url))) return null
      const key = randomUUID()
      saved.set(key, { entries, index: contents.navigationHistory.getActiveIndex(), scroll: main.scroll })
      return key
    } catch {
      // Смена документа или недоступный фрейм: пропускаем вкладку до следующей проверки.
      return null
    }
  })
  ipcMain.on('tab-memory:forget', (event, key: unknown) => {
    if (event.sender === window()?.webContents && typeof key === 'string') saved.delete(key)
  })
}
