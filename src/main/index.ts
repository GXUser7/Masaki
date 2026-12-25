import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  nativeImage,
  net,
  protocol,
  safeStorage,
  screen,
  session,
  shell,
  webContents,
  type ContextMenuParams,
  type WebContents
} from 'electron'
import { randomUUID } from 'crypto'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { getDomain, parse as parseDomain } from 'tldts'
import { ElectronBlocker } from '@ghostery/adblocker-electron'
import { JsonFile, markStoreQuitting } from './store'
import { keepTestWindowHidden, testFakeMedia, testHeadless, testPlainStorage } from './testMode'
import { chromeBookmarks, chromeHistory, chromeProfiles, chromeShortcuts } from './chromeImport'
import * as sync from './sync'
import * as passwords from './passwords'
import * as passkeys from './passkeys'
import { answerExternal, dropExternalPending, initExternalProtocols, requestExternal, watchExternalProtocols } from './externalProtocols'
import { dropDevicePending, initDevices } from './devices'
import { appFromArgv, flushApps, initApps, launchApp } from './apps'
import * as autofill from './autofill'
import { initFormFrames, formTarget } from './formFrames'
import { initDndGuard, watchDndContents, watchDndWindow } from './dndGuard'
import { searchImage } from './searchImage'
import { copyPageImage } from './copyImage'
import { clearTabMedia, downloadPageVideo, noteMediaResponse } from './videoDownload'
import {
  clearSavedTabSnapshots,
  initTabMemory,
  noteTabAttach,
  noteTabCreation,
  prepareTabRestore,
  preserveForHibernation,
  restoreAttachedTab
} from './tabMemory'
import {
  initYouCloud,
  isYouCloudExtension,
  noteSoundCloudRequest,
  noteSpotifyRequest,
  overrideHeaders,
  readableMedia,
  SOUNDCLOUD_API_URLS,
  watchWebview,
  YOUCLOUD_HEADER_URLS,
  YOUCLOUD_MEDIA_URLS
} from './youcloud'
import * as extensions from './extensions'
import * as extNet from './extNet'
import { defaultBrowserState, makeDefault, refreshRegistration } from './defaultBrowser'
import { parseTrack, setDiscordEnabled, setDiscordTrack } from './discord'
import * as profiles from './profiles'
import * as updater from './updater'
import {
  cancelDownload,
  clearDownloads,
  downloadThumb,
  flushDownloads,
  getDownloadDir,
  getSystemDownloadDir,
  hasActiveDownloads,
  initDownloads,
  isDownloadedFile,
  listDownloads,
  markNextSaveAs,
  pauseDownload,
  removeDownload,
  resumeDownload,
  retryDownload,
  setDownloadConfig,
  trackDownload
} from './downloads'
import { registerPrintIpc } from './print'
import {
  ackSleepTabs,
  clearTrayState,
  destroyTray,
  emitPowerMode,
  getMemorySummary,
  hideToTray,
  initTray,
  isCreatingMainWindow,
  isInTray,
  isQuitting,
  markQuitting,
  markUiReady,
  onMainWindowReady,
  purgeMemoryNow,
  queueCommand,
  resetUiReady,
  setCreatingMainWindow,
  showFromTray,
  syncTrayEnabled
} from './tray'
import { fileURLToPath, pathToFileURL } from 'url'
import { commandFor } from '../shared/shortcuts'
import { siteCookieDomain } from '../shared/site'
import {
  AI_PORT,
  defaultSettings,
  type CertErrorInfo,
  type ChromeImportResult,
  type Command,
  type CopiedInfo,
  type ExtensionInfo,
  type GoogleAccount,
  type HistoryEntry,
  type PageAction,
  type PageMenuParams,
  type PageVideoHint,
  type PermissionPrompt,
  type SavedSession,
  type SavedTab,
  type Settings,
  type SyncOptions
} from '../shared/types'

// Имя сессии осталось от старого названия (Frost): в ней куки и входы пользователя, не менять.
// В инкогнито используем чисто in-memory партицию без префикса 'persist:' — никаких файлов сессии на диске.
const TABS_PARTITION_NORMAL = 'persist:frost'
const TABS_PARTITION_INCOGNITO = 'frost-incognito'
const activePartition = (): string => (profiles.isIncognito() ? TABS_PARTITION_INCOGNITO : TABS_PARTITION_NORMAL)
const HISTORY_LIMIT = 50_000
const HISTORY_REMOVED_LIMIT = 5_000
const FAVICON_MAX = 800
const ALLOWED_EDIT_CMDS = new Set<('cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo')>(['cut', 'copy', 'paste', 'selectAll', 'undo', 'redo'])

const settingsFile = new JsonFile<Settings>('settings.json')
const sessionFile = new JsonFile<SavedSession>('session.json')
const historyFile = new JsonFile<HistoryEntry[]>('history.json')
const historyRemovedFile = new JsonFile<string[]>('history-removed.json')
const faviconFile = new JsonFile<Record<string, string>>('favicons.json')
let favicons: Record<string, string> = {}
const windowFile = new JsonFile<{ bounds: Electron.Rectangle; maximized: boolean }>('window.json')

/** Исключения SSL привязаны к хосту + отпечатку конкретного сертификата и только к сессии вкладок. */
const allowedCerts = new Map<string, Set<string>>()
const lastCertErrors = new Map<number, CertErrorInfo & { fingerprint?: string }>()
const lastCertErrorByHost = new Map<string, { fingerprint: string; at: number }>()

function allowTestEnvOverrides(): boolean {
  if (!app.isPackaged) return true
  const prof = process.env.MASAKI_PROFILE
  if (!prof) return false
  const tmp = path.resolve(os.tmpdir()).toLowerCase()
  const resolved = path.resolve(prof).toLowerCase()
  return resolved === tmp || resolved.startsWith(tmp + path.sep)
}

function isGoogleHost(hostname: string): boolean {
  const p = parseDomain(hostname)
  return !!p.publicSuffix && p.domainWithoutSuffix === 'google'
}

function certHostKey(raw: string): string | null {
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && u.protocol !== 'wss:') return null
    return u.host.toLowerCase()
  } catch {
    return null
  }
}

function isCertBypassedOrigin(raw: string | undefined): boolean {
  if (!raw) return false
  const key = certHostKey(raw)
  if (!key) return false
  const fps = allowedCerts.get(key)
  return !!fps && fps.size > 0
}

app.on('certificate-error', (event, wc, url, error, certificate, callback) => {
  const ses = session.fromPartition(activePartition())
  if (!wc || wc.isDestroyed() || wc.session !== ses) {
    callback(false)
    return
  }
  const key = certHostKey(url)
  const fp = certificate?.fingerprint || ''
  if (key && fp && allowedCerts.get(key)?.has(fp)) {
    event.preventDefault()
    callback(true)
    return
  }
  const isMainFrame = (event as unknown as { isMainFrame?: boolean }).isMainFrame !== false
  if (key && isMainFrame) {
    lastCertErrors.set(wc.id, {
      url,
      host: key,
      error,
      issuer: certificate?.issuerName || undefined,
      subject: certificate?.subjectName || undefined,
      validExpiry: certificate?.validExpiry || undefined,
      fingerprint: fp || undefined
    })
    if (fp) {
      lastCertErrorByHost.set(key, { fingerprint: fp, at: Date.now() })
      if (lastCertErrorByHost.size > 200) {
        const first = lastCertErrorByHost.keys().next().value
        if (first) lastCertErrorByHost.delete(first)
      }
    }
  }
  callback(false)
})

let win: BrowserWindow | null = null
let mainUiWc: WebContents | null = null
const liveWinWc = (): WebContents | null => (win && !win.isDestroyed() ? win.webContents : null)
if (testHeadless) app.on('browser-window-created', (_event, window) => keepTestWindowHidden(window))
let history: HistoryEntry[] = []
let historyRemoved: string[] = []
let settings: Settings = defaultSettings
/** Последние сохранённые вкладки — их видят другие устройства в синхронизации. */
let lastTabs: SavedTab[] = []

// Сайты видят обычный Chrome: без «Electron/…» и имени приложения в user agent.
function chromeUserAgent(): string {
  const major = process.versions.chrome.split('.')[0]
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`
}
app.userAgentFallback = chromeUserAgent()

// Google не пускает во «встроенные» браузеры на Chromium. Как и другие браузеры на Electron,
// на странице входа представляемся Firefox ESR — его Google поддерживает. Остальные сайты видят Chrome.
const GOOGLE_LOGIN = /^https:\/\/accounts\.google\.com(?::\d+)?\//i
const FIREFOX_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0'

function hasHeader(headers: Record<string, string>, name: string): boolean {
  const lower = name.toLowerCase()
  return Object.keys(headers).some((k) => k.toLowerCase() === lower)
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  const lower = name.toLowerCase()
  for (const k of Object.keys(headers)) if (k.toLowerCase() === lower) delete headers[k]
  headers[name] = value
}

function isGoogleAccountTopLevel(details: Electron.OnBeforeSendHeadersListenerDetails): boolean {
  if (details.resourceType === 'mainFrame') return true
  try {
    return GOOGLE_LOGIN.test(details.webContents?.getURL() ?? '')
  } catch {
    return false
  }
}

/**
 * При смене аккаунта Google часть сервисов открывает ссылки с пустым query-параметром `&pageId`
 * (без `=none` и без ID Brand Account), на который сервер отвечает 400. Удаляем только его, не
 * перекодируя остальные параметры (включая `continue` и `gar`).
 */
function stripEmptyGooglePageId(rawUrl: string): string | null {
  let u: URL
  try {
    u = new URL(rawUrl)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || !/(^|\.)google\.com$/i.test(u.hostname) || !u.search) return null
  const qIdx = rawUrl.indexOf('?')
  if (qIdx < 0) return null
  const hIdx = rawUrl.indexOf('#', qIdx)
  const base = rawUrl.slice(0, qIdx)
  const rawQuery = hIdx >= 0 ? rawUrl.slice(qIdx + 1, hIdx) : rawUrl.slice(qIdx + 1)
  const hash = hIdx >= 0 ? rawUrl.slice(hIdx) : ''
  const parts = rawQuery.split('&')
  const kept = parts.filter((part) => !/^pageId=?$/i.test(part))
  if (kept.length === parts.length) return null
  const nextQuery = kept.join('&')
  const next = nextQuery ? `${base}?${nextQuery}${hash}` : `${base}${hash}`
  return next !== rawUrl ? next : null
}

function effectiveReferrer(targetUrl: string, ref?: Electron.Referrer): string | undefined {
  if (!ref?.url || !/^https?:\/\//i.test(ref.url)) return undefined
  let src: URL
  let dst: URL
  try {
    src = new URL(ref.url)
    dst = new URL(targetUrl)
  } catch {
    return undefined
  }
  const policy: string = !ref.policy || ref.policy === 'default' ? 'strict-origin-when-cross-origin' : ref.policy
  if (policy === 'no-referrer') return undefined
  const sameOrigin = src.origin === dst.origin
  const downgrade = src.protocol === 'https:' && dst.protocol === 'http:'
  const full = src.origin + src.pathname + src.search
  const originOnly = src.origin + '/'
  switch (policy) {
    case 'unsafe-url':
      return full
    case 'origin':
      return originOnly
    case 'strict-origin':
      return downgrade ? undefined : originOnly
    case 'no-referrer-when-downgrade':
      return downgrade ? undefined : full
    case 'same-origin':
      return sameOrigin ? full : undefined
    case 'origin-when-cross-origin':
      return sameOrigin ? full : originOnly
    case 'strict-origin-when-cross-origin':
    default:
      return sameOrigin ? full : downgrade ? undefined : originOnly
  }
}

const OPEN_MARKER = 'about:blank#masaki-open='
const PENDING_OPEN_ATTACH_STALE_MS = 10_000
const pendingOpens = new Map<string, { url: string; referrer?: Electron.Referrer; postBody: Electron.PostBody; timer: NodeJS.Timeout }>()
const pendingOpenQueues = new WeakMap<WebContents, { key: string; stale: NodeJS.Timeout }[]>()
const pendingOpenForWc = new WeakMap<WebContents, string>()

function queuePendingOpen(url: string, referrer: Electron.Referrer | undefined, postBody: Electron.PostBody): string {
  const key = randomUUID()
  const timer = setTimeout(() => pendingOpens.delete(key), 30_000)
  timer.unref()
  pendingOpens.set(key, { url, referrer, postBody, timer })
  return key
}

function enqueuePendingOpen(host: WebContents, key: string): void {
  let queue = pendingOpenQueues.get(host)
  if (!queue) {
    queue = []
    pendingOpenQueues.set(host, queue)
  }
  const entry = {
    key,
    stale: setTimeout(() => {
      const q = pendingOpenQueues.get(host)
      if (!q) return
      const idx = q.indexOf(entry)
      if (idx >= 0) q.splice(idx, 1)
      if (!q.length) pendingOpenQueues.delete(host)
    }, PENDING_OPEN_ATTACH_STALE_MS)
  }
  entry.stale.unref()
  queue.push(entry)
}

function dequeuePendingOpen(host: WebContents | null | undefined): string | undefined {
  if (!host) return undefined
  const queue = pendingOpenQueues.get(host)
  if (!queue || !queue.length) return undefined
  const entry = queue.shift()!
  clearTimeout(entry.stale)
  if (!queue.length) pendingOpenQueues.delete(host)
  return entry.key
}

function preparePendingOpen(host: WebContents, params: Record<string, string>): void {
  if (!params.src?.startsWith(OPEN_MARKER)) return
  const key = params.src.slice(OPEN_MARKER.length)
  params.src = ''
  enqueuePendingOpen(host, key)
}

function notePendingOpen(contents: WebContents): void {
  if (pendingOpenForWc.has(contents)) return
  const key = dequeuePendingOpen(contents.hostWebContents)
  if (key) pendingOpenForWc.set(contents, key)
}

function notePendingOpenAttach(host: WebContents, contents: WebContents): void {
  if (pendingOpenForWc.has(contents)) return
  const url = contents.getURL()
  if (url && url !== 'about:blank') return
  const key = dequeuePendingOpen(host)
  if (key) pendingOpenForWc.set(contents, key)
}

function loadPendingOpen(contents: WebContents): void {
  const key = pendingOpenForWc.get(contents)
  if (!key) return
  pendingOpenForWc.delete(contents)
  const entry = pendingOpens.get(key)
  pendingOpens.delete(key)
  if (entry) clearTimeout(entry.timer)
  if (!entry) {
    void contents.loadURL('about:blank').catch(() => undefined)
    return
  }
  const ref = effectiveReferrer(entry.url, entry.referrer)
  const rawType = (entry.postBody.contentType || 'application/x-www-form-urlencoded').replace(/[\r\n]+/g, '')
  const contentType =
    entry.postBody.boundary && !/;\s*boundary=/i.test(rawType)
      ? `${rawType}; boundary=${entry.postBody.boundary.replace(/[\r\n]+/g, '')}`
      : rawType
  void contents
    .loadURL(entry.url, {
      ...(ref ? { httpReferrer: { url: ref, policy: 'unsafe-url' as const } } : {}),
      postData: entry.postBody.data,
      extraHeaders: `Content-Type: ${contentType}`
    })
    .catch(() => undefined)
}

// Браузер раньше назывался Frost. Переносим его профиль (настройки, вкладки, входы на сайты)
// в папку Masaki один раз, до того как Chromium откроет профиль.
function migrateFromFrost(): void {
  const appData = app.getPath('appData')
  const from = path.join(appData, 'Frost')
  const to = path.join(appData, 'Masaki')
  if (!fs.existsSync(path.join(from, 'settings.json')) || fs.existsSync(path.join(to, 'settings.json'))) return
  try {
    if (fs.existsSync(to)) fs.rmdirSync(to) // пустая папка, если Electron успел её создать
    fs.renameSync(from, to)
  } catch {
    // Старый Frost ещё открыт и держит файлы — поработаем в его папке, перенесём в другой раз.
    app.setPath('userData', from)
    return
  }
  for (const name of ['session.json', 'history.json']) {
    const file = path.join(to, name)
    try {
      fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replaceAll('"frost://', '"masaki://'))
    } catch {
      // файла нет — нечего переносить
    }
  }
}

// Отдельный профиль для автотестов, чтобы не трогать настоящий.
if (process.env.MASAKI_PROFILE) app.setPath('userData', process.env.MASAKI_PROFILE)
else migrateFromFrost()
// Профиль, как в Chrome: --profile=<id> — своя папка данных внутри основной (и своё окно-процесс).
profiles.initProfile(app.getPath('userData'), process.argv)
// И отдельная папка загрузок: тест паролей скачивает подставной CSV.
if (process.env.MASAKI_DOWNLOADS) app.setPath('downloads', process.env.MASAKI_DOWNLOADS)

// «Управление для ИИ»: порт отладки Chromium, через который агент (Claude Code с chrome-devtools-mcp) видит
// вкладки и управляет ими. Ключ Chromium задаётся только до запуска, поэтому настройку читаем прямо из
// файла, а переключатель в интерфейсе действует с перезапуска. Порт слушает только 127.0.0.1, а без
// --remote-allow-origins к нему не подключиться со страницы сайта — только программой на этом компьютере.
const aiPort = ((): number => {
  // Порт один на компьютер, и он у основного окна; инкогнито агенту не показываем.
  if (profiles.isIncognito()) return 0
  try {
    const saved = JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'settings.json'), 'utf8')) as Partial<Settings>
    return saved.aiControl === true ? AI_PORT : 0
  } catch {
    return 0
  }
})()
if (aiPort) app.commandLine.appendSwitch('remote-debugging-port', String(aiPort))
if (testFakeMedia) app.commandLine.appendSwitch('use-fake-device-for-media-stream')
if (testPlainStorage) app.commandLine.appendSwitch('password-store', 'basic')
// «Войти через Google» (Google Identity Services: Pinterest и многие другие) в Chrome идёт через FedCM —
// navigator.credentials.get({ identity }), а окно выбора аккаунта рисует сам браузер. У Electron такого
// окна нет: запрос доходит до списка аккаунтов и тут же падает с NetworkError, Google считает это отменой,
// и кнопка «ничего не делает». Без FedCM Google ведёт вход всплывающим окном, как в Firefox и Safari.
app.commandLine.appendSwitch('disable-features', 'FedCm')
// Автотесты играют ролики и шум (мини-плеер, YouCloud) — в колонки пользователя звук не идёт.
// Послушать при отладке: MASAKI_TEST_SOUND=1.
const testAudioMuted = testFakeMedia && process.env.MASAKI_TEST_SOUND !== '1'
if (testAudioMuted) app.commandLine.appendSwitch('mute-audio')

/** Открыл ли порт именно этот Masaki: его мог занять другой браузер с отладкой. */
async function aiControlState(): Promise<{ port: number; listening: boolean }> {
  if (!aiPort) return { port: 0, listening: false }
  try {
    const res = await fetch(`http://127.0.0.1:${aiPort}/json/version`, { signal: AbortSignal.timeout(1500) })
    const info = (await res.json()) as { Browser?: string }
    return { port: aiPort, listening: info.Browser === `Chrome/${process.versions.chrome}` }
  } catch {
    return { port: aiPort, listening: false }
  }
}

/**
 * Адрес из командной строки: так Windows передаёт ссылку или файл, когда Masaki — браузер по умолчанию
 * («Masaki.exe "%1"»). Ключи Chromium и путь к проекту в разработке сюда не попадают.
 */
function urlFromArgv(argv: string[]): string | null {
  for (const a of argv.slice(1)) {
    if (/^(https?|file):\/\//i.test(a)) return a
    if (/\.(s?html?|xht(ml)?|pdf|svg|webp)$/i.test(a) && path.isAbsolute(a) && fs.existsSync(a)) return pathToFileURL(a).href
  }
  return null
}
let launchUrl = urlFromArgv(process.argv)

// Журнал запуска во временной папке: где профиль и читаются ли его файлы. Пишется до проверки
// «второй копии», поэтому виден даже у запуска, который сразу передал управление открытому окну.
function startupLog(): void {
  try {
    const dir = app.getPath('userData')
    const lines = [
      new Date().toISOString(),
      'userData: ' + dir,
      'exe: ' + process.execPath,
      'cwd: ' + process.cwd(),
      'argv: ' + process.argv.slice(1).join(' '),
      'MASAKI_PROFILE: ' + (process.env.MASAKI_PROFILE ?? '—')
    ]
    for (const name of ['settings.json', 'session.json', 'window.json']) {
      try {
        const text = fs.readFileSync(path.join(dir, name), 'utf8')
        JSON.parse(text)
        lines.push(`${name}: ok, ${text.length} байт`)
      } catch (err) {
        lines.push(`${name}: ${(err as NodeJS.ErrnoException).code ?? (err as Error).message}`)
      }
    }
    fs.writeFileSync(path.join(app.getPath('temp'), 'masaki-start.log'), lines.join('\n') + '\n')
  } catch {
    // журнал не обязателен
  }
}
// Адрес, с которым открыли инкогнито, в журнал на диске попасть не должен.
if (!profiles.isIncognito()) startupLog()

const appWindows = new Set<BrowserWindow>()
const trustedUi = (sender: WebContents): boolean =>
  sender === liveWinWc() || [...appWindows].some((w) => !w.isDestroyed() && w.webContents === sender)
function sendUi(channel: string, payload?: unknown): void {
  const id = (payload as { wcId?: number } | null)?.wcId
  const guest = typeof id === 'number' ? webContents.fromId(id) : undefined
  if (guest && !guest.isDestroyed() && guest.hostWebContents && trustedUi(guest.hostWebContents) && !guest.hostWebContents.isDestroyed()) {
    guest.hostWebContents.send(channel, payload)
  } else {
    for (const w of [win, ...appWindows]) if (w && !w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send(channel, payload)
  }
}

function send(c: Command): void {
  const source = 'wcId' in c && typeof c.wcId === 'number' ? webContents.fromId(c.wcId) : undefined
  const target = (source && !source.isDestroyed() ? source.hostWebContents : undefined) ?? liveWinWc()
  if (target && !target.isDestroyed()) target.send('command', c)
}

function mergeSettings(saved: Partial<Settings> | null): Settings {
  const a = saved?.addons
  return {
    ...defaultSettings,
    ...(saved ?? {}),
    siteZooms: { ...(saved?.siteZooms ?? {}) },
    clock: { ...defaultSettings.clock, ...(saved?.clock ?? {}) },
    addons: {
      glass: { ...defaultSettings.addons.glass, ...(a?.glass ?? {}) },
      adblock: { ...defaultSettings.addons.adblock, ...(a?.adblock ?? {}) },
      discord: { ...defaultSettings.addons.discord, ...(a?.discord ?? {}) },
      extensions: a?.extensions ?? [],
      pinnedExtensions: a?.pinnedExtensions ?? [],
      disabledExtensions: a?.disabledExtensions ?? []
    }
  }
}

// ---------- Горячие клавиши ----------

function attachShortcuts(contents: WebContents, isGuest: boolean): void {
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return
    if (input.code === 'F11' && !input.control && !input.alt) {
      event.preventDefault()
      const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents)
      if (owner) owner.setFullScreen(!owner.isFullScreen())
      return
    }
    // Escape нужен и самой странице, поэтому из вкладки его не перехватываем, а только сообщаем.
    if (isGuest && input.code === 'Escape') {
      ;(contents.hostWebContents ?? contents).send('command', { type: 'escape' })
      return
    }
    // Горячие клавиши расширений (chrome.commands): проверяем до общих клавиш только когда
    // клавиша действительно забиндена за активным расширением, чтобы не ломать хоткеи Masaki.
    if (isGuest || contents === liveWinWc()) {
      if (extensions.handleCommandShortcut({ code: input.code, key: input.key, ctrl: input.control, shift: input.shift, alt: input.alt, meta: input.meta })) {
        event.preventDefault()
        return
      }
    }
    const c = commandFor({ code: input.code, ctrl: input.control, shift: input.shift, alt: input.alt, meta: input.meta })
    if (c) {
      event.preventDefault()
      ;(contents.hostWebContents ?? contents).send('command', c)
    }
  })
}

// ---------- Назад и вперёд: боковые кнопки мыши и клавиши браузера ----------

/**
 * Боковая кнопка мыши приходит от страницы (preload/guest.ts → 'nav:mouse'), клавиша «Назад» на клавиатуре —
 * через WM_APPCOMMAND ('app-command'). На части мышек и драйверов может прийти и то, и другое: тогда второе
 * (из другого источника, в ту же сторону, в пределах полусекунды) отбрасываем, чтобы не уйти сразу на две страницы.
 * Два нажатия мыши подряд — это два перехода, их не склеиваем.
 */
let lastNav: { src: 'mouse' | 'app'; dir: 'back' | 'forward'; at: number } | null = null
const NAV_DEDUPE_MS = 500

/** wcId — вкладка, в которой нажали (две вкладки рядом); без него команда идёт в активную. */
function navigateHistory(src: 'mouse' | 'app', dir: 'back' | 'forward', wcId?: number): void {
  const now = Date.now()
  if (lastNav && lastNav.src !== src && lastNav.dir === dir && now - lastNav.at < NAV_DEDUPE_MS) return
  lastNav = { src, dir, at: now }
  send(wcId == null ? { type: dir } : { type: dir, wcId })
}

// ---------- Контекстное меню страницы ----------
// Меню рисует интерфейс (стеклянное, в стиле Masaki), здесь только параметры и действия.

const videoHints = new Map<number, { hint: PageVideoHint | null; at: number }>()

function parseVideoHint(raw: unknown, fallbackUrl: string): PageVideoHint | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const str = (v: unknown, max = 4000): string => (typeof v === 'string' ? v.slice(0, max) : '')
  const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0)
  return {
    src: str(r.src),
    sources: Array.isArray(r.sources) ? r.sources.filter((x): x is string => typeof x === 'string').slice(0, 8).map((x) => x.slice(0, 4000)) : [],
    poster: str(r.poster),
    pageUrl: str(r.pageUrl) || fallbackUrl,
    linkUrl: str(r.linkUrl),
    title: str(r.title, 160),
    paused: r.paused === true,
    muted: r.muted === true,
    loop: r.loop === true,
    controls: r.controls === true,
    width: num(r.width),
    height: num(r.height),
    cx: Math.round(num(r.cx)),
    cy: Math.round(num(r.cy))
  }
}

function emitPageMenu(contents: WebContents, p: ContextMenuParams): void {
  if (contents.isDestroyed()) return
  const latest = videoHints.get(contents.id)
  const freshHint = latest && Date.now() - latest.at < 2000 ? latest.hint : null
  let video: PageVideoHint | undefined
  if (freshHint) {
    video = {
      ...freshHint,
      src: freshHint.src || (p.mediaType === 'video' ? p.srcURL : ''),
      linkUrl: freshHint.linkUrl || p.linkURL,
      pageUrl: freshHint.pageUrl || p.frameURL || p.pageURL
    }
  } else if (p.mediaType === 'video') {
    video = {
      src: p.srcURL,
      sources: [],
      poster: '',
      pageUrl: p.frameURL || p.pageURL,
      linkUrl: p.linkURL,
      title: contents.getTitle() || '',
      paused: p.mediaFlags.isPaused,
      muted: p.mediaFlags.isMuted,
      loop: p.mediaFlags.isLooping,
      controls: p.mediaFlags.isControlsVisible,
      width: 0,
      height: 0,
      cx: 0,
      cy: 0
    }
  }

  const nav = contents.navigationHistory
  const params: PageMenuParams = {
    wcId: contents.id,
    x: p.x,
    y: p.y,
    linkURL: p.linkURL,
    linkText: p.linkText,
    srcURL: p.srcURL,
    mediaType: p.mediaType,
    isEditable: p.isEditable,
    selectionText: p.selectionText,
    misspelledWord: p.misspelledWord,
    dictionarySuggestions: p.dictionarySuggestions,
    editFlags: {
      canCut: p.editFlags.canCut,
      canCopy: p.editFlags.canCopy,
      canPaste: p.editFlags.canPaste,
      canUndo: p.editFlags.canUndo,
      canRedo: p.editFlags.canRedo
    },
    pageURL: p.pageURL,
    frameURL: p.frameURL,
    video,
    mediaFlags: {
      isPaused: p.mediaFlags.isPaused,
      isMuted: p.mediaFlags.isMuted,
      isLooping: p.mediaFlags.isLooping,
      isControlsVisible: p.mediaFlags.isControlsVisible,
      canToggleControls: p.mediaFlags.canToggleControls,
      canShowPictureInPicture: p.mediaFlags.canShowPictureInPicture,
      hasAudio: p.mediaFlags.hasAudio
    },
    canGoBack: nav.canGoBack(),
    canGoForward: nav.canGoForward(),
    extItems: extensions.contextMenuItems(contents, p)
  }
  ;(contents.hostWebContents ?? liveWinWc())?.send('page-menu', params)
}

function sendPageMenu(contents: WebContents, p: ContextMenuParams): void {
  // На обычном ПКМ подсказка от guest.ts уже пришла на mousedown — отдаём меню синхронно без задержки.
  // Лишь если клик пришёл без свежего mousedown (Shift+F10 или синтетический тест), даём 12 мс на приход IPC.
  const prev = videoHints.get(contents.id)
  if (p.mediaType !== 'video' && (!prev || Date.now() - prev.at > 600)) {
    setTimeout(() => emitPageMenu(contents, p), 12)
    return
  }
  emitPageMenu(contents, p)
}

async function savePage(contents: WebContents): Promise<void> {
  const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents) ?? win
  if (!owner) return
  const title = (contents.getTitle() || 'страница').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'страница'
  const { canceled, filePath } = await dialog.showSaveDialog(owner, {
    title: 'Сохранить страницу как',
    defaultPath: path.join(getDownloadDir(), title + '.html'),
    filters: [
      { name: 'Веб-страница целиком (*.html)', extensions: ['html', 'htm'] },
      { name: 'Веб-страница, один файл (*.mhtml)', extensions: ['mhtml'] },
      { name: 'Только HTML (*.html)', extensions: ['html', 'htm'] }
    ]
  })
  if (canceled || !filePath) return
  const lower = filePath.toLowerCase()
  const format = lower.endsWith('.mhtml') || lower.endsWith('.mht') ? 'MHTML' : 'HTMLComplete'
  await contents.savePage(filePath, format)
}

function runPageAction(contents: WebContents, a: PageAction): void {
  const ownerWin = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents) ?? win
  const ownerUi = contents.hostWebContents ?? liveWinWc()
  switch (a.type) {
    case 'edit':
      if (ALLOWED_EDIT_CMDS.has(a.cmd)) contents[a.cmd]()
      break
    case 'replace':
      if (typeof a.word === 'string') contents.replaceMisspelling(a.word)
      break
    case 'add-word':
      if (typeof a.word === 'string') contents.session.addWordToSpellCheckerDictionary(a.word)
      break
    case 'copy-image':
      void copyPageImage(
        contents,
        { x: a.x, y: a.y, srcURL: a.srcURL, frameURL: a.frameURL },
        ownerWin,
        (img) => notifyCopied({ title: 'Картинка скопирована', image: thumbOf(img) }, ownerUi)
      )
      break
    case 'download':
      if (a.saveAs) markNextSaveAs(contents.id, a.url)
      contents.downloadURL(a.url)
      break
    case 'download-video':
      void downloadPageVideo(contents, a.video, (info) => notifyCopied(info, ownerUi))
      break
    case 'save-page':
      void savePage(contents)
      break
    case 'print':
      ;(contents.hostWebContents ?? liveWinWc())?.send('command', { type: 'print', wcId: contents.id })
      break
    case 'inspect':
      contents.inspectElement(Math.round(a.x), Math.round(a.y))
      break
    case 'back':
      contents.navigationHistory.goBack()
      break
    case 'forward':
      contents.navigationHistory.goForward()
      break
    case 'reload':
      contents.reload()
      break
    case 'media': {
      // userGesture=true: без него сайт не разрешит «картинку в картинке».
      const targetFrame = a.frameURL ? contents.mainFrame?.framesInSubtree.find((f) => f.url === a.frameURL) : null
      const mx = a.cx != null && a.cx > 0 ? a.cx : a.x / contents.getZoomFactor()
      const my = a.cy != null && a.cy > 0 ? a.cy : a.y / contents.getZoomFactor()
      void (targetFrame ?? contents).executeJavaScript(mediaScript(a.op, mx, my), true)
      break
    }
    case 'copy-frame': {
      const mx = a.cx != null && a.cx > 0 ? a.cx : a.x / contents.getZoomFactor()
      const my = a.cy != null && a.cy > 0 ? a.cy : a.y / contents.getZoomFactor()
      void copyVideoFrame(contents, mx, my, a.frameURL)
      break
    }
    case 'paste-plain':
      contents.pasteAndMatchStyle()
      break
    case 'pdf':
      void saveAsPdf(contents)
      break
  }
}

/** Скрипт для видео/аудио под курсором: ищем медиа-элемент сквозь оверлеи и открытые Shadow DOM. */
function findMediaJs(x: number, y: number): string {
  return `((px, py) => {
    const seen = new Set();
    const walk = (root, depth) => {
      if (!root || depth > 8 || seen.has(root)) return null;
      seen.add(root);
      const list = typeof root.elementsFromPoint === 'function' ? root.elementsFromPoint(px, py) : [];
      for (const el of list) {
        if (el instanceof HTMLMediaElement) return el;
        if (el && el.shadowRoot) {
          const hit = walk(el.shadowRoot, depth + 1);
          if (hit) return hit;
        }
      }
      return null;
    };
    return walk(document, 0);
  })(${Number(x) || 0}, ${Number(y) || 0})`
}

function mediaScript(op: string, x: number, y: number): string {
  const m = findMediaJs(x, y)
  const body: Record<string, string> = {
    pip: `if (document.pictureInPictureElement === m) document.exitPictureInPicture(); else if (m instanceof HTMLVideoElement) { m.disablePictureInPicture = false; m.requestPictureInPicture() }`,
    loop: 'm.loop = !m.loop',
    controls: 'm.controls = !m.controls',
    mute: 'm.muted = !m.muted',
    play: 'if (m.paused) m.play(); else m.pause()'
  }
  return `(() => { const m = ${m}; if (!m) return; ${body[op] ?? ''} })()`
}

/** Смещение вложенного фрейма относительно top-level viewport (для capturePage кросс-доменного видео). */
async function frameViewportOffset(contents: WebContents, targetFrame: Electron.WebFrameMain): Promise<{ x: number; y: number }> {
  let ox = 0
  let oy = 0
  let child: Electron.WebFrameMain | null = targetFrame
  while (child && child !== contents.mainFrame) {
    const parent: Electron.WebFrameMain | null = child.parent
    if (!parent || parent.detached) break
    const childUrl = child.url
    try {
      const delta = (await parent.executeJavaScript(
        `((url) => {
          const frames = [...document.querySelectorAll('iframe, frame')];
          const match = frames.find((f) => {
            try { return f.contentWindow && f.contentWindow.location && f.contentWindow.location.href === url } catch {}
            return f.src === url;
          }) || frames.find((f) => url && f.src && url.startsWith(f.src));
          if (!match) return { x: 0, y: 0 };
          const r = match.getBoundingClientRect();
          const cs = getComputedStyle(match);
          return {
            x: r.left + (parseFloat(cs.borderLeftWidth) || 0) + (parseFloat(cs.paddingLeft) || 0),
            y: r.top + (parseFloat(cs.borderTopWidth) || 0) + (parseFloat(cs.paddingTop) || 0)
          };
        })(${JSON.stringify(childUrl)})`
      )) as { x: number; y: number } | null
      if (delta && Number.isFinite(delta.x) && Number.isFinite(delta.y)) {
        ox += delta.x
        oy += delta.y
      }
    } catch {
      break
    }
    child = parent
  }
  return { x: ox, y: oy }
}

/** Кадр видео в буфер обмена: сначала чисто через canvas, если сайт не даёт — снимком области. */
async function copyVideoFrame(contents: WebContents, x: number, y: number, frameURL?: string): Promise<void> {
  const targetFrame = frameURL ? contents.mainFrame?.framesInSubtree.find((f) => f.url === frameURL) : null
  const res = (await (targetFrame ?? contents).executeJavaScript(
    `(() => { const v = ${findMediaJs(x, y)}; if (!(v instanceof HTMLVideoElement)) return null;
      try { const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
        c.getContext('2d').drawImage(v, 0, 0); return { data: c.toDataURL('image/png') } }
      catch (e) { const r = v.getBoundingClientRect(); return { rect: { x: r.left, y: r.top, w: r.width, h: r.height } } } })()`,
    true
  )) as { data?: string; rect?: { x: number; y: number; w: number; h: number } } | null
  if (!res) return
  let img: Electron.NativeImage | null = null
  if (res.data && res.data.length > 32) img = nativeImage.createFromDataURL(res.data)
  else if (res.rect) {
    let rx = res.rect.x
    let ry = res.rect.y
    if (targetFrame && targetFrame !== contents.mainFrame) {
      const off = await frameViewportOffset(contents, targetFrame)
      rx += off.x
      ry += off.y
    }
    const z = contents.getZoomFactor()
    img = await contents.capturePage({
      x: Math.max(0, Math.round(rx * z)),
      y: Math.max(0, Math.round(ry * z)),
      width: Math.max(1, Math.round(res.rect.w * z)),
      height: Math.max(1, Math.round(res.rect.h * z))
    })
  }
  if (!img || img.isEmpty()) return
  await writeImage(img)
  notifyCopied({ title: 'Кадр скопирован', image: thumbOf(img) }, contents.hostWebContents ?? liveWinWc())
}

/** В Electron 44 буфер обмена асинхронный, как в вебе: картинка кладётся через ClipboardItem. */
async function writeImage(img: Electron.NativeImage): Promise<void> {
  const png = img.toPNG()
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await clipboard.write([new ClipboardItem({ 'image/png': new Blob([new Uint8Array(png)], { type: 'image/png' }) })])
      return
    } catch (err) {
      if (attempt === 2) throw err
      await new Promise((r) => setTimeout(r, 80))
    }
  }
}

// ---------- Плашка «Скопировано» ----------
// Что именно попало в буфер, интерфейс показывает плашкой внизу страницы. Читаем сам буфер, а не слова
// страницы: сайт мог подменить текст в обработчике copy, и показать надо то, что вставится.

function notifyCopied(c: CopiedInfo, targetUi?: WebContents | null): void {
  if (targetUi && !targetUi.isDestroyed() && trustedUi(targetUi)) {
    targetUi.send('copied', c)
    return
  }
  sendUi('copied', c)
}

/** Уменьшенная копия для плашки: в интерфейс не тащим многомегабайтный PNG. */
function thumbOf(img: Electron.NativeImage): string {
  const { width, height } = img.getSize()
  const k = Math.min(1, 160 / Math.max(width, height, 1))
  return (k < 1 ? img.resize({ width: Math.max(1, Math.round(width * k)), height: Math.max(1, Math.round(height * k)) }) : img).toDataURL()
}

/** Картинка из буфера обмена, если она там есть. */
async function clipboardImage(): Promise<Electron.NativeImage | null> {
  try {
    if (!(await clipboard.has('image/png'))) return null
    for (const item of await clipboard.read()) {
      if (!item.types.includes('image/png')) continue
      const blob = (await item.getType('image/png')) as Blob
      const img = nativeImage.createFromBuffer(Buffer.from(await blob.arrayBuffer()))
      if (!img.isEmpty()) return img
    }
  } catch {
    // буфер занят другой программой — плашку просто не покажем
  }
  return null
}

async function saveAsPdf(contents: WebContents): Promise<void> {
  const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents) ?? win
  if (!owner) return
  const title = (contents.getTitle() || 'страница').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'страница'
  const { canceled, filePath } = await dialog.showSaveDialog(owner, {
    defaultPath: path.join(getDownloadDir(), title + '.pdf'),
    filters: [{ name: 'PDF', extensions: ['pdf'] }]
  })
  if (canceled || !filePath || contents.isDestroyed()) return
  await contents.executeJavaScript('window.__masakiGlass?.suspend?.()').catch(() => undefined)
  try {
    const pdf = await contents.printToPDF({ printBackground: true })
    await fs.promises.writeFile(filePath, pdf)
  } finally {
    if (!contents.isDestroyed()) {
      await contents.executeJavaScript('window.__masakiGlass?.resume?.()').catch(() => undefined)
    }
  }
}

// ---------- Аддоны: блокировщик рекламы и расширения Chrome ----------

let blocker: ElectronBlocker | null = null
let adblockQueue: Promise<unknown> = Promise.resolve()

/** Включения и выключения идут строго по очереди: иначе блокировщик дважды регистрирует свои обработчики. */
function applyAdblock(on: boolean): Promise<{ ok: boolean; error?: string }> {
  const run = adblockQueue.then(() => applyAdblockNow(on))
  adblockQueue = run.catch(() => undefined)
  return run
}

const fetchWithTimeout: typeof fetch = (input, init) => {
  const timeout = AbortSignal.timeout(15_000)
  const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout
  return fetch(input, { ...init, signal })
}

async function applyAdblockNow(on: boolean): Promise<{ ok: boolean; error?: string }> {
  const ses = session.fromPartition(activePartition())
  try {
    if (on) {
      if (!blocker) {
        // Фильтры Ghostery (реклама и трекеры) кэшируются в профиле, чтобы не качать их при каждом запуске.
        const cache = path.join(app.getPath('userData'), 'adblock-engine.bin')
        blocker = await ElectronBlocker.fromPrebuiltAdsAndTracking(
          fetchWithTimeout,
          profiles.isIncognito()
            ? undefined
            : {
                path: cache,
                read: fs.promises.readFile,
                write: fs.promises.writeFile
              }
        )
      }
      if (!blocker.isBlockingEnabled(ses)) blocker.enableBlockingInSession(ses)
    } else if (blocker) {
      if (blocker.isBlockingEnabled(ses)) blocker.disableBlockingInSession(ses)
      // Освобождаем ~20–40 МБ кучи движка Ghostery, когда блокировщик выключен.
      blocker = null
    }
    // Блокировщик ставит свой onHeadersReceived/onBeforeRequest и, выключаясь, снимает любой:
    // восстанавливаем общий сетевой конвейер (YouCloud, DNR и webRequest расширений).
    syncSessionWebRequest(ses)
    return { ok: true }
  } catch (e) {
    return { ok: false, error: String(e) }
  }
}

function extInfo(e: Electron.Extension): ExtensionInfo {
  return extensions.infoOf(e)
}

/** Установленные расширения: загруженные и отключённые пользователем. */
function extList(): ExtensionInfo[] {
  const loaded = session.fromPartition(activePartition()).extensions.getAllExtensions().map(extInfo)
  const ids = new Set(loaded.map((e) => e.id))
  const off = settings.addons.disabledExtensions.filter((d) => !ids.has(d.id)).map(extensions.infoOfDisabled)
  return [...loaded, ...off].sort((a, b) => a.name.localeCompare(b.name))
}

/** Поменять настройки расширений из главного процесса — интерфейс узнает о них, как о пришедших с Диска. */
function setAddons(patch: Partial<Settings['addons']>): void {
  applySettings({ ...settings, addons: { ...settings.addons, ...patch } }, true)
}

/** Ответы на «добавить расширение?» из магазина. */
const installPrompts = new Map<string, (allow: boolean) => void>()
let extChangedTimer: NodeJS.Timeout | undefined
function extChanged(): void {
  clearTimeout(extChangedTimer)
  extChangedTimer = setTimeout(() => liveWinWc()?.send('ext:changed'), 150)
}

function startExtensions(): Promise<void> {
  return extensions.initExtensions({
    session: session.fromPartition(activePartition()),
    win: () => win,
    send,
    disabled: () => settings.addons.disabledExtensions.map((d) => d.id),
    changed: extChanged,
    onWebRequestTopologyChanged: () => syncSessionWebRequest(session.fromPartition(activePartition())),
    historyList: () => history,
    clearHistory: () => {
      history = []
      if (!profiles.isIncognito()) historyFile.write(history, 0)
      sync.onHistoryCleared()
    },
    favoritesList: () => settings.favorites,
    setFavorites: (favorites) => applySettings({ ...settings, favorites }, true),
    downloadsList: () => listDownloads(),
    searchQuery: (url) => send({ type: 'open-url', url }),
    confirmInstall: async (p) => {
      const ok = await new Promise<boolean>((resolve) => {
        // Без ответа магазин ждёт вечно («навсегда устанавливает»): окно перезагрузилось, ответ утерян.
        // Через три минуты считаем отказом — кнопку «Установить» на сайте можно нажать снова.
        let settled = false
        const done = (allow: boolean, dismiss = false): void => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (installPrompts.get(p.id) === handle) installPrompts.delete(p.id)
          if (dismiss && win && !win.isDestroyed()) win.webContents.send('ext:install-dismiss', p.id)
          resolve(allow)
        }
        const handle = (allow: boolean): void => done(allow, false)
        const timer = setTimeout(() => done(false, true), 3 * 60_000)
        timer.unref()
        if (!win) return done(false, false)
        installPrompts.get(p.id)?.(false)
        installPrompts.set(p.id, handle)
        if (win.isMinimized()) win.restore()
        win.webContents.send('ext:install-prompt', p)
      })
      if (ok && settings.addons.disabledExtensions.some((d) => d.id === p.id)) {
        setAddons({ disabledExtensions: settings.addons.disabledExtensions.filter((d) => d.id !== p.id) })
      }
      return ok
    }
  })
}

async function loadSavedExtensions(): Promise<void> {
  if (profiles.isIncognito()) return
  const ext = session.fromPartition(activePartition()).extensions
  const off = new Set(settings.addons.disabledExtensions.map((d) => d.path))
  for (const p of settings.addons.extensions) {
    // YouCloud встроен в Masaki: его расширение здесь не работает и мешало бы мосту.
    if (isYouCloudExtension(p) || off.has(p)) continue
    try {
      await ext.loadExtension(p, { allowFileAccess: true })
    } catch (e) {
      console.error('Не удалось загрузить расширение', p, e)
    }
  }
}

// ---------- Сессия вкладок: права, загрузки ----------

const alwaysAllowed = new Set(['fullscreen', 'clipboard-sanitized-write', 'pointerLock', 'keyboardLock'])
// Права устройств и демонстрации: их «разрешение» — наш выборщик (devices.ts), лишний вопрос лишь мешает.
const devicePermissions = new Set(['usb', 'hid', 'serial', 'bluetooth', 'display-capture'])
const permissionsFile = new JsonFile<Record<string, boolean>>('permissions.json')
/** Решения «origin|право». Камера и микрофон — разные права: разрешённый микрофон не открывает камеру. */
let decisions: Record<string, boolean> = {}
/** Права и ожидающие ответы привязаны к владельцу UI-окна (главному или appWindow). */
const pendingPermissions = new Map<
  string,
  { owner: WebContents; done: (allow: boolean, remember: boolean) => void; cleanup: () => void }
>()

/** Полный origin: http и https одного хоста, как и разные порты, — разные сайты. */
function originOf(url: string): string {
  try {
    const u = new URL(url)
    // У file: origin непрозрачный — все локальные файлы делят одно решение, как и раньше.
    if (u.protocol === 'file:') return 'file://'
    return u.origin === 'null' ? url : u.origin
  } catch {
    return url
  }
}

/** Как показать origin человеку: https — просто хост, остальное — со схемой, как в Chrome. */
function originLabel(origin: string): string {
  if (origin === 'file://') return 'Этот файл'
  return origin.startsWith('https://') ? origin.slice('https://'.length) : origin
}

/** Какие права нужны запросу media. Без типов не угадываем: нужны оба. */
function mediaPermissions(types: readonly string[]): string[] {
  const needs = [...(types.includes('video') ? ['camera'] : []), ...(types.includes('audio') ? ['microphone'] : [])]
  return needs.length ? needs : ['camera', 'microphone']
}

/** Старые решения (по 0.5.1) хранились по хосту без схемы, а камера с микрофоном — одним правом media. */
function migratePermissions(saved: Record<string, unknown>): Record<string, boolean> {
  const result: Record<string, boolean> = {}
  let changed = false
  for (const [key, allow] of Object.entries(saved)) {
    const cut = key.lastIndexOf('|')
    const origin = key.slice(0, cut)
    const permission = key.slice(cut + 1)
    if (cut <= 0 || typeof allow !== 'boolean') {
      changed = true
    } else if (origin.includes('://')) {
      result[key] = allow
    } else {
      changed = true
      // Неизвестно, что разрешали — камеру или микрофон: пусть сайт спросит снова.
      if (permission !== 'media') result[legacyOrigin(origin) + '|' + permission] = allow
    }
  }
  if (changed && !profiles.isIncognito()) permissionsFile.write(result, 0)
  return result
}

/** Такие права Chromium даёт только защищённым страницам: вне localhost решение принималось для https. */
function legacyOrigin(host: string): string {
  if (host === 'Этот файл') return 'file://'
  const name = host.replace(/:\d+$/, '').replace(/^\[(.*)\]$/, '$1')
  const local = name === 'localhost' || name.endsWith('.localhost') || name.startsWith('127.') || name === '::1'
  return (local ? 'http://' : 'https://') + host
}

const permissionLabels: Record<string, string> = {
  geolocation: 'Местоположение',
  camera: 'Камера',
  microphone: 'Микрофон',
  notifications: 'Уведомления',
  'clipboard-read': 'Буфер обмена',
  midi: 'MIDI-устройства',
  midiSysex: 'MIDI-устройства',
  'idle-detection': 'Данные об активности',
  'storage-access': 'Хранилище других сайтов',
  'top-level-storage-access': 'Хранилище других сайтов',
  usb: 'USB-устройства',
  hid: 'HID-устройства',
  serial: 'Последовательные порты',
  bluetooth: 'Bluetooth',
  'display-capture': 'Демонстрация экрана',
  'local-network': 'Локальная сеть',
  sensors: 'Датчики движения'
}

/** asked — права, о которых спрашиваем (у media — только ещё не решённые camera/microphone). */
function describePermission(permission: string, asked: string[]): Omit<PermissionPrompt, 'id' | 'origin'> | null {
  switch (permission) {
    case 'geolocation':
      return { kind: 'location', text: 'хочет знать, где вы находитесь' }
    case 'media': {
      const camera = asked.includes('camera')
      if (camera && asked.includes('microphone')) return { kind: 'media', text: 'хочет использовать камеру и микрофон' }
      if (camera) return { kind: 'camera', text: 'хочет использовать камеру' }
      return { kind: 'mic', text: 'хочет использовать микрофон' }
    }
    case 'notifications':
      return { kind: 'notifications', text: 'хочет показывать уведомления' }
    case 'clipboard-read':
      return { kind: 'clipboard', text: 'хочет читать буфер обмена' }
    default:
      return permissionLabels[permission] ? { kind: 'other', text: `запрашивает доступ: ${permissionLabels[permission].toLowerCase()}` } : null
  }
}

/**
 * Единственный onHeadersReceived сессии вкладок: Electron держит одного слушателя на событие, а ответы
 * нужны и YouCloud (звук YouTube, который слышит волна плеера), и блокировщику рекламы (его CSP).
 * Без блокировщика слушаем только googlevideo.
 * Исключение до callback оставило бы запрос висеть навсегда — страница «намертво зависает», поэтому
 * любой сбой отвечает пустым продолжением.
 */
function syncSessionWebRequest(ses: Electron.Session): void {
  const blocking = (): boolean => !!blocker?.isBlockingEnabled(ses)
  const uiId = (): number | undefined => (win && !win.isDestroyed() ? win.webContents.id : undefined)

  // 1. onBeforeRequest: очистка пустого pageId на Google, встроенный блокировщик + DNR/webRequest расширений.
  const hasExtBeforeReq = extNet.hasAnyDnrRules() || extNet.hasListenersFor('onBeforeRequest')
  const needBeforeReq = blocking() || hasExtBeforeReq
  const beforeReqUrls = needBeforeReq ? ['<all_urls>'] : ['https://*.google.com/*']
  ses.webRequest.onBeforeRequest({ urls: beforeReqUrls }, (details, callback) => {
    try {
      if (details.resourceType === 'mainFrame' && details.method === 'GET') {
        const clean = stripEmptyGooglePageId(details.url)
        if (clean) return callback({ redirectURL: clean })
      }
      if (!needBeforeReq) return callback({})
      if (blocking() && blocker) {
        let handledByGhostery = false
        blocker.onBeforeRequest(details, (res) => {
          if (res && (res.cancel || res.redirectURL)) {
            handledByGhostery = true
            callback(res)
          }
        })
        if (handledByGhostery) return
      }
      if (!extNet.hasAnyDnrRules() && !extNet.hasListenersFor('onBeforeRequest')) {
        callback({})
        return
      }
      void extNet
        .handleBeforeRequest(details, uiId())
        .then((res) => callback(res ?? {}))
        .catch(() => callback({}))
    } catch {
      callback({})
    }
  })

  // 2. onBeforeSendHeaders: вход Google (Firefox UA), YouCloud (ycr=), SoundCloud, плюс DNR modifyHeaders / webRequest.
  const needHeadersIn = extNet.hasAnyDnrHeaderRules() || extNet.hasListenersFor('onBeforeSendHeaders')
  const sendHeaderUrls = needHeadersIn
    ? ['<all_urls>']
    : ['https://accounts.google.com/*', ...YOUCLOUD_HEADER_URLS, ...SOUNDCLOUD_API_URLS]
  ses.webRequest.onBeforeSendHeaders({ urls: sendHeaderUrls }, (details, callback) => {
    const headers = details.requestHeaders
    try {
      noteSoundCloudRequest(headers)
      noteSpotifyRequest(details)
      if (GOOGLE_LOGIN.test(details.url)) {
        // Firefox ESR нужен только для верхнего документа accounts.google.com и его собственных запросов
        // (согласовано с preload/popup.ts). Фоновые XHR/iframe со страниц Google (ogs.google.com, Gmail,
        // Gemini) и наш ListAccounts с source=ChromiumBrowser остаются с Chrome UA и своим Origin.
        if (isGoogleAccountTopLevel(details)) {
          setHeader(headers, 'User-Agent', FIREFOX_UA)
          for (const name of Object.keys(headers)) if (/^sec-ch-ua/i.test(name)) delete headers[name]
        }
        // Список аккаунтов Google отдаёт только запросу с Origin: ставим его лишь нашему main-запросу
        // (без webContents и без собственного Origin), чтобы не ломать CORS виджету ogs.google.com.
        if (details.url.includes('/ListAccounts') && details.webContentsId === undefined && !hasHeader(headers, 'origin')) {
          setHeader(headers, 'Origin', 'https://www.google.com')
        }
        callback({ requestHeaders: headers })
        return
      }
      const yc = overrideHeaders(details.url, headers)
      if (yc) {
        callback({ requestHeaders: yc })
        return
      }
      if (!extNet.hasAnyDnrHeaderRules() && !extNet.hasListenersFor('onBeforeSendHeaders')) {
        callback({ requestHeaders: headers })
        return
      }
      void extNet
        .handleBeforeSendHeaders(details, headers, uiId())
        .then((next) => callback({ requestHeaders: next ?? headers }))
        .catch(() => callback({ requestHeaders: headers }))
    } catch {
      callback({ requestHeaders: headers })
    }
  })

  // 3. onHeadersReceived: YouCloud (звук YouTube), встроенный Ghostery CSP и DNR/webRequest расширений.
  const hasExtHeadersOut = extNet.hasAnyDnrHeaderRules() || extNet.hasListenersFor('onHeadersReceived')
  const needHeadersOut = blocking() || hasExtHeadersOut
  const headersOutFilter: Electron.WebRequestFilter = hasExtHeadersOut
    ? { urls: ['<all_urls>'] }
    : blocking()
      // Ghostery обрабатывает только mainFrame/subFrame, но YouCloud нужен CORS на медиа-потоках (xhr/media).
      ? { urls: ['<all_urls>'], types: ['mainFrame', 'subFrame', 'xhr', 'media'] }
      : { urls: YOUCLOUD_MEDIA_URLS }
  ses.webRequest.onHeadersReceived(headersOutFilter, (details, callback) => {
    try {
      const ycMedia = readableMedia(details)
      if (ycMedia) return callback({ responseHeaders: ycMedia })
      if (!needHeadersOut) return callback({})

      const afterGhostery = (res: Electron.HeadersReceivedResponse): void => {
        const mergedDetails: Electron.OnHeadersReceivedListenerDetails = res?.responseHeaders
          ? { ...details, responseHeaders: res.responseHeaders as Record<string, string[]> }
          : details
        if (!extNet.hasAnyDnrHeaderRules() && !extNet.hasListenersFor('onHeadersReceived')) {
          return callback(res ?? {})
        }
        void extNet
          .handleHeadersReceived(mergedDetails, uiId())
          .then((next) => callback(next ? { responseHeaders: next } : (res ?? {})))
          .catch(() => callback(res ?? {}))
      }

      if (blocker && blocking() && (details.resourceType === 'mainFrame' || details.resourceType === 'subFrame')) {
        try {
          return blocker.onHeadersReceived(details, afterGhostery)
        } catch {
          return afterGhostery({})
        }
      }
      afterGhostery({})
    } catch {
      callback({})
    }
  })

  // 4. Остальные наблюдательные события chrome.webRequest и пассивный перехват видеопотоков вкладки.
  extNet.attachWebRequestObservers(ses, () => liveWinWc() ?? undefined, noteMediaResponse)
}

function setupBrowsingSession(): void {
  const ses = session.fromPartition(activePartition())
  initExternalProtocols(sendUi, (url) => openBrowserTab(url))
  ses.setUserAgent(chromeUserAgent())
  // Всплывающим окнам вкладок preload из настроек окна Electron не даёт (окно открыто из webview), поэтому
  // скрипт входа Google — на всю сессию: во вкладках он повторяет guest.ts, в окне «Войти через Google» — один.
  ses.registerPreloadScript({ type: 'frame', id: 'masaki-popup', filePath: path.join(__dirname, '../preload/popup.js') })
  ses.registerPreloadScript({ type: 'frame', id: 'masaki-tab-lifecycle', filePath: path.join(__dirname, '../preload/tab-lifecycle.js') })
  // guest.js тоже сессионный: он должен работать в iframe — там живут формы входа и запросы ключей
  // доступа (пароль подставляется по origin самого фрейма, не сайта сверху).
  ses.registerPreloadScript({ type: 'frame', id: 'masaki-tab-guest', filePath: path.join(__dirname, '../preload/guest.js') })
  syncSessionWebRequest(ses)
  try {
    ses.setSpellCheckerLanguages(['ru', 'en-US'])
  } catch {
    // На некоторых системах список языков задаёт сама ОС.
  }

  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    if (alwaysAllowed.has(permission) || devicePermissions.has(permission)) return true
    const origin = originOf(requestingOrigin)
    const type = details.mediaType
    const asked = permission === 'media' ? mediaPermissions(type && type !== 'unknown' ? [type] : []) : [permission]
    return asked.every((p) => decisions[origin + '|' + p] === true)
  })

  // Вопрос задаёт интерфейс Masaki (стеклянная плашка), а не системное окно Windows.
  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    if (permission === 'openExternal') {
      // Chromium тоже запрашивает это право для URI, прошедших мимо событий навигации.
      // Открытие после ответа выполняем сами, чтобы не было двух запусков приложения.
      callback(false)
      if (wc) requestExternal(wc, (details as Electron.OpenExternalPermissionRequest).externalURL ?? '')
      return
    }
    if (alwaysAllowed.has(permission)) return callback(true)
    // USB/HID/Serial/Bluetooth и демонстрация экрана: решение принимает наш выборщик устройств.
    if (devicePermissions.has(permission)) return callback(true)
    // getDisplayMedia приходит как media-запрос без типа (не камера и не микрофон — камера была бы
    // 'video'): настоящие ворота — наш выборщик источника, так что пускаем без лишнего вопроса.
    if (permission === 'media' && Array.isArray((details as Electron.MediaAccessPermissionRequest).mediaTypes) &&
        (details as Electron.MediaAccessPermissionRequest).mediaTypes?.length === 0) {
      // getDisplayMedia приходит media-запросом с ПУСТЫМ списком типов (у getUserMedia типы перечислены).
      // Настоящие ворота — наш выборщик источника в devices.ts: пускаем без лишнего вопроса.
      return callback(true)
    }
    const rawOwner = wc?.hostWebContents
    const owner = rawOwner && trustedUi(rawOwner) ? rawOwner : wc && wc.getType() === 'window' && win && !win.isDestroyed() ? win.webContents : null
    if (!owner || owner.isDestroyed() || isInTray()) return callback(false)
    const origin = originOf(details.requestingUrl)
    const needs = permission === 'media' ? mediaPermissions((details as Electron.MediaAccessPermissionRequest).mediaTypes ?? []) : [permission]
    const known = needs.map((p) => decisions[origin + '|' + p] as boolean | undefined)
    // Половину запроса Chromium выдать не умеет: запрещённая камера отклоняет и «камеру с микрофоном».
    if (known.includes(false)) return callback(false)
    const asked = needs.filter((_p, i) => known[i] === undefined)
    if (!asked.length) return callback(true)
    const prompt = describePermission(permission, asked)
    if (!prompt) return callback(false)
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let settled = false
    const onNav = (_e: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame && !isInPlace) drop()
    }
    const cleanup = (): void => {
      if (wc && !wc.isDestroyed()) {
        wc.removeListener('destroyed', drop)
        wc.removeListener('render-process-gone', drop)
        wc.removeListener('did-start-navigation', onNav)
      }
    }
    const done = (allow: boolean, remember: boolean): void => {
      if (settled) return
      settled = true
      pendingPermissions.delete(id)
      cleanup()
      if (remember) {
        for (const p of asked) decisions[origin + '|' + p] = allow
        if (!profiles.isIncognito()) permissionsFile.write(decisions, 300)
      }
      callback(allow)
    }
    // Вкладку закрыли, упала или увели со страницы — вопрос больше не актуален.
    const drop = (): void => {
      if (!pendingPermissions.has(id)) return
      done(false, false)
      if (!owner.isDestroyed()) owner.send('permission-dismiss', id)
    }
    pendingPermissions.set(id, { owner, done, cleanup })
    wc.once('destroyed', drop)
    wc.on('render-process-gone', drop)
    wc.on('did-start-navigation', onNav)
    owner.send('permission', { id, wcId: wc.id, origin: originLabel(origin), ...prompt })
  })

  ses.on('will-download', (_e, item, wc) => {
    // Ссылка открылась новой вкладкой, а там файл: страница не загрузилась, вкладка осталась пустой.
    if (wc && !wc.isDestroyed() && wc.getType() === 'webview' && (!wc.getURL() || wc.getURL() === 'about:blank')) {
      send({ type: 'close-empty-tab', wcId: wc.id })
    }
    trackDownload(item, wc)
  })
}

// ---------- Окно ----------

let dlDragActive = false
let dlDragPath: string | null = null
let dlDragEndedAt = 0

function isSelfDownloadDrop(url: string): boolean {
  if (!dlDragPath || (!dlDragActive && Date.now() - dlDragEndedAt > 600)) return false
  if (!url.startsWith('file:')) return false
  try {
    const dropped = path.resolve(fileURLToPath(url))
    return process.platform === 'win32'
      ? dropped.toLowerCase() === dlDragPath.toLowerCase()
      : dropped === dlDragPath
  } catch {
    return false
  }
}

function windowState(): { maximized: boolean; fullscreen: boolean } {
  return { maximized: !!win?.isMaximized(), fullscreen: !!win?.isFullScreen() }
}

function createWindow(saved: { bounds: Electron.Rectangle; maximized: boolean } | null): void {
  setCreatingMainWindow(false)
  resetUiReady()
  // Восстанавливаем размер и положение, если прошлый экран всё ещё подключён.
  const onScreen =
    saved && screen.getAllDisplays().some((d) => {
      const a = d.workArea
      const b = saved.bounds
      return b.x < a.x + a.width && b.x + b.width > a.x && b.y < a.y + a.height && b.y + b.height > a.y
    })
  const dark = settings.scheme === 'dark' || (settings.scheme === 'system' && nativeTheme.shouldUseDarkColors)
  const additionalArguments = [
    `--masaki-partition=${activePartition()}`,
    ...(profiles.isIncognito() ? ['--masaki-incognito'] : [])
  ]
  win = new BrowserWindow({
    width: onScreen ? saved.bounds.width : 1360,
    height: onScreen ? saved.bounds.height : 860,
    ...(onScreen ? { x: saved.bounds.x, y: saved.bounds.y } : {}),
    minWidth: 760,
    minHeight: 520,
    // На Mac — родные «светофоры» в шапке боковой панели (их место там держит .mac .side-top),
    // на Windows — окно без рамки и свои кнопки окна.
    ...(process.platform === 'darwin' ? { titleBarStyle: 'hidden' as const, trafficLightPosition: { x: 24, y: 31 } } : { frame: false }),
    show: false,
    skipTaskbar: testHeadless,
    title: profiles.isIncognito() ? 'Инкогнито — Masaki' : 'Masaki',
    icon: app.isPackaged ? undefined : path.join(__dirname, '../../build/icon.png'),
    backgroundColor: dark ? '#0D1513' : '#E3F1EE',
    webPreferences: {
      preload: path.join(__dirname, '../preload/index.js'),
      webviewTag: true,
      backgroundThrottling: !testHeadless,
      offscreen: testHeadless,
      sandbox: true,
      spellcheck: true,
      // Интерфейс узнаёт про инкогнито и партицию вкладок до первой отрисовки (preload читает process.argv).
      additionalArguments
    }
  })

  macTrafficLights()
  win.once('ready-to-show', () => {
    if (testHeadless) return
    if (onScreen && saved.maximized) win?.maximize()
    // Автотесты не забирают фокус: иначе то, что пользователь печатает, уходит в тестовое окно.
    if (process.env.MASAKI_TEST_INACTIVE) win?.showInactive()
    else win?.show()
  })
  win.on('close', (e) => {
    // Размер окна инкогнито взят у профиля и обратно не пишется: папку сотрут при закрытии.
    if (win && !profiles.isIncognito()) windowFile.write({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }, 0)
    const allowTrayClose = !testHeadless || process.env.MASAKI_TEST_TRAY === '1'
    if (!isQuitting() && !profiles.isIncognito() && allowTrayClose && settings.trayEnabled && settings.trayOnClose) {
      e.preventDefault()
      hideToTray()
    }
  })
  win.on('minimize', () => {
    if (!isInTray()) emitPowerMode('minimized')
  })
  win.on('restore', () => {
    if (!isInTray()) emitPowerMode('active')
  })
  win.on('show', () => {
    if (!isInTray() && !testHeadless) emitPowerMode('active')
  })
  if (allowTestEnvOverrides() && process.env.MASAKI_SELFTEST_URL) runSelfTest()
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'] as const) {
    win.on(ev as 'maximize', () => liveWinWc()?.send('win-state', windowState()))
  }
  // Специальные клавиши клавиатуры (WM_APPCOMMAND). Боковые кнопки мыши сюда обычно не доходят: Chromium
  // разбирает WM_XBUTTON* сам и отдаёт странице как mouseup с button 3/4 — их ловит preload/guest.ts ('nav:mouse').
  win.on('app-command', (_e, cmd) => {
    switch (cmd) {
      case 'browser-backward':
        navigateHistory('app', 'back')
        break
      case 'browser-forward':
        navigateHistory('app', 'forward')
        break
      case 'browser-refresh':
        send({ type: 'reload' })
        break
      case 'browser-stop':
        send({ type: 'stop' })
        break
      case 'browser-search':
        send({ type: 'palette', withUrl: false })
        break
      case 'browser-home':
      case 'new':
        // Домашняя страница Masaki — новая вкладка.
        send({ type: 'new-tab' })
        break
      case 'browser-favorites':
        send({ type: 'favorite' })
        break
      case 'find':
        send({ type: 'find' })
        break
      case 'close':
        send({ type: 'close-tab' })
        break
      case 'print':
        send({ type: 'print' })
        break
      case 'save':
        send({ type: 'save-page' })
        break
    }
  })
  const ui = win.webContents
  mainUiWc = ui
  win.on('closed', () => {
    win = null
    if (mainUiWc === ui) mainUiWc = null
    dropUiPending(ui, true)
    resetUiReady()
  })
  win.on('focus', () => sync.onFocus())

  attachShortcuts(ui, false)
  watchDndWindow(win)
  // Перезагрузка или краш интерфейса: он забыл про ждущие вопросы сайтов — снимаем их (иначе вкладка с
  // открытым alert осталась бы заблокированной навсегда). На первом старте ожидающих нет — не помешает.
  ui.on('did-finish-load', () => {
    dropUiPending(ui, true)
    onMainWindowReady()
  })
  ui.on('render-process-gone', () => {
    dropUiPending(ui, true)
    resetUiReady()
  })
  ui.once('destroyed', () => dropUiPending(ui, true))
  // Сам интерфейс никуда не уходит: ссылки и перетащенные файлы открываются вкладками.
  // Исключение — сорванный перенос собственного скачанного файла обратно в окно интерфейса.
  ui.on('will-navigate', (e, url) => {
    e.preventDefault()
    if (isSelfDownloadDrop(url)) return
    send({ type: 'open-url', url })
  })
  ui.setWindowOpenHandler(({ url }) => {
    send({ type: 'open-url', url })
    return { action: 'deny' }
  })
  prepareWebviewHost(ui)

  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(path.join(__dirname, '../renderer/index.html'))
}

/** Одинаковая изоляция страниц в браузере и окнах установленных сайтов. */
function prepareWebviewHost(ui: WebContents): void {
  ui.on('will-attach-webview', (_e, prefs, params) => {
    // guest.js ставится на всю сессию (см. setupBrowsingSession): атрибутом preload он выполнялся бы
    // только в главном фрейме, а пароли и ключи доступа нужны и в iframe. Без nodeIntegrationInSubFrames
    // preload'ы в подфреймах не запускаются вовсе; nodeIntegration при этом остаётся выключенным.
    prefs.nodeIntegration = false
    prefs.nodeIntegrationInSubFrames = true
    prefs.contextIsolation = true
    prefs.sandbox = true
    if (testHeadless) prefs.backgroundThrottling = false
    params.partition = activePartition()
    prepareTabRestore(ui, params)
    preparePendingOpen(ui, params)
  })
  // Даём Electron закончить attach: навигация прямо внутри этого события может заблокировать гостя.
  ui.on('did-attach-webview', (_event, contents) => {
    noteTabAttach(ui, contents)
    notePendingOpenAttach(ui, contents)
    setImmediate(() => {
      if (!contents.isDestroyed()) {
        restoreAttachedTab(contents)
        loadPendingOpen(contents)
      }
    })
  })
}

const APP_AUTH_HOST = /^(accounts|consent|myaccount)\.google\.|^login\.microsoftonline\.com$|^login\.live\.com$|^appleid\.apple\.com$|^id\.vk\.|^oauth\.vk\.|^passport\.yandex\.|^(auth|sso|login|oauth|id)\./i

/** Переходы в пределах одного сайта (eTLD+1) и страницы входа/OAuth остаются внутри окна приложения. */
function isAppInScope(appUrl: string, targetUrl: string): boolean {
  if (!targetUrl || targetUrl === 'about:blank') return true
  try {
    const a = new URL(appUrl)
    const t = new URL(targetUrl)
    if (t.protocol !== 'http:' && t.protocol !== 'https:') return false
    if (a.origin === t.origin) return true
    const da = getDomain(a.hostname)
    const dt = getDomain(t.hostname)
    if (da && dt && da === dt) return true
    if (APP_AUTH_HOST.test(t.hostname)) return true
    if (t.hostname === 'github.com' && /^\/(login|sessions?)/i.test(t.pathname)) return true
    return false
  } catch {
    return false
  }
}

function createAppWindow(url: string, name: string, iconDataUrl?: string): BrowserWindow {
  const dark = settings.scheme === 'dark' || (settings.scheme === 'system' && nativeTheme.shouldUseDarkColors)
  let winIcon: Electron.NativeImage | string | undefined = app.isPackaged ? undefined : path.join(__dirname, '../../build/icon.png')
  if (iconDataUrl && iconDataUrl.startsWith('data:image/')) {
    try {
      const img = nativeImage.createFromDataURL(iconDataUrl)
      if (!img.isEmpty()) winIcon = img
    } catch {
      // оставляем значок по умолчанию
    }
  }
  const owner = new BrowserWindow({
    width: 1200, height: 820, minWidth: 420, minHeight: 320, title: name,
    icon: winIcon,
    backgroundColor: dark ? '#1b1a1f' : '#ffffff',
    autoHideMenuBar: true, show: false, skipTaskbar: testHeadless,
    webPreferences: { preload: path.join(__dirname, '../preload/index.js'), sandbox: true, contextIsolation: true,
      nodeIntegration: false, webviewTag: true, offscreen: testHeadless, backgroundThrottling: !testHeadless,
      additionalArguments: [
        `--masaki-partition=${activePartition()}`,
        '--masaki-app-url=' + encodeURIComponent(url),
        ...(profiles.isIncognito() ? ['--masaki-incognito'] : [])
      ] }
  })
  appWindows.add(owner)
  const appUi = owner.webContents
  owner.once('closed', () => {
    appWindows.delete(owner)
    dropUiPending(appUi)
  })
  owner.once('ready-to-show', () => {
    if (testHeadless) return
    if (process.env.MASAKI_TEST_INACTIVE) owner.showInactive()
    else {
      owner.show()
      owner.focus()
    }
  })
  for (const ev of ['maximize', 'unmaximize', 'enter-full-screen', 'leave-full-screen', 'restore'] as const) {
    owner.on(ev as 'maximize', () => {
      if (!owner.isDestroyed()) owner.webContents.send('win-state', { maximized: owner.isMaximized(), fullscreen: owner.isFullScreen() })
    })
  }
  prepareWebviewHost(appUi)
  attachShortcuts(appUi, false)
  watchDndWindow(owner)
  appUi.on('did-finish-load', () => dropUiPending(appUi))
  appUi.on('render-process-gone', () => dropUiPending(appUi))
  appUi.once('destroyed', () => dropUiPending(appUi))
  appUi.on('will-navigate', (event, target) => { event.preventDefault(); openBrowserTab(target) })
  appUi.setWindowOpenHandler(({ url: target }) => { openBrowserTab(target); return { action: 'deny' } })
  appUi.on('did-attach-webview', (_e, guest) => {
    guest.on('page-title-updated', (_e, title) => {
      if (!owner.isDestroyed()) owner.setTitle(title ? `${title} — ${name}` : name)
    })
    guest.on('will-navigate', (event, target) => {
      if (!isAppInScope(url, target)) {
        event.preventDefault()
        openBrowserTab(target)
      }
    })
  })
  if (process.env.ELECTRON_RENDERER_URL) void owner.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void owner.loadFile(path.join(__dirname, '../renderer/index.html'))
  return owner
}

function openBrowserTab(url: string, opts?: { eager?: boolean; referrer?: string }): void {
  const cmd: Command = { type: 'open-url', url, eager: opts?.eager, referrer: opts?.referrer }
  if (win && !win.isDestroyed()) {
    if (isInTray()) showFromTray()
    else {
      if (win.isMinimized()) win.restore()
      if (!testHeadless && !process.env.MASAKI_TEST_INACTIVE) win.show()
    }
    queueCommand(cmd)
  } else {
    clearTrayState()
    if (!launchUrl && !opts?.eager && !opts?.referrer) launchUrl = url
    else queueCommand(cmd)
    if (!isCreatingMainWindow()) {
      setCreatingMainWindow(true)
      void windowFile.read().then((saved) => {
        if (!win) createWindow(saved)
        else setCreatingMainWindow(false)
      })
    }
  }
}

// Самопроверка без Playwright (у автоматизации свой отпечаток, и Google показывает капчу):
// открыть адрес, подождать и сохранить снимок окна. Включается только переменными окружения.
function runSelfTest(): void {
  const url = process.env.MASAKI_SELFTEST_URL ?? ''
  const shot = process.env.MASAKI_SELFTEST_SHOT ?? path.join(app.getPath('temp'), 'masaki-selftest.png')
  const wait = Number(process.env.MASAKI_SELFTEST_WAIT ?? 8000)
  win?.webContents.once('did-finish-load', () => {
    setTimeout(() => send({ type: 'open-url', url }), 1500)
    // Необязательное действие до снимка (например, нажать кнопку на странице) — MASAKI_SELFTEST_PRE.
    const pre = process.env.MASAKI_SELFTEST_PRE
    if (pre) {
      setTimeout(async () => {
        const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview' && !c.isDestroyed())
        if (guest) console.log('SELFTEST-PRE', JSON.stringify(await guest.executeJavaScript(pre, true).catch((err) => String(err))))
      }, 1500 + wait * 0.6)
    }
    setTimeout(async () => {
      const img = await win?.capturePage()
      if (img) fs.writeFileSync(shot, img.toPNG())
      // Необязательная проверка: выполнить выражение во вкладке и вывести результат.
      const code = process.env.MASAKI_SELFTEST_EVAL
      const guest = webContents.getAllWebContents().find((c) => c.getType() === 'webview' && !c.isDestroyed())
      if (code && guest) console.log('SELFTEST', JSON.stringify(await guest.executeJavaScript(code).catch((err) => String(err))))
      app.quit()
    }, 1500 + wait)
  })
}

// ---------- Окна страницы: alert / confirm / prompt ----------
// Вместо системного окна Windows — окно Masaki поверх вкладки. Как и настоящие, они останавливают страницу:
// guest.ts спрашивает синхронно (sendSync), и поток страницы ждёт, пока здесь не поставят returnValue.
type JsAnswer = { ok: boolean; value?: string }
const jsDialogs = new Map<string, { wcId: number; owner: WebContents; reply: (a: JsAnswer) => void }>()
/** Вкладки, которым запретили окна («больше не показывать»), — до следующего перехода, как в Chrome. */
const mutedDialogs = new Set<number>()

/**
 * Интерфейс перезагрузился или его процесс упал: он забыл про ждущие вопросы, и повторных ответов на них
 * не придёт. Снимаем вопросы только этого host UI-окна, не затрагивая независимые PWA-окна.
 */
function dropUiPending(ownerWc?: WebContents, isMain = false): void {
  for (const d of [...jsDialogs.values()]) {
    if (!ownerWc || d.owner === ownerWc) d.reply({ ok: false })
  }
  for (const [id, p] of [...pendingPermissions]) {
    if (!ownerWc || p.owner === ownerWc) {
      pendingPermissions.delete(id)
      p.done(false, false)
    }
  }
  if (!ownerWc || isMain || ownerWc === mainUiWc || ownerWc === liveWinWc()) {
    for (const [id, resolve] of [...installPrompts]) {
      installPrompts.delete(id)
      resolve(false)
    }
    clearSavedTabSnapshots()
  }
  // Внешние протоколы, экран, устройства и HTTP-вход: отказ для этого окна.
  dropExternalPending(ownerWc)
  dropDevicePending(ownerWc)
}

/**
 * Сайт просит подтверждение перед уходом (beforeunload: Google Docs, редакторы, банки). Без обработчика
 * 'will-prevent-unload' любая навигация во вкладке отменялась молча — «обновить» и «назад» ничего не
 * делали, и сайт выглядел намертво зависшим. Событие живёт только до конца обработчика (preventDefault
 * «после ответа» интерфейса ничего не делает, а цель страничной навигации в этот момент неизвестна),
 * поэтому спрашиваем синхронным окном — как сам Chrome. В скрытых тестах отвечаем «покинуть».
 */
function watchUnload(contents: WebContents): void {
  contents.on('will-prevent-unload', (e) => {
    const owner = BrowserWindow.fromWebContents(contents.hostWebContents ?? contents)
    if (!owner || owner.isDestroyed() || testHeadless) return e.preventDefault()
    // Синхронное окно останавливает весь главный процесс — его обязаны видеть: если окно скрыто в трее,
    // сначала поднимаем его (showFromTray / show), иначе OS-диалог на скрытом окне намертво повесит Masaki.
    if (!owner.isVisible()) {
      if (owner === win && isInTray()) showFromTray()
      else owner.show()
    }
    if (owner.isMinimized()) owner.restore()
    owner.focus()
    const choice = dialog.showMessageBoxSync(owner, {
      type: 'warning',
      buttons: ['Остаться', 'Покинуть'],
      defaultId: 0,
      cancelId: 0,
      message: 'Покинуть страницу?',
      detail: `${originLabel(originOf(contents.getURL()))} просит подтвердить уход: возможно, введённые данные не сохранятся.`
    })
    if (choice === 1) e.preventDefault()
  })
}

function askJsDialog(e: Electron.IpcMainEvent, d: unknown): void {
  const wc = e.sender
  const owner = wc.hostWebContents
  const x = d as { type?: unknown; message?: unknown; value?: unknown } | null
  const type = x?.type === 'confirm' || x?.type === 'prompt' ? x.type : x?.type === 'alert' ? 'alert' : null
  // Не наша вкладка или нечего показать — пусть страница получит обычное системное окно.
  if (!type || !owner || !trustedUi(owner) || wc.getType() !== 'webview' || e.senderFrame !== wc.mainFrame) {
    e.returnValue = null
    return
  }
  const ownerWin = BrowserWindow.fromWebContents(owner)
  // Окно в трее или скрыто (вне headless-тестов) — мгновенно отменяем, чтобы синхронный sendSync не вешал гостя.
  if (isInTray() || !ownerWin || ownerWin.isDestroyed() || (!testHeadless && !ownerWin.isVisible())) {
    e.returnValue = { ok: false }
    return
  }
  if (mutedDialogs.has(wc.id)) {
    e.returnValue = { ok: type === 'alert' }
    return
  }
  const id = randomUUID()
  let done = false
  const cancel = (): void => reply({ ok: false })
  const away = (ev: { isMainFrame: boolean; isSameDocument: boolean }): void => {
    if (ev.isMainFrame && !ev.isSameDocument) cancel()
  }
  const reply = (a: JsAnswer): void => {
    if (done) return
    done = true
    jsDialogs.delete(id)
    e.returnValue = a
    if (!owner.isDestroyed()) owner.send('js-dialog-close', id)
    if (!wc.isDestroyed()) {
      wc.off('destroyed', cancel)
      wc.off('render-process-gone', cancel)
      wc.off('did-start-navigation', away)
    }
  }
  jsDialogs.set(id, { wcId: wc.id, owner, reply })
  wc.once('destroyed', cancel)
  wc.once('render-process-gone', cancel)
  // Ушли со страницы кнопкой «назад» или адресом — вопрос больше не к кому задавать.
  wc.on('did-start-navigation', away)
  owner.send('js-dialog', {
    id,
    wcId: wc.id,
    type,
    message: String(x?.message ?? '').slice(0, 10_000),
    value: type === 'prompt' ? String(x?.value ?? '').slice(0, 10_000) : undefined,
    origin: originLabel(originOf(wc.getURL()))
  })
}

/** Запросить подтверждение регистрации web+-обработчика протокола через плашку разрешений. */
function confirmProtocolHandler(wc: WebContents, origin: string, scheme: string, _template: string): Promise<boolean> {
  const owner = wc.hostWebContents
  if (!owner || !trustedUi(owner) || owner.isDestroyed() || isInTray()) return Promise.resolve(false)
  return new Promise<boolean>((resolve) => {
    const id = 'ph-' + randomUUID()
    let settled = false
    const onNav = (_e: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame && !isInPlace) drop()
    }
    const cleanup = (): void => {
      if (!wc.isDestroyed()) {
        wc.removeListener('destroyed', drop)
        wc.removeListener('render-process-gone', drop)
        wc.removeListener('did-start-navigation', onNav)
      }
    }
    const done = (allow: boolean): void => {
      if (settled) return
      settled = true
      pendingPermissions.delete(id)
      cleanup()
      resolve(allow)
    }
    const drop = (): void => {
      if (!pendingPermissions.has(id)) return
      done(false)
      if (!owner.isDestroyed()) owner.send('permission-dismiss', id)
    }
    pendingPermissions.set(id, { owner, done: (allow) => done(allow), cleanup })
    wc.once('destroyed', drop)
    wc.on('render-process-gone', drop)
    wc.on('did-start-navigation', onNav)
    owner.send('permission', {
      id,
      wcId: wc.id,
      origin: originLabel(origin),
      kind: 'other',
      text: `хочет открывать ссылки «${scheme}:»`
    } satisfies PermissionPrompt)
  })
}

// ---------- AI Mode с картинкой ----------
// Адресом картинку в AI Mode не передать. Путь как у «Найти через Google Lens» в Chrome: картинка уходит
// POST'ом в Lens прямо во вкладке (её куки, её прокси), Google отвечает переходом на результаты Lens
// (`/search?vsrid=…&udm=26`), а у них есть вкладка AI Mode — тот же адрес с `udm=50` и вопросом в `q`.
// Этот переход перехватываем и сразу открываем AI Mode. Капчу Google, если будет, проходят во вкладке.
const LENS_UPLOAD = 'https://lens.google.com/v3/upload'
/** Вкладки, ждущие ответа Lens, — с вопросом для AI Mode. */
const lensAsks = new Map<number, { query: string; until: number }>()

function aiModeFromLens(url: string, query: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || !isGoogleHost(u.hostname) || u.pathname !== '/search' || !u.searchParams.get('vsrid')) return null
    u.searchParams.set('udm', '50')
    u.searchParams.set('q', query)
    if (!u.searchParams.has('aep')) u.searchParams.set('aep', '1')
    return u.toString()
  } catch {
    return null
  }
}

/** multipart/form-data с одним полем encoded_image, как у формы Lens. Большие снимки — не больше 1600 px. */
function lensBody(image: string): { body: Buffer; boundary: string } | null {
  const m = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/.exec(image)
  if (!m) return null
  let type = m[1]
  let bytes: Buffer = Buffer.from(m[2], 'base64')
  if (!bytes.length || bytes.length > 25 * 1024 * 1024) return null
  const img = nativeImage.createFromBuffer(bytes)
  if (!img.isEmpty()) {
    const { width, height } = img.getSize()
    const scale = 1600 / Math.max(width, height)
    if (scale < 1) {
      bytes = img.resize({ width: Math.round(width * scale), height: Math.round(height * scale), quality: 'best' }).toJPEG(90)
      type = 'image/jpeg'
    }
  }
  const boundary = '----MasakiLens' + randomUUID().replace(/-/g, '')
  const ext = type.split('/')[1].replace('jpeg', 'jpg')
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="encoded_image"; filename="image.${ext}"\r\nContent-Type: ${type}\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`)
  ])
  return { body, boundary }
}

/** Отправить картинку в Lens во вкладке; ответ Lens вкладка сама переведёт в AI Mode. */
function askLens(contents: WebContents, query: string, image: string): boolean {
  const form = lensBody(image)
  if (!form) return false
  lensAsks.set(contents.id, { query, until: Date.now() + 60_000 })
  const url = `${LENS_UPLOAD}?hl=${encodeURIComponent(app.getLocale() || 'ru')}&re=df&st=${Date.now()}&ep=gisbubb`
  // Обещание отклонится, когда переход на результаты заменим AI Mode, — это не ошибка.
  void contents
    .loadURL(url, { postData: [{ type: 'rawData', bytes: form.body }], extraHeaders: `Content-Type: multipart/form-data; boundary=${form.boundary}` })
    .catch(() => undefined)
  return true
}

app.on('web-contents-created', (_e, contents) => {
  // Всплывающее окно сайта (вход через Google, оплата) живёт в сессии вкладок, но это не webview.
  // А если ссылку с target="_blank" / window.open открывает страница расширения (например, попап),
  // открываем её вкладкой Masaki и закрываем лишнее окно, если оно не попап авторизации.
  const wcId = contents.id
  if (contents.getType() === 'window' && contents.session === session.fromPartition(activePartition())) {
    watchExternalProtocols(contents)
    watchUnload(contents)
    contents.on('did-navigate', () => lastCertErrors.delete(wcId))
    contents.once('destroyed', () => lastCertErrors.delete(wcId))
    contents.setWindowOpenHandler(({ url, disposition, features }) => {
      if (requestExternal(contents, url)) return { action: 'deny' }
      const openerUrl = contents.getURL()
      if (openerUrl.startsWith('chrome-extension://') && !features && disposition !== 'new-window') {
        send({ type: 'open-url', url })
        const owner = BrowserWindow.fromWebContents(contents)
        if (owner && owner !== win && !owner.isDestroyed() && owner.getParentWindow() === win) {
          setTimeout(() => !owner.isDestroyed() && owner.close(), 50)
        }
        return { action: 'deny' }
      }
      return { action: 'allow' }
    })
  }
  if (contents.getType() !== 'webview') return
  noteTabCreation(contents)
  notePendingOpen(contents)
  watchExternalProtocols(contents)
  watchUnload(contents)
  attachShortcuts(contents, true)
  watchDndContents(contents)
  watchWebview(contents)
  extensions.trackTab(contents)
  // Ответ Lens на картинку для AI Mode: результаты Lens сразу заменяем на AI Mode с вопросом.
  const toAiMode = (e: Electron.Event, url: string): void => {
    const ask = lensAsks.get(contents.id)
    if (!ask) return
    if (Date.now() > ask.until) return void lensAsks.delete(contents.id)
    const ai = aiModeFromLens(url, ask.query)
    if (!ai) return
    e.preventDefault()
    lensAsks.delete(contents.id)
    void contents.loadURL(ai).catch(() => undefined)
  }
  contents.on('will-redirect', toAiMode)
  contents.on('will-navigate', toAiMode)
  contents.on('did-navigate', () => {
    lastCertErrors.delete(wcId)
    mutedDialogs.delete(wcId)
    clearTabMedia(wcId)
    videoHints.delete(wcId)
  })
  contents.once('destroyed', () => {
    lastCertErrors.delete(wcId)
    lensAsks.delete(wcId)
    mutedDialogs.delete(wcId)
    clearTabMedia(wcId)
    videoHints.delete(wcId)
  })
  // Настоящий звук вкладки (как значок динамика в Chrome): немые авто-видео (Яндекс Диск и др.) сюда не попадают.
  contents.on('audio-state-changed', (ev) => {
    send({ type: 'tab-audio', wcId: contents.id, audible: ev.audible })
  })
  if (testAudioMuted) {
    // В автотестах Chromium запущен с --mute-audio и audio-state-changed молчит: проверяем не-muted медиа вручную.
    contents.on('media-started-playing', () => {
      void contents
        .executeJavaScript(
          `[...document.querySelectorAll('audio, video')].some((m) => !m.paused && !m.muted && m.volume > 0)`
        )
        .then((hasSound) => {
          if (hasSound && !contents.isDestroyed()) send({ type: 'tab-audio', wcId: contents.id, audible: true })
        })
        .catch(() => undefined)
    })
    contents.on('media-paused', () => {
      send({ type: 'tab-audio', wcId: contents.id, audible: false })
    })
  }
  // Ctrl+колесо над страницей: Electron масштаб сам не меняет, а только сообщает направление.
  // Применяет интерфейс (как Ctrl+=, с запоминанием в tab.zoom) в той вкладке, над которой крутили.
  contents.on('zoom-changed', (_ev, dir) => send({ type: 'zoom', delta: dir === 'in' ? 1 : -1, wcId: contents.id }))
  contents.on('context-menu', (_ev, p) => sendPageMenu(contents, p))
  contents.setWindowOpenHandler(({ url, disposition, features, referrer, postBody }) => {
    if (requestExternal(contents, url)) return { action: 'deny' }
    // Настоящие всплывающие окна (вход через Google, оплата) остаются окнами,
    // чтобы у них работал window.opener. Всё остальное открывается вкладкой.
    if (disposition === 'new-window' && features) {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: { width: 520, height: 700, show: !testHeadless, autoHideMenuBar: true, backgroundColor: '#ffffff' }
      }
    }
    const isAppChild = [...appWindows].some((w) => w.webContents === contents.hostWebContents)
    if (postBody && /^https?:/i.test(url)) {
      const openUrl = OPEN_MARKER + queuePendingOpen(url, referrer, postBody)
      if (isAppChild) openBrowserTab(openUrl, { eager: true })
      else send({ type: 'open-url', url: openUrl, background: disposition === 'background-tab', eager: true })
      return { action: 'deny' }
    }
    const ref = effectiveReferrer(url, referrer)
    if (isAppChild) openBrowserTab(url, { referrer: ref })
    else send({ type: 'open-url', url, background: disposition === 'background-tab', referrer: ref })
    return { action: 'deny' }
  })
})

// ---------- Настройки ----------

/** Новые настройки из интерфейса или с Диска (fromSync — тогда интерфейсу нужно о них узнать). */
/** Mac: «светофоры» живут в шапке боковой панели; свёрнута панель — их нет, кнопки окна в капсуле. */
function macTrafficLights(): void {
  if (process.platform === 'darwin') win?.setWindowButtonVisibility(!settings.sidebarCollapsed)
}

function applySettings(s: Settings, fromSync = false): void {
  const adblockWas = settings.addons.adblock.enabled
  settings = mergeSettings(s)
  macTrafficLights()
  if (settings.addons.adblock.enabled !== adblockWas) void applyAdblock(settings.addons.adblock.enabled)
  setDiscordEnabled(settings.addons.discord.enabled)
  setDownloadConfig(settings.downloadDir, settings.downloadAskPath)
  syncTrayEnabled(settings.trayEnabled)
  nativeTheme.themeSource = settings.scheme
  if (!profiles.isIncognito()) settingsFile.write(settings)
  if (fromSync) liveWinWc()?.send('settings-changed', settings)
}

function pruneHistoryRemoved(): void {
  if (historyRemoved.length > HISTORY_REMOVED_LIMIT) {
    historyRemoved = historyRemoved.slice(-HISTORY_REMOVED_LIMIT)
  }
}

function startSync(): Promise<void> {
  return sync.initSync({
    settings: () => settings,
    applySettings: (s) => applySettings(s, true),
    history: () => history,
    historyRemoved: () => historyRemoved,
    applyHistoryRemoved: (keys) => {
      historyRemoved = keys.slice(-HISTORY_REMOVED_LIMIT)
      if (!profiles.isIncognito()) historyRemovedFile.write(historyRemoved, 0)
    },
    applyHistory: (h) => {
      history = h
      if (!profiles.isIncognito()) historyFile.write(history, 500)
      liveWinWc()?.send('history-changed', history)
    },
    tabs: () => lastTabs,
    openUrl: (url) => send({ type: 'open-url', url }),
    closeTabs: (prefix) => send({ type: 'close-tabs', prefix }),
    showSettings: () => {
      if (!win) return
      if (win.isMinimized()) win.restore()
      win.focus()
      send({ type: 'settings' })
    },
    hasCustomWallpaper: () => {
      try {
        return fs.readdirSync(app.getPath('userData')).some((f) => f.startsWith('custom-wallpaper.'))
      } catch {
        return false
      }
    },
    state: (st) => liveWinWc()?.send('sync-state', st),
    historyLimit: HISTORY_LIMIT,
    passwordsExport: () => [...passwords.syncExport(), ...passkeys.syncExport(), ...autofill.syncExport()],
    passwordsApply: (items) => {
      passwords.syncApply(items.filter((i) => !passkeys.isPlainPasskey(i) && !autofill.isPlainAddress(i) && !autofill.isPlainCard(i)) as passwords.PlainLogin[])
      passkeys.syncApply(items.filter(passkeys.isPlainPasskey))
      autofill.syncApply(items.filter((i) => autofill.isPlainAddress(i) || autofill.isPlainCard(i)))
    }
  })
}

// ---------- Пароли и проверка отправителя UI IPC ----------

const isTrustedUiEvent = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
  trustedUi(e.sender) && e.senderFrame === e.sender.mainFrame

const isMainUiEvent = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
  !!win && !win.isDestroyed() && e.sender === win.webContents && e.senderFrame === e.sender.mainFrame

function handleUi<T>(
  channel: string,
  fallback: T | (() => T),
  handler: (e: Electron.IpcMainInvokeEvent, ...args: any[]) => T | Promise<T>,
  mainOnly = false
): void {
  ipcMain.handle(channel, (e, ...args) => {
    if (!(mainOnly ? isMainUiEvent(e) : isTrustedUiEvent(e))) {
      return typeof fallback === 'function' ? (fallback as () => T)() : fallback
    }
    return handler(e, ...args)
  })
}

function onUi(
  channel: string,
  handler: (e: Electron.IpcMainEvent, ...args: any[]) => void,
  mainOnly = false
): void {
  ipcMain.on(channel, (e, ...args) => {
    if (!(mainOnly ? isMainUiEvent(e) : isTrustedUiEvent(e))) return
    handler(e, ...args)
  })
}

/** Сообщения от скрипта страниц принимаем только из вкладок; сайт — по самому фрейму, а не со слов страницы.
 *  Фрейм подойдёт любой: у формы в iframe свой origin, и пароли/ключи сайта берутся по нему. */
function fromTab(e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): string | undefined {
  if (e.sender.getType() !== 'webview' || !e.senderFrame) return undefined
  return e.senderFrame.origin
}

function registerPasswordIpc(): void {
  ipcMain.handle('pw:logins', (e) => {
    const origin = fromTab(e)
    // Не подставляем сохранённые пароли на хостах с обойдённой ошибкой SSL (защита от MITM).
    if (!origin || isCertBypassedOrigin(origin)) return []
    return passwords.matchesFor(origin)
  })
  ipcMain.on('pw:submit', (e, d: { username: string; password: string }) => {
    const origin = fromTab(e)
    // Инкогнито не предлагает сохранить пароль: его папка исчезнет вместе с окном.
    if (profiles.isIncognito()) return
    if (origin && !isCertBypassedOrigin(origin) && d && typeof d.password === 'string') {
      passwords.onSubmit(e.sender, origin, { username: String(d.username ?? ''), password: d.password })
    }
  })
  ipcMain.on('pw:username', (e, username: string) => {
    if (profiles.isIncognito()) return
    const origin = fromTab(e)
    if (origin && !isCertBypassedOrigin(origin) && typeof username === 'string') passwords.onUsernameStep(e.sender, origin, username)
  })

  handleUi('passwords:list', [], () => passwords.list())
  handleUi('passwords:reveal', null, (_e, id: string) => passwords.reveal(String(id)))
  handleUi('passwords:copy', false, (_e, id: string) => passwords.copy(String(id)))
  handleUi('passwords:save', { ok: false, error: 'Нет доступа' }, (_e, p: { id?: string; url: string; username: string; password?: string; note?: string }) =>
    passwords.save({ id: p?.id, url: String(p?.url ?? ''), username: String(p?.username ?? ''), password: p?.password, note: p?.note })
  )
  handleUi('passwords:remove', undefined, (_e, id: string) => passwords.remove(String(id)))
  handleUi('passwords:import-file', null, async () => {
    if (!win) return null
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Файл экспорта паролей (CSV из Google Password Manager, Chrome, Firefox, Bitwarden)',
      properties: ['openFile'],
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (canceled || !filePaths[0]) return null
    return passwords.importCsv(filePaths[0], true)
  }, true)
  handleUi('passwords:import-downloaded', { added: 0, updated: 0, skipped: 0, error: 'Нет доступа' }, (_e, id: string) => passwords.importDownloaded(String(id)))
  onUi('passwords:dismiss-csv', (_e, id: string) => passwords.dismissCsv(String(id)))
  onUi('passwords:answer', (_e, id: string, action: 'save' | 'never' | 'dismiss') => {
    if (action === 'save' || action === 'never' || action === 'dismiss') passwords.answer(String(id), action)
  })
  onUi('passwords:fill', (e, wcId: number, id: string, token: unknown) => {
    const wc = webContents.fromId(Number(wcId))
    const frame = wc && formTarget(wc, token)
    if (wc && frame && wc.hostWebContents === e.sender && !isCertBypassedOrigin(frame.origin)) passwords.fill(wc, String(id), frame)
  })
  handleUi('passwords:never', [], () => passwords.neverList())
  onUi('passwords:forget-never', (_e, origin: string) => passwords.forgetNever(String(origin)))
  handleUi('passwords:generate', '', (_e, len: unknown) => passwords.generate(typeof len === 'number' ? len : 16))
  handleUi('passwords:audit', { weak: [], reused: [], old: [] }, () => passwords.audit())
  handleUi('passwords:export', { ok: false, error: 'Нет доступа' }, async () => {
    if (!win) return { ok: false, error: 'Нет окна Masaki.' }
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      title: 'Экспорт паролей — в файле они открытым текстом, храните осторожно',
      defaultPath: path.join(app.getPath('downloads'), 'Masaki-пароли.csv'),
      filters: [{ name: 'CSV', extensions: ['csv'] }]
    })
    if (canceled || !filePath) return { ok: true }
    return passwords.exportTo(filePath)
  }, true)

  // Ключи доступа: запросы WebAuthn из вкладок (сайт — по фрейму) и ответы пользователя из интерфейса.
  for (const op of ['create', 'get', 'abort', 'signal'] as const) {
    ipcMain.handle('pk:' + op, (e, json: string) => {
      const origin = fromTab(e)
      if (profiles.isIncognito()) {
        if (op === 'signal') {
          try {
            const parsed = JSON.parse(String(json)) as { kind?: unknown }
            if (parsed?.kind === 'capabilities') return JSON.stringify({ ok: true, available: false })
          } catch {
            // игнорируем некорректный payload
          }
          return JSON.stringify({ ok: true })
        }
        if (op === 'create') {
          return JSON.stringify({ ok: false, name: 'NotAllowedError', message: 'В окне инкогнито Masaki не создаёт ключи доступа — откройте сайт в обычном окне.' })
        }
      }
      if (origin && isCertBypassedOrigin(origin) && (op === 'create' || op === 'get')) {
        return JSON.stringify({ ok: false, name: 'SecurityError', message: 'Ключи доступа отключены для сайтов с недоверенным сертификатом.' })
      }
      return passkeys.request(e.sender, origin, op, String(json), e.senderFrame ?? undefined)
    })
  }
  ipcMain.handle('pk:conditional', (e) => {
    const origin = fromTab(e)
    if (!origin || isCertBypassedOrigin(origin)) return []
    return passkeys.conditionalItems(e.sender, e.senderFrame ?? undefined)
  })
  handleUi('passkeys:list', [], () => passkeys.list())
  // Окна ключей, которые уже ждут ответа: интерфейс перечитывает их при загрузке (иначе после его
  // перезапуска окно терялось, а сайт ждал до таймаута).
  handleUi('passkeys:prompts', [], (e) => passkeys.prompts().filter((p) => webContents.fromId(p.wcId)?.hostWebContents === e.sender))
  handleUi('passkeys:remove', undefined, (_e, id: string) => passkeys.remove(String(id)))
  onUi('passkeys:answer', (_e, id: string, action: 'ok' | 'cancel' | 'other', account?: string, pin?: string) => {
    if (['ok', 'cancel', 'other'].includes(action))
      passkeys.answer(String(id), action, account === undefined ? undefined : String(account), pin === undefined ? undefined : String(pin))
  })
  // PIN сейфа ключей: задаётся и снимается из менеджера паролей, живёт только в профиле.
  handleUi('passkeys:pin-state', false, () => passkeys.pinSet())
  handleUi('passkeys:set-pin', { ok: false }, (_e, pin: unknown, currentPin: unknown) =>
    (passkeys.setPin as (p: string | null, c?: string) => { ok: boolean; error?: string } | Promise<{ ok: boolean; error?: string }>)(
      typeof pin === 'string' && pin ? String(pin) : null,
      typeof currentPin === 'string' ? currentPin : undefined
    )
  )
  onUi('passkeys:use', (e, wcId: number, id: string) => {
    const wc = webContents.fromId(Number(wcId))
    if (wc && wc.hostWebContents === e.sender && wc.getType() === 'webview' && !isCertBypassedOrigin(wc.getURL())) {
      passkeys.useConditional(wc, String(id))
    }
  })

  // Адреса и карты: список у поля страницы, заполнение формы, хранение (номер карты — safeStorage).
  // Список у поля формы (фрейм — любой, origin его же). Полный номер карты уходит только при заполнении.
  ipcMain.handle('af:list', (e, kind: unknown) => {
    const origin = fromTab(e)
    if (!origin || isCertBypassedOrigin(origin) || (kind !== 'address' && kind !== 'card')) return []
    return kind === 'address'
      ? autofill.listAddresses().map((a) => ({ id: a.id, username: a.summary || a.name || 'Адрес', host: 'Адрес', kind: 'address' as const }))
      : autofill.listCards().map((c) => ({
          id: c.id,
          username: `•••• ${c.last4}${c.expMonth ? ` · ${String(c.expMonth).padStart(2, '0')}/${String(c.expYear).slice(-2)}` : ''}`,
          host: c.nick || c.holder || 'Карта',
          kind: 'card' as const
        }))
  })
  handleUi('af:addresses', [], () => autofill.listAddresses())
  handleUi('af:cards', [], () => autofill.listCards())
  handleUi('af:save-address', { ok: false }, (_e, p: Record<string, string>) => autofill.saveAddress(p ?? {}))
  handleUi('af:save-card', { ok: false }, (_e, p: { holder?: string; number?: string; exp?: string; nick?: string; id?: string }) =>
    autofill.saveCard(p ?? {})
  )
  onUi('af:remove', (_e, kind: unknown, id: unknown) => {
    if ((kind === 'address' || kind === 'card') && typeof id === 'string') autofill.remove(kind, id)
  })
  onUi('af:fill', (e, wcId: unknown, kind: unknown, id: unknown, token: unknown) => {
    if (typeof wcId !== 'number' || (kind !== 'address' && kind !== 'card') || typeof id !== 'string') return
    const wc = webContents.fromId(wcId)
    const frame = wc && formTarget(wc, token)
    if (wc && frame && wc.hostWebContents === e.sender && !isCertBypassedOrigin(frame.origin)) autofill.fill(wcId, kind, id, frame)
  })
}

// ---------- IPC ----------

function registerIpc(): void {
  const targetWin = (sender: WebContents): BrowserWindow | null => (trustedUi(sender) ? (BrowserWindow.fromWebContents(sender) ?? win) : null)
  onUi('win:minimize', (e) => targetWin(e.sender)?.minimize())
  onUi('win:toggle-max', (e) => {
    const w = targetWin(e.sender)
    if (!w) return
    if (w.isMaximized()) w.unmaximize()
    else w.maximize()
  })
  onUi('win:close', (e) => BrowserWindow.fromWebContents(e.sender)?.close())
  onUi('win:fullscreen', (e, on: boolean) => targetWin(e.sender)?.setFullScreen(!!on))
  // Боковая кнопка мыши: от страницы вкладки (назад/вперёд именно в ней — важно при двух вкладках рядом)
  // или от самого интерфейса (тогда в активной). Страница шлёт только из главного фрейма.
  ipcMain.on('nav:mouse', (e, dir: unknown) => {
    if (dir !== 'back' && dir !== 'forward') return
    if (e.sender.getType() === 'webview') {
      if (e.senderFrame && !e.senderFrame.parent) navigateHistory('mouse', dir, e.sender.id)
    } else if (isMainUiEvent(e)) navigateHistory('mouse', dir)
  })
  // Свои раскладки окна: Windows показывает Snap Layouts только у системных кнопок.
  onUi('win:snap', (_e, r: { x: number; y: number; w: number; h: number }) => {
    if (!win || win.isFullScreen() || !r || typeof r !== 'object') return
    const clamp = (v: unknown): number => Math.min(1, Math.max(0, Number(v) || 0))
    const a = screen.getDisplayMatching(win.getBounds()).workArea
    if (win.isMaximized()) win.unmaximize()
    win.setBounds({
      x: Math.round(a.x + clamp(r.x) * a.width),
      y: Math.round(a.y + clamp(r.y) * a.height),
      width: Math.max(560, Math.round(clamp(r.w) * a.width)),
      height: Math.max(420, Math.round(clamp(r.h) * a.height))
    })
  }, true)
  handleUi('win:state', () => ({ maximized: false, fullscreen: false }), (e) => {
    const w = targetWin(e.sender)
    return w ? { maximized: w.isMaximized(), fullscreen: w.isFullScreen() } : windowState()
  })

  handleUi('system:launch-url', null, () => {
    const url = launchUrl
    launchUrl = null
    return url
  }, true)
  onUi('system:relaunch', () => {
    markQuitting()
    // Без ссылки, с которой Masaki когда-то запустили: иначе после перезапуска она открылась бы снова.
    app.relaunch({ args: process.argv.slice(1).filter((a) => urlFromArgv(['', a]) === null) })
    app.quit()
  }, true)
  handleUi('update:state', () => updater.updateState(), () => updater.updateState())
  onUi('update:check', () => void updater.check(), true)
  onUi('update:install', () => {
    // Выставляем quitting ТОЛЬКО если автоустановка реально запускается (mode === 'auto' && status === 'ready').
    if (updater.install(markQuitting)) return
    // Сам поставить не может (сборка без установщика, Mac): страница выпуска — там установщик и что нового.
    const u = updater.updateState()
    send({ type: 'open-url', url: u.version ? `${updater.RELEASES}/tag/v${u.version}` : updater.RELEASES })
  }, true)
  handleUi('memory:stats', null, () => getMemorySummary())
  handleUi('memory:purge', { beforeMb: 0, afterMb: 0, unloaded: 0, liveAfter: 0 }, () => purgeMemoryNow(false), true)
  onUi('memory:sleep-tabs-ack', (_e, reqId: unknown, count: unknown) => {
    if (typeof reqId === 'string') ackSleepTabs(reqId, typeof count === 'number' ? count : 0)
  }, true)
  onUi('tray:hide', () => {
    if (!profiles.isIncognito()) hideToTray()
  }, true)
  onUi('tray:show', () => showFromTray(), true)
  onUi('ui:ready', () => markUiReady(), true)
  handleUi('system:ai-control', { port: 0, listening: false }, () => aiControlState())
  handleUi('system:default-browser', { supported: false, registered: false, isDefault: false }, () => defaultBrowserState())
  handleUi('system:make-default', { ok: false, error: 'Нет доступа' }, () => makeDefault(), true)

  handleUi('settings:get', () => defaultSettings, () => settings)
  ipcMain.on('yc:appearance', (event, host: unknown) => {
    event.returnValue = typeof host === 'string' && !settings.addons.glass.exclude.includes(host)
  })
  initTabMemory(() => win)
  onUi('settings:set', (_e, s: Settings) => {
    if (!s || typeof s !== 'object') return
    applySettings(s)
    if (!profiles.isIncognito()) sync.onSettingsChanged()
  }, true)

  handleUi('session:load', null, () => (profiles.isIncognito() ? null : sessionFile.read()), true)
  onUi('session:save', (_e, s: SavedSession) => {
    // Вкладки инкогнито не восстанавливаются и на диск не пишутся.
    if (profiles.isIncognito() || !s || typeof s !== 'object') return
    sessionFile.write(s, 800)
    lastTabs = s.tabs
    sync.onTabsChanged()
  }, true)

  handleUi('history:list', [], () => (profiles.isIncognito() ? [] : history))
  onUi('history:add', (_e, entry: HistoryEntry) => {
    if (!entry || typeof entry.url !== 'string' || !/^https?:/i.test(entry.url) || profiles.isIncognito()) return
    const last = history[history.length - 1]
    if (last && last.url === entry.url) {
      // Сохраняем last.time согласованно с renderer, чтобы history:remove всегда находил запись после смены заголовка.
      const nextTitle = entry.title || last.title
      if (nextTitle === last.title) return
      last.title = nextTitle
    } else {
      history.push(entry)
      if (history.length > HISTORY_LIMIT) history = history.slice(-HISTORY_LIMIT)
    }
    historyFile.write(history, 1500)
    sync.onHistoryChanged()
  }, true)
  onUi('history:clear', () => {
    if (profiles.isIncognito()) return
    history = []
    historyRemoved = []
    historyFile.write(history, 0)
    historyRemovedFile.write(historyRemoved, 0)
    sync.onHistoryCleared()
  }, true)
  onUi('history:remove', (_e, entry: HistoryEntry) => {
    if (profiles.isIncognito() || !entry || typeof entry.url !== 'string' || typeof entry.time !== 'number') return
    history = history.filter((h) => !(h.url === entry.url && h.time === entry.time))
    const key = entry.url + '|' + entry.time
    if (!historyRemoved.includes(key)) historyRemoved.push(key)
    pruneHistoryRemoved()
    historyRemovedFile.write(historyRemoved, 0)
    historyFile.write(history, 0)
    sync.onHistoryChanged()
  }, true)

  const downloadUi = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean => isTrustedUiEvent(e)
  const completedDownload = (e: Electron.IpcMainEvent, p: unknown): p is string =>
    downloadUi(e) && typeof p === 'string' && isDownloadedFile(p) && fs.existsSync(p)
  ipcMain.handle('dl:cancel', (e, id: unknown) => downloadUi(e) && typeof id === 'string' && cancelDownload(id))
  ipcMain.handle('dl:pause', (e, id: unknown) => downloadUi(e) && typeof id === 'string' && pauseDownload(id))
  ipcMain.handle('dl:resume', (e, id: unknown) => downloadUi(e) && typeof id === 'string' && resumeDownload(id))
  ipcMain.handle('dl:list', (e) => (downloadUi(e) ? listDownloads() : []))
  ipcMain.handle('dl:remove', (e, id: unknown) => downloadUi(e) && typeof id === 'string' && removeDownload(id))
  ipcMain.handle('dl:retry', (e, id: unknown) => downloadUi(e) && typeof id === 'string' && retryDownload(id, session.fromPartition(activePartition())))
  ipcMain.handle('dl:thumb', (e, id: unknown) => (downloadUi(e) && typeof id === 'string' ? downloadThumb(id) : null))
  ipcMain.on('dl:clear', (e) => {
    if (downloadUi(e)) clearDownloads()
  })
  ipcMain.on('dl:folder', (e) => {
    if (downloadUi(e)) void shell.openPath(getDownloadDir())
  })
  ipcMain.handle('dl:default-dir', (e) => (downloadUi(e) ? getSystemDownloadDir() : ''))
  ipcMain.handle('dl:pick-folder', async (e) => {
    if (!downloadUi(e)) return null
    const owner = targetWin(e.sender)
    if (!owner) return null
    const res = await dialog.showOpenDialog(owner, {
      title: 'Папка для загрузок',
      defaultPath: getDownloadDir(),
      properties: ['openDirectory', 'createDirectory']
    })
    return res.canceled || !res.filePaths[0] ? null : res.filePaths[0]
  })
  handleUi('site:cert-error', null, (e, wcId: unknown) => {
    if (typeof wcId !== 'number') return null
    const wc = webContents.fromId(wcId)
    if (wc && wc.hostWebContents && wc.hostWebContents !== e.sender) return null
    const err = lastCertErrors.get(wcId)
    if (!err) return null
    const { fingerprint: _, ...info } = err
    return info
  })
  handleUi('site:allow-cert', { ok: false }, (_e, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string') return { ok: false }
    const key = certHostKey(rawUrl)
    if (!key) return { ok: false }
    // Привязываем исключение к конкретному отпечатку последнего ошибочного сертификата этого хоста.
    let fp = lastCertErrorByHost.get(key)?.fingerprint
    if (!fp) {
      for (const err of lastCertErrors.values()) {
        if (err.host === key && err.fingerprint) {
          fp = err.fingerprint
          break
        }
      }
    }
    if (!fp) return { ok: false }
    let set = allowedCerts.get(key)
    if (!set) {
      set = new Set()
      allowedCerts.set(key, set)
    }
    set.add(fp)
    return { ok: true }
  })
  handleUi('site:revoke-cert', { ok: false }, async (_e, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string') return { ok: false }
    const key = certHostKey(rawUrl)
    if (!key) return { ok: false }
    allowedCerts.delete(key)
    // Закрываем открытые TLS-соединения, чтобы при обновлении Chromium заново проверил сертификат.
    await session.fromPartition(activePartition()).closeAllConnections().catch(() => undefined)
    for (const w of [win, ...appWindows]) {
      if (w && !w.isDestroyed()) w.webContents.send('cert:revoked', key)
    }
    return { ok: true }
  })
  handleUi('site:cert-allowed', false, (_e, rawUrl: unknown) => {
    if (typeof rawUrl !== 'string') return false
    return isCertBypassedOrigin(rawUrl)
  })
  registerPrintIpc({ isUi: trustedUi, parentWin: targetWin, getDownloadDir })
  ipcMain.on('dl:open', (e, p: unknown) => {
    if (completedDownload(e, p)) void shell.openPath(p)
  })
  ipcMain.on('dl:show', (e, p: unknown) => {
    if (completedDownload(e, p)) shell.showItemInFolder(p)
  })
  // Перетащить скачанный файл в проводник или на сайт — только файлы из своего списка загрузок.
  ipcMain.on('dl:drag', async (e, p: unknown) => {
    if (dlDragActive || !completedDownload(e, p)) return
    dlDragActive = true
    dlDragPath = path.resolve(p)
    dlDragEndedAt = 0
    try {
      let icon = await app.getFileIcon(p, { size: 'normal' }).catch(() => nativeImage.createEmpty())
      if (icon.isEmpty()) {
        icon = nativeImage.createFromBitmap(Buffer.from([0, 0, 0, 0]), { width: 1, height: 1 })
      }
      if (!e.sender.isDestroyed()) e.sender.startDrag({ file: p, icon })
    } catch {
      // отменённый или неудачный системный перенос не должен ломать интерфейс
    } finally {
      dlDragActive = false
      dlDragEndedAt = Date.now()
      if (!e.sender.isDestroyed()) {
        void e.sender.executeJavaScript("window.dispatchEvent(new CustomEvent('masaki:drag-end'))").catch(() => {})
      }
    }
  })
  ipcMain.handle('site:clear-cookies', async (e, wcId: unknown, expectedOrigin: unknown) => {
    if (!downloadUi(e) || typeof wcId !== 'number' || !Number.isSafeInteger(wcId)) {
      return { ok: false, error: 'Очистка доступна только из меню Masaki.' }
    }
    const contents = webContents.fromId(wcId)
    const tabSession = session.fromPartition(activePartition())
    if (!contents || contents.isDestroyed() || contents.getType() !== 'webview' ||
        contents.hostWebContents !== e.sender || contents.session !== tabSession) {
      return { ok: false, error: 'Вкладка уже закрыта или недоступна.' }
    }
    const address = contents.getURL()
    const site = siteCookieDomain(address)
    if (!site) return { ok: false, error: 'Откройте обычный сайт для очистки кук.' }
    const origin = new URL(address).origin
    if (expectedOrigin !== origin || contents.mainFrame.origin !== origin) {
      return { ok: false, error: 'Страница изменилась. Откройте меню заново и повторите.' }
    }
    let navigated = false
    const onNavigation = (_event: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
      if (isMainFrame && !isInPlace) navigated = true
    }
    contents.on('did-start-navigation', onNavigation)
    try {
      // Фильтр Chromium учитывает родительские домены, пути, HttpOnly и разделённые куки.
      // Только cookies: localStorage, IndexedDB, кэш и данные сторонних сайтов сохраняются.
      await tabSession.clearData({ dataTypes: ['cookies'], origins: [origin], originMatchingMode: 'origin-in-all-contexts' })
      await tabSession.cookies.flushStore()
      // За время очистки пользователь мог перейти на другой сайт: его перезагружать не нужно.
      const reloaded = !navigated && !contents.isDestroyed() && contents.mainFrame.origin === origin
      if (reloaded) contents.reload()
      return { ok: true, site, reloaded }
    } catch {
      return { ok: false, error: 'Не удалось очистить куки. Попробуйте ещё раз.' }
    } finally {
      if (!contents.isDestroyed()) contents.removeListener('did-start-navigation', onNavigation)
    }
  })
  ipcMain.on('js:dialog', askJsDialog)
  ipcMain.on('page:video-hint', (e, raw: unknown) => {
    if (e.sender.getType() !== 'webview') return
    const fallbackUrl = e.senderFrame?.url || e.sender.getURL()
    videoHints.set(e.sender.id, { hint: parseVideoHint(raw, fallbackUrl), at: Date.now() })
  })
  // Ответ на окно страницы — только из интерфейса Masaki, владеющего этим диалогом.
  ipcMain.on('js:answer', (e, id: unknown, ok: unknown, value: unknown, mute: unknown) => {
    if (!downloadUi(e) || typeof id !== 'string') return
    const d = jsDialogs.get(id)
    if (!d || d.owner !== e.sender) return
    if (mute === true) mutedDialogs.add(d.wcId)
    d.reply({ ok: ok === true, value: typeof value === 'string' ? value.slice(0, 10_000) : undefined })
  })
  // AI Mode с картинкой из палитры: только окно интерфейса, только вкладка этого окна.
  ipcMain.handle('ai:image', (e, wcId: unknown, query: unknown, image: unknown) => {
    if (!downloadUi(e) || typeof wcId !== 'number' || typeof query !== 'string' || typeof image !== 'string') return false
    const contents = webContents.fromId(wcId)
    if (!contents || contents.isDestroyed() || contents.getType() !== 'webview' || contents.hostWebContents !== e.sender) return false
    return askLens(contents, query.trim().slice(0, 2000), image)
  })
  ipcMain.handle('search:image', (e, source: unknown) => {
    if (!downloadUi(e) || typeof source !== 'string') return null
    return searchImage(session.fromPartition(activePartition()), source)
  })
  handleUi('site:clear-data', undefined, (_e, origin: unknown, opts?: { keepCookies?: boolean }) => {
    if (typeof origin !== 'string' || !/^https?:\/\/[^/]+$/.test(origin)) return
    const ses = session.fromPartition(activePartition())
    if (opts?.keepCookies) {
      return ses.clearStorageData({
        origin,
        storages: ['localstorage', 'indexdb', 'serviceworkers', 'cachestorage', 'filesystem']
      })
    }
    return ses.clearStorageData({ origin })
  })
  handleUi('site:clear-cache', undefined, () => session.fromPartition(activePartition()).clearCache())

  onUi('page:action', (e, wcId: unknown, a: PageAction) => {
    if (typeof wcId !== 'number' || !a || typeof a !== 'object') return
    const contents = webContents.fromId(wcId)
    if (!contents || contents.isDestroyed() || contents.getType() !== 'webview' || contents.hostWebContents !== e.sender) return
    runPageAction(contents, a)
  })
  onUi('ui:edit', (e, cmd: unknown) => {
    if (typeof cmd !== 'string' || !ALLOWED_EDIT_CMDS.has(cmd as 'cut')) return
    e.sender[cmd as 'cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo']()
  })
  onUi('clipboard:write', (e, text: unknown, title: unknown) => {
    if (typeof text !== 'string' || !text) return
    void clipboard.writeText(text).then(
      () => notifyCopied({ title: typeof title === 'string' && title ? title.slice(0, 80) : 'Скопировано', text: text.slice(0, 2000) }, e.sender),
      () => {}
    )
  })
  // Страница что-то скопировала (Ctrl+C, «Копировать» в меню, кнопка сайта): показать, что легло в буфер.
  // Только вкладки доверенных окон; частые сообщения склеиваем — сайт не завалит окно плашками.
  let pageCopySeq = 0
  const flat = (t: string): string => t.replace(/\s+/g, ' ').trim()
  ipcMain.on('clip:page', (e, kind: unknown, hint: unknown) => {
    const wc = e.sender
    const hostUi = wc.hostWebContents
    if (wc.getType() !== 'webview' || !hostUi || !trustedUi(hostUi)) return
    const seq = ++pageCopySeq
    const want = typeof hint === 'string' ? flat(hint) : ''
    const title = kind === 'cut' ? 'Вырезано' : 'Скопировано'
    void (async () => {
      const read = (): Promise<string> => clipboard.readText().catch(() => '')
      const first = await read()
      let text = first
      for (let i = 0; i < 10 && !(want && flat(text) === want); i++) {
        await new Promise((r) => setTimeout(r, 50))
        if (seq !== pageCopySeq) return
        text = await read()
        if (text !== first) break
      }
      if (seq !== pageCopySeq) return
      if (text) return notifyCopied({ title, text: text.slice(0, 2000) }, hostUi)
      const img = await clipboardImage()
      if (img && seq === pageCopySeq) notifyCopied({ title, image: thumbOf(img) }, hostUi)
    })()
  })

  handleUi('tab:capture', null, async (e, wcId: unknown) => {
    if (typeof wcId !== 'number') return null
    const wc = webContents.fromId(wcId)
    if (!wc || wc.isDestroyed() || wc.getType() !== 'webview' || wc.hostWebContents !== e.sender) return null
    try {
      // Скрытая/заторможенная вкладка иногда не рисует кадр: без лимита превью ждало бы вечно.
      const img = await Promise.race([wc.capturePage(), new Promise<null>((r) => setTimeout(() => r(null), 3000))])
      if (!img || img.isEmpty()) return null
      // 320px JPEG вместо 480px PNG: ~18 КБ против ~350 КБ в куче и VRAM.
      return 'data:image/jpeg;base64,' + img.resize({ width: 320, quality: 'good' }).toJPEG(72).toString('base64')
    } catch {
      return null
    }
  })
  const pendingFavicons = new Map<string, Promise<string | null>>()
  handleUi('favicon', null, (_e, url: unknown) => {
    if (typeof url !== 'string') return null
    const host = iconHost(url)
    if (!host) return null
    if (favicons[host]) {
      touchFavicon(host)
      return favicons[host]
    }
    // В инкогнито не отправляем посещаемые домены в Google S2 и не пишем favicons.json на диск.
    if (profiles.isIncognito()) return null
    let pending = pendingFavicons.get(host)
    if (!pending) {
      pending = fetchAsDataUrl(`https://www.google.com/s2/favicons?domain=${encodeURIComponent(host)}&sz=64`)
        .then((data) => {
          if (data) rememberFavicon(host, data)
          return data
        })
        .finally(() => {
          if (pendingFavicons.get(host) === pending) pendingFavicons.delete(host)
        })
      pendingFavicons.set(host, pending)
    }
    return pending
  })
  // Значок вкладки копией data: — интерфейсу нужно разобрать его пиксели (светлый глиф на белом кружке).
  // Только окну интерфейса и только http(s); ответы держим в памяти, адреса значков повторяются.
  const iconData = new Map<string, Promise<string | null>>()
  handleUi('favicon:data', null, (_e, iconUrl: unknown) => {
    if (typeof iconUrl !== 'string' || !/^https?:/i.test(iconUrl)) return null
    let data = iconData.get(iconUrl)
    if (!data) {
      if (iconData.size >= 300) iconData.clear()
      data = fetchAsDataUrl(iconUrl, 100_000)
      iconData.set(iconUrl, data)
      // Неудача (сеть, таймаут) не должна кэшироваться навсегда: значок обновится при следующем спросе.
      data.catch(() => {
        if (iconData.get(iconUrl) === data) iconData.delete(iconUrl)
      })
    }
    return data
  }, true)
  onUi('favicon:learn', async (_e, pageUrl: unknown, iconUrl: unknown) => {
    if (profiles.isIncognito() || typeof pageUrl !== 'string' || typeof iconUrl !== 'string') return
    const host = iconHost(pageUrl)
    if (!host || !/^(https?|data):/i.test(iconUrl)) return
    const data = iconUrl.startsWith('data:') ? iconUrl : await fetchAsDataUrl(iconUrl)
    if (data) rememberFavicon(host, data)
  }, true)

  handleUi('google:accounts', [], async () => {
    const list = await fetchGoogleAccounts()
    // Ответ Google (а не сбой сети) — аккаунт профиля для его аватара и имени в списке профилей.
    if (list) profiles.noteAccount(list[0])
    return list ?? []
  }, true)
  onUi('discord:track', (_e, t: unknown) => setDiscordTrack(parseTrack(t)), true)
  handleUi('profiles:list', [], () => profiles.listProfiles())
  onUi('profiles:open', (_e, id: unknown) => {
    if (typeof id !== 'string') return
    if (id === profiles.currentProfile()) win?.focus()
    else profiles.openProfile(id)
  }, true)
  handleUi('profiles:create', null, () => profiles.createProfile(), true)
  // Окно инкогнито (Ctrl+Shift+N, меню, «Открыть ссылку в окне инкогнито») — только из интерфейса Masaki.
  onUi('incognito:open', (_e, url: unknown) => {
    profiles.openIncognito(typeof url === 'string' ? url : undefined)
  }, true)
  onUi('profiles:rename', (_e, id: unknown, name: unknown) => {
    if (typeof id === 'string' && typeof name === 'string') profiles.renameProfile(id, name)
  }, true)
  handleUi('profiles:remove', { ok: false }, (_e, id: unknown) => (typeof id === 'string' ? profiles.removeProfile(id) : { ok: false }), true)
  // Обложка того, что играет: картинкой data:; цвета мини-плеера остаются из темы Masaki.
  handleUi('media:art', null, (_e, url: unknown) => (typeof url === 'string' && /^https?:\/\//i.test(url) ? fetchAsDataUrl(url, 1_500_000) : null))

  handleUi('sync:state', null, () => sync.getState())
  handleUi('sync:pick-client', null, async () => {
    if (!win) return null
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Ключ Google для синхронизации (JSON из Google Cloud)',
      properties: ['openFile'],
      filters: [{ name: 'Ключ OAuth', extensions: ['json'] }]
    })
    if (canceled || !filePaths[0]) return null
    return sync.setClientFromFile(filePaths[0])
  }, true)
  handleUi('sync:set-client', { ok: false, error: 'Нет доступа' }, (_e, id: string, secret: string) => sync.setClient(String(id), String(secret)), true)
  onUi('sync:remove-client', () => sync.removeClient(), true)
  handleUi('sync:sign-in', { ok: false, error: 'Нет доступа' }, (_e, external: boolean, hint: unknown) =>
    profiles.isIncognito()
      ? { ok: false, error: 'В окне инкогнито синхронизации нет — включите её в обычном окне Masaki.' }
      : sync.signIn(!!external, typeof hint === 'string' ? hint.slice(0, 320) : ''),
    true
  )
  onUi('sync:cancel', () => sync.cancelSignIn(), true)
  handleUi('sync:sign-out', undefined, () => sync.signOut(), true)
  handleUi('sync:now', undefined, () => sync.syncNow(), true)
  onUi('sync:options', (_e, o: Partial<SyncOptions>) => sync.setOptions(o), true)
  onUi('sync:device-name', (_e, name: string) => sync.setDeviceName(String(name)), true)
  handleUi('sync:forget-device', undefined, (_e, id: string) => sync.forgetDevice(String(id)), true)
  handleUi('sync:wipe', { ok: false, error: 'Нет доступа' }, () => sync.wipe(), true)
  handleUi('sync:vault-key', { ok: false, error: 'Нет доступа' }, (_e, passphrase: string) => sync.setVaultKey(String(passphrase)), true)
  handleUi('sync:vault-reset', { ok: false, error: 'Нет доступа' }, () => sync.resetVault(), true)
  handleUi('chrome:profiles', [], () => (profiles.isIncognito() ? [] : chromeProfiles()), true)
  handleUi('chrome:import', { bookmarks: [], shortcuts: [], history: 0, error: 'Нет доступа' }, async (
    _e,
    dir: string,
    what: { bookmarks: boolean; shortcuts: boolean; history: boolean }
  ): Promise<ChromeImportResult> => {
    if (profiles.isIncognito()) return { bookmarks: [], shortcuts: [], history: 0, error: 'Импорт недоступен в окне инкогнито' }
    const result: ChromeImportResult = {
      bookmarks: what?.bookmarks ? chromeBookmarks(dir) : [],
      shortcuts: what?.shortcuts ? chromeShortcuts(dir) : [],
      history: 0
    }
    if (what?.history) {
      try {
        // История Chrome встаёт по времени рядом со своей; лимит общий, лишнее — самое старое.
        const known = new Set(history.map((h) => h.url + '|' + h.time))
        const add = (await chromeHistory(dir, HISTORY_LIMIT)).filter((h) => !known.has(h.url + '|' + h.time))
        history = [...history, ...add].sort((a, b) => a.time - b.time).slice(-HISTORY_LIMIT)
        result.history = add.length
        historyFile.write(history, 0)
        sync.onHistoryChanged()
      } catch (err) {
        result.error = err instanceof Error ? err.message : String(err)
      }
    }
    return result
  }, true)

  handleUi('adblock:set', { ok: false, error: 'Нет доступа' }, (_e, on: boolean) => applyAdblock(!!on), true)
  handleUi('ext:list', [], () => extList())
  handleUi('ext:add', null, async () => {
    if (!win || profiles.isIncognito()) return null
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Папка распакованного расширения (с manifest.json)',
      properties: ['openDirectory']
    })
    if (canceled || !filePaths[0]) return null
    if (isYouCloudExtension(filePaths[0])) return { ok: false, error: 'YouCloud уже встроен в Masaki — это расширение ставить не нужно.' }
    try {
      const e = await session.fromPartition(activePartition()).extensions.loadExtension(filePaths[0], { allowFileAccess: true })
      setAddons({ disabledExtensions: settings.addons.disabledExtensions.filter((d) => d.id !== e.id) })
      return { ok: true, ext: extInfo(e) }
    } catch (err) {
      return { ok: false, error: String(err) }
    }
  }, true)
  handleUi('ext:add-file', null, async (_e, directPath?: unknown) => {
    if (profiles.isIncognito()) return null
    let filePath = typeof directPath === 'string' && directPath.length > 0 ? directPath : ''
    if (!filePath) {
      if (!win) return null
      const { canceled, filePaths } = await dialog.showOpenDialog(win, {
        title: 'Файл расширения Chrome (.crx или .zip)',
        properties: ['openFile'],
        filters: [{ name: 'Расширения Chrome', extensions: ['crx', 'zip'] }]
      })
      if (canceled || !filePaths[0]) return null
      filePath = filePaths[0]
    }
    const res = await extensions.installPackageFile(filePath)
    if (res.ok && res.ext) {
      setAddons({ disabledExtensions: settings.addons.disabledExtensions.filter((d) => d.id !== res.ext!.id) })
      extChanged()
    }
    return res
  }, true)
  handleUi('ext:install-store', null, async (_e, id: unknown) => {
    if (profiles.isIncognito() || typeof id !== 'string' || !/^[a-p]{32}$/.test(id)) return null
    const loaded = await extensions.installStoreById(id)
    setAddons({ disabledExtensions: settings.addons.disabledExtensions.filter((d) => d.id !== loaded.id) })
    extChanged()
    return loaded
  }, true)
  handleUi('ext:remove', undefined, async (_e, id: string) => {
    if (profiles.isIncognito()) return
    const ext = session.fromPartition(activePartition()).extensions
    const off = settings.addons.disabledExtensions.find((d) => d.id === id)
    const dir = ext.getExtension(id)?.path ?? off?.path ?? extensions.storeExtensionPath(id)
    if (dir && extensions.infoOfDisabled({ id, name: '', path: dir }).store) await extensions.removeStoreExtension(id)
    else if (ext.getExtension(id)) ext.removeExtension(id)
    extNet.clearExtensionRuntime(id, true)
    setAddons({
      extensions: settings.addons.extensions.filter((p) => p !== dir),
      pinnedExtensions: settings.addons.pinnedExtensions.filter((x) => x !== id),
      disabledExtensions: settings.addons.disabledExtensions.filter((d) => d.id !== id)
    })
    extChanged()
  }, true)
  // Отключить — выгрузить и запомнить, где лежит; включить — загрузить оттуда же. Удалять не нужно.
  handleUi('ext:enable', undefined, async (_e, id: string, on: boolean) => {
    if (profiles.isIncognito()) return
    const ext = session.fromPartition(activePartition()).extensions
    if (!on) {
      const e = ext.getExtension(id)
      if (!e) return
      ext.removeExtension(id)
      extNet.clearExtensionRuntime(id, false)
      setAddons({ disabledExtensions: [...settings.addons.disabledExtensions.filter((d) => d.id !== id), { id, name: e.name, path: e.path }] })
    } else {
      const d = settings.addons.disabledExtensions.find((x) => x.id === id)
      if (!d) return
      setAddons({ disabledExtensions: settings.addons.disabledExtensions.filter((x) => x.id !== id) })
      await ext.loadExtension(d.path, { allowFileAccess: !extensions.infoOfDisabled(d).store }).catch((err) => console.error('Не удалось включить расширение', err))
    }
    extChanged()
  }, true)
  onUi('ext:install-answer', (_e, id: string, allow: boolean) => {
    installPrompts.get(id)?.(!!allow)
    installPrompts.delete(id)
  }, true)
  onUi('ext:active-tab', (_e, wcId: number) => extensions.selectTab(Number(wcId)), true)
  onUi('ext:menu-click', (_e, index: number) => extensions.clickMenuItem(Number(index)), true)

  ipcMain.on('permission:answer', (e, id: string, allow: boolean, remember: boolean) => {
    if (!downloadUi(e) || typeof id !== 'string') return
    if (answerExternal(id, allow === true)) return
    const entry = pendingPermissions.get(id)
    if (!entry || entry.owner !== e.sender) return
    pendingPermissions.delete(id)
    entry.done(allow === true, remember === true)
  })
  handleUi('permission:list', [], () =>
    Object.entries(decisions).map(([key, allow]) => {
      const cut = key.lastIndexOf('|')
      const origin = key.slice(0, cut)
      const permission = key.slice(cut + 1)
      return { origin, site: originLabel(origin), permission, label: permissionLabels[permission] ?? permission, allow }
    })
  )
  onUi('permission:forget', (_e, origin: unknown, permission: unknown) => {
    if (typeof origin !== 'string' || typeof permission !== 'string') return
    delete decisions[origin + '|' + permission]
    if (!profiles.isIncognito()) permissionsFile.write(decisions, 0)
  })

  handleUi('cursor', { x: 0, y: 0 }, (e) => {
    const p = screen.getCursorScreenPoint()
    const b = (targetWin(e.sender) ?? win)?.getContentBounds() ?? { x: 0, y: 0 }
    return { x: p.x - b.x, y: p.y - b.y }
  })

  handleUi('suggest', [], async (_e, q: unknown) => {
    if (typeof q !== 'string' || !q) return []
    try {
      const url =
        'https://suggestqueries.google.com/complete/search?client=chrome&hl=ru&ie=utf-8&oe=utf-8&q=' +
        encodeURIComponent(q)
      const res = await net.fetch(url, { signal: AbortSignal.timeout(6000) })
      const data = (await res.json()) as [string, string[]]
      return Array.isArray(data[1]) ? data[1].slice(0, 5) : []
    } catch {
      return []
    }
  }, true)

  handleUi('wallpaper:pick', null, async () => {
    if (!win || profiles.isIncognito()) return null
    const { canceled, filePaths } = await dialog.showOpenDialog(win, {
      title: 'Картинка для фона Masaki',
      properties: ['openFile'],
      filters: [{ name: 'Картинки', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'avif'] }]
    })
    if (canceled || !filePaths[0]) return null
    const src = filePaths[0]
    if ((await fs.promises.stat(src)).size > 40 * 1024 * 1024) return null
    // Копия в профиле: фон не пропадёт, если исходный файл переместят или удалят.
    const dir = app.getPath('userData')
    for (const f of await fs.promises.readdir(dir)) {
      if (f.startsWith('custom-wallpaper.')) await fs.promises.rm(path.join(dir, f), { force: true })
    }
    const dest = path.join(dir, 'custom-wallpaper' + path.extname(src).toLowerCase())
    await fs.promises.copyFile(src, dest)
    return readImageAsDataUrl(dest)
  }, true)
  handleUi('wallpaper:custom', null, async () => {
    if (profiles.isIncognito()) return null
    const dir = app.getPath('userData')
    const f = (await fs.promises.readdir(dir)).find((x) => x.startsWith('custom-wallpaper.'))
    return f ? readImageAsDataUrl(path.join(dir, f)) : null
  }, true)

  handleUi('wallpaper', null, async () => {
    // Обои системы Masaki умеет брать только у Windows; на Mac в настройках этого пункта нет.
    if (process.platform !== 'win32' || profiles.isIncognito()) return null
    const file = path.join(process.env.APPDATA ?? '', 'Microsoft', 'Windows', 'Themes', 'TranscodedWallpaper')
    try {
      const buf = await fs.promises.readFile(file)
      return encodeWallpaperBuffer(buf, 'image/jpeg')
    } catch {
      return null
    }
  }, true)
}

const imageTypes: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif'
}

const WALLPAPER_MAX_DIM = 1920
const WALLPAPER_JPEG_QUALITY = 84

/** Сжимаем тяжёлые 2K/4K/PNG-обои до ≤1920px JPEG: экономит десятки МБ в IPC, куче и GPU-текстурах. */
function encodeWallpaperBuffer(buf: Buffer, fallbackMime = 'image/jpeg', skipReencode = false): string {
  if (!skipReencode) {
    const img = nativeImage.createFromBuffer(buf)
    if (!img.isEmpty()) {
      const { width, height } = img.getSize()
      const maxDim = Math.max(width, height)
      const resized =
        maxDim > WALLPAPER_MAX_DIM
          ? img.resize({
              width: Math.max(1, Math.round((width * WALLPAPER_MAX_DIM) / maxDim)),
              height: Math.max(1, Math.round((height * WALLPAPER_MAX_DIM) / maxDim)),
              quality: 'good'
            })
          : img
      return 'data:image/jpeg;base64,' + resized.toJPEG(WALLPAPER_JPEG_QUALITY).toString('base64')
    }
  }
  return `data:${fallbackMime};base64,${buf.toString('base64')}`
}

async function readImageAsDataUrl(file: string): Promise<string | null> {
  try {
    const buf = await fs.promises.readFile(file)
    const ext = path.extname(file).toLowerCase()
    const mime = imageTypes[ext] ?? 'image/jpeg'
    return encodeWallpaperBuffer(buf, mime, ext === '.gif')
  } catch {
    return null
  }
}

// ---------- Значки сайтов ----------

function iconHost(url: string): string | null {
  try {
    const u = new URL(url)
    // Карты живут на google.com/maps, но значок у них свой.
    if (u.protocol === 'https:' && isGoogleHost(u.hostname) && u.pathname.startsWith('/maps')) return 'maps.google.com'
    return u.hostname.replace(/^www\./, '')
  } catch {
    return null
  }
}

async function fetchAsDataUrl(url: string, maxBytes = 200_000): Promise<string | null> {
  try {
    // В Electron 44 загрузка расширений с правом webRequest ломает ses.fetch на этой сессии (net::ERR_FAILED),
    // поэтому при сбое повторяем запрос через net.fetch в defaultSession без кук сессии.
    let res: Awaited<ReturnType<typeof net.fetch>>
    try {
      // Лимит: зависший сервер не должен держать значок вкладки (и обещание интерфейса) навсегда.
      res = await session.fromPartition(activePartition()).fetch(url, { signal: AbortSignal.timeout(20_000) })
    } catch {
      res = await net.fetch(url, { credentials: 'omit', signal: AbortSignal.timeout(20_000) })
    }
    if (!res.ok) return null
    const type = (res.headers.get('content-type') ?? 'image/png').split(';')[0]
    if (!type.startsWith('image/')) return null
    // Размер смотрим до скачивания: адрес значка приносит страница, и «картинка» на гигабайт
    // осела бы в памяти главного процесса.
    const len = Number(res.headers.get('content-length') ?? 0)
    if (len > maxBytes) return null
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) return null
    return `data:${type};base64,${buf.toString('base64')}`
  } catch {
    return null
  }
}

function pinnedFaviconHosts(): Set<string> {
  const pinned = new Set<string>()
  for (const s of [...settings.favorites, ...settings.shortcuts]) {
    const h = iconHost(s.url)
    if (h) pinned.add(h)
  }
  return pinned
}

function touchFavicon(host: string): void {
  if (!(host in favicons)) return
  const val = favicons[host]
  delete favicons[host]
  favicons[host] = val
}

function pruneFavicons(): void {
  const keys = Object.keys(favicons)
  if (keys.length <= FAVICON_MAX) return
  const pinned = pinnedFaviconHosts()
  let overflow = keys.length - FAVICON_MAX
  for (const k of keys) {
    if (overflow <= 0) break
    if (pinned.has(k)) continue
    delete favicons[k]
    overflow--
  }
  if (overflow > 0) {
    for (const k of Object.keys(favicons)) {
      if (overflow <= 0) break
      delete favicons[k]
      overflow--
    }
  }
}

function rememberFavicon(host: string, data: string): void {
  if (profiles.isIncognito()) return
  if (favicons[host] === data) {
    touchFavicon(host)
    return
  }
  delete favicons[host]
  favicons[host] = data
  pruneFavicons()
  faviconFile.write(favicons, 2000)
  liveWinWc()?.send('favicon-updated', host)
}

// ---------- Аккаунты Google ----------
// Тот же адрес, которым Chrome узнаёт, кто вошёл: ответ зависит только от cookie сессии вкладок.

const LIST_ACCOUNTS_MAX_BYTES = 2 * 1024 * 1024

/** POST к ListAccounts: сначала через ses.fetch, а при сбое Electron 44 (webRequest-расширения) — через net.request. */
async function fetchListAccountsText(ses: Electron.Session, url: string): Promise<string> {
  try {
    const res = await ses.fetch(url, {
      method: 'POST',
      body: '',
      credentials: 'include',
      signal: AbortSignal.timeout(15_000)
    })
    return await res.text()
  } catch {
    // Загрузка любого расширения с webRequest ломает ses.fetch у этой сессии (net::ERR_FAILED).
    // Берём куки вручную и идём через defaultSession без его cookie-хранилища.
    const cookies = await ses.cookies.get({ url })
    const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    return await new Promise<string>((resolve, reject) => {
      let settled = false
      const req = net.request({
        method: 'POST',
        url,
        session: session.defaultSession,
        useSessionCookies: false
      })
      const finish = (err?: Error, body?: string): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (err) reject(err)
        else resolve(body ?? '')
      }
      const timer = setTimeout(() => {
        finish(new Error('ListAccounts timeout'))
        req.abort()
      }, 15_000)
      timer.unref()

      req.setHeader('Origin', 'https://www.google.com')
      if (cookieHeader) req.setHeader('Cookie', cookieHeader)
      req.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))))
      req.on('abort', () => finish(new Error('ListAccounts aborted')))
      req.on('response', (res) => {
        const chunks: Buffer[] = []
        let total = 0
        res.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          total += buf.length
          if (total > LIST_ACCOUNTS_MAX_BYTES) {
            finish(new Error('ListAccounts response too large'))
            req.abort()
            return
          }
          chunks.push(buf)
        })
        res.on('end', () => finish(undefined, Buffer.concat(chunks).toString('utf8')))
        res.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))))
        res.on('aborted', () => finish(new Error('ListAccounts response aborted')))
      })
      req.end('')
    })
  }
}

/** Аккаунты Google, в которые вошли во вкладках; null — Google не ответил (сеть), а не «никого нет». */
async function fetchGoogleAccounts(): Promise<GoogleAccount[] | null> {
  try {
    const raw = await fetchListAccountsText(
      session.fromPartition(activePartition()),
      'https://accounts.google.com/ListAccounts?gpsia=1&source=ChromiumBrowser&json=standard'
    )
    const text = raw.replace(/^\)\]\}'\s*/, '')
    const data = JSON.parse(text) as [string, unknown[][]]
    const list = Array.isArray(data[1]) ? data[1] : []
    return list
      .filter((a) => Array.isArray(a) && typeof a[3] === 'string')
      .map((a, i) => ({
        name: String(a[2] ?? ''),
        email: String(a[3]),
        photo: typeof a[4] === 'string' ? a[4] : '',
        index: typeof a[7] === 'number' ? a[7] : i
      }))
  } catch {
    return null
  }
}

// ---------- Запуск ----------

// Значки кнопок расширений интерфейс берёт по адресу crx://extension-icon/… (обслуживает electron-chrome-extensions).
protocol.registerSchemesAsPrivileged([{ scheme: 'crx', privileges: { standard: true, secure: true, supportFetchAPI: true } }])

if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  // Блокировка наша: прежнее инкогнито (если Masaki падал) стираем до того, как что-то прочитаем.
  profiles.prepareIncognito()
  let startupReady = false
  const earlySecondInstances: string[][] = []

  const handleSecondInstance = (argv: string[]): void => {
    const url = urlFromArgv(argv)
    const appUrl = appFromArgv(argv)
    if (appUrl && !profiles.isIncognito()) launchApp(appUrl)
    else if (url) openBrowserTab(url)
    else if (!win) showFromTray()
    // «Новое окно инкогнито», когда оно уже открыто, — новая вкладка в нём.
    else if (profiles.isIncognito() && argv.includes('--incognito')) queueCommand({ type: 'new-tab' })
    else showFromTray()
  }

  app.on('second-instance', (_e, argv) => {
    if (!startupReady) {
      earlySecondInstances.push(argv)
      return
    }
    handleSecondInstance(argv)
  })

  app.whenReady().then(async () => {
    if (testPlainStorage && !safeStorage.isEncryptionAvailable()) safeStorage.setUsePlainTextEncryption(true)
    settings = mergeSettings(await settingsFile.read())
    // Инкогнито всегда тёмное и графитовое (сразу видно, где вы), без статуса в Discord, расширений и порта для ИИ.
    if (profiles.isIncognito()) {
      settings = {
        ...settings,
        scheme: 'dark',
        palette: 'graphite',
        // Цветные обои просвечивают через стекло и маскируют приватное окно под обычное.
        background: 'shapes',
        aiControl: false,
        siteZooms: {},
        addons: {
          ...settings.addons,
          discord: { ...settings.addons.discord, enabled: false },
          extensions: [],
          pinnedExtensions: [],
          disabledExtensions: []
        }
      }
    }
    setDiscordEnabled(settings.addons.discord.enabled)
    setDownloadConfig(settings.downloadDir, settings.downloadAskPath)
    history = profiles.isIncognito() ? [] : ((await historyFile.read()) ?? [])
    historyRemoved = profiles.isIncognito() ? [] : ((await historyRemovedFile.read()) ?? []).slice(-HISTORY_REMOVED_LIMIT)
    favicons = profiles.isIncognito() ? {} : ((await faviconFile.read()) ?? {})
    pruneFavicons()
    decisions = profiles.isIncognito() ? {} : migratePermissions((await permissionsFile.read()) ?? {})
    lastTabs = profiles.isIncognito() ? [] : ((await sessionFile.read())?.tabs ?? [])
    nativeTheme.themeSource = settings.scheme
    // Mac без меню «Правка» не копирует и не вставляет в полях (Cmd+C/V идут через него). Меню
    // «Файл» не ставим: его Cmd+W закрыл бы окно, а у Masaki это «закрыть вкладку».
    Menu.setApplicationMenu(
      process.platform === 'darwin' ? Menu.buildFromTemplate([{ role: 'appMenu' }, { role: 'editMenu' }, { role: 'windowMenu' }]) : null
    )
    setupBrowsingSession()
    initDevices(activePartition(), {
      ui: sendUi,
      defaultUi: () => (win && !win.isDestroyed() ? win.webContents : null),
      hasWindow: () => !!win || appWindows.size > 0,
      isInTray,
      isUi: trustedUi
    })
    await initApps(activePartition(), {
      createWindow: createAppWindow,
      openTab: openBrowserTab,
      isUi: trustedUi,
      profileId: () => profiles.currentProfile(),
      isIncognito: () => profiles.isIncognito(),
      confirmProtocolHandler
    })
    registerIpc()
    registerPasswordIpc()
    initFormFrames()
    initDndGuard((s) => trustedUi(s) || (s.getType() === 'webview' && !!s.hostWebContents && trustedUi(s.hostWebContents)))
    await passwords.initPasswords({
      ui: sendUi,
      changed: () => sync.onPasswordsChanged()
    })
    await autofill.initAutofill({
      ui: sendUi,
      changed: () => sync.onPasswordsChanged()
    })
    await passkeys.initPasskeys({
      ui: sendUi,
      changed: () => sync.onPasswordsChanged(),
      backedUp: () => sync.getState().vault === 'ready'
    })
    // У инкогнито синхронизация есть только «выключенная»: войти в неё нельзя (sync:sign-in), вкладки
    // устройству не уходят (session:save не пишет).
    await startSync()
    await initDownloads({
      send: (d) => liveWinWc()?.send('download', d),
      // Экспорт паролей (passwords.google.com, Chrome) — предложить перенести в Masaki и удалить файл (вне инкогнито).
      completed: (p) => {
        if (!profiles.isIncognito() && passwords.isPasswordExport(p)) passwords.csvDownloaded(p)
      },
      isIncognito: () => profiles.isIncognito()
    })
    initYouCloud(activePartition(), {
      openUrl: (url) => send({ type: 'open-url', url }),
      closeTab: (wcId, then) => send({ type: 'close-wc', wcId, then })
    })
    // До окна: вкладки должны сразу попадать к расширениям; в инкогнито расширения не загружаем.
    if (!profiles.isIncognito()) {
      await startExtensions().catch((e) => console.error('Расширения не запустились', e))
      await loadSavedExtensions()
    }
    syncSessionWebRequest(session.fromPartition(activePartition()))
    if (settings.addons.adblock.enabled) void applyAdblock(true)
    initTray({
      partition: activePartition(),
      win: () => win,
      settings: () => settings,
      isIncognito: () => profiles.isIncognito(),
      hasActiveDownloads,
      hasAppWindows: () => appWindows.size > 0,
      send,
      openIncognito: () => profiles.openIncognito(),
      prepareHibernate: () => {
        if (win && !win.isDestroyed() && !profiles.isIncognito()) {
          windowFile.write({ bounds: win.getNormalBounds(), maximized: win.isMaximized() }, 0)
        }
        preserveForHibernation()
        if (!profiles.isIncognito()) {
          sessionFile.flushSync()
          settingsFile.flushSync()
          historyFile.flushSync()
          windowFile.flushSync()
        }
      },
      destroyMainWindow: () => {
        if (win && !win.isDestroyed()) {
          const closing = win
          win = null
          closing.destroy()
        }
      },
      createMainWindow: () => {
        setCreatingMainWindow(true)
        void windowFile.read().then((saved) => {
          if (!win) createWindow(saved)
          else setCreatingMainWindow(false)
        })
      }
    })
    const appUrl = appFromArgv(process.argv)
    if (appUrl && !profiles.isIncognito()) {
      // Ярлык приложения: окно сайта, главный интерфейс не открываем (как Chrome с PWA).
      launchApp(appUrl)
    } else if (!win) {
      createWindow(await windowFile.read())
      syncTrayEnabled(settings.trayEnabled)
    }
    startupReady = true
    while (earlySecondInstances.length) {
      handleSecondInstance(earlySecondInstances.shift()!)
    }
    if (!profiles.isIncognito()) void refreshRegistration()
    updater.initUpdater((st) => liveWinWc()?.send('update-state', st))
  })

  // Инкогнито закрывается: стираем in-memory сессию вкладок и кэши defaultSession (DNS/HTTP/auth).
  let incognitoWiped = false
  app.on('before-quit', (e) => {
    if (!profiles.isIncognito() || incognitoWiped) return
    e.preventDefault()
    incognitoWiped = true
    const ses = session.fromPartition(activePartition())
    const def = session.defaultSession
    const wipe = Promise.allSettled([
      ses.clearStorageData(),
      ses.clearCache(),
      ses.clearAuthCache(),
      ses.clearHostResolverCache(),
      def.clearCache(),
      def.clearAuthCache(),
      def.clearHostResolverCache()
    ])
    void Promise.race([wipe, new Promise((r) => setTimeout(r, 4000))])
      .catch(() => {})
      .finally(() => app.quit())
  })
  app.on('will-quit', () => {
    destroyTray()
    profiles.wipeIncognitoFiles()
  })

  app.on('before-quit', () => {
    markQuitting()
    markStoreQuitting()
    if (profiles.isIncognito()) return
    settingsFile.flushSync()
    sessionFile.flushSync()
    historyFile.flushSync()
    historyRemovedFile.flushSync()
    windowFile.flushSync()
    faviconFile.flushSync()
    permissionsFile.flushSync()
    sync.flushSync()
    passwords.flushPasswords()
    autofill.flushAutofill()
    passkeys.flushPasskeys()
    flushDownloads()
    flushApps()
    extNet.flushExtNet()
  })

  app.on('window-all-closed', () => {
    if ((isInTray() || isCreatingMainWindow()) && !isQuitting()) return
    app.quit()
  })
}
