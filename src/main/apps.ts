// Приложения-сайты (PWA) и веб-обработчики протоколов.
// «Установить как приложение» открывает сайт в собственном окне без интерфейса Masaki — с куками
// и входами общей сессии вкладок (сессионные preload'ы работают и тут, включая ключи доступа).
// Список приложений лежит в apps.json профиля; ярлык на рабочем столе создаётся нативным
// shell.writeShortcutLink (Windows IShellLinkW) с настоящей .ico-иконкой сайта из PNG.
// Обработчики протоколов: сайт просит navigator.registerProtocolHandler('web+…', '…?%s') —
// запоминаем, и ссылки на эту схему открываются на сайте-обработчике.

import { app, ipcMain, nativeImage, shell, type BrowserWindow, type WebContents } from 'electron'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import { JsonFile } from './store'
import type { AppInfo, WebHandler } from '../shared/types'

interface AppRec {
  id: string
  url: string
  name: string
  /** Значок сайта, data: — для списка в настройках, окна и .ico ярлыка. */
  icon?: string
  /** Уникальное имя файла .lnk на рабочем столе (чтобы приложения с одинаковым именем не затирали друг друга). */
  shortcutName?: string
  t: number
}

interface Hooks {
  createWindow(url: string, name: string, icon?: string): BrowserWindow
  /** Открыть адрес вкладкой в главном окне (ссылки и новые окна из приложения). */
  openTab(url: string): void
  /** Запрос из окна интерфейса Masaki (не из приложения и не из страницы). */
  isUi(sender: WebContents): boolean
  profileId(): string
  isIncognito(): boolean
  /** Запросить у пользователя подтверждение регистрации веб-обработчика протокола. */
  confirmProtocolHandler?(wc: WebContents, origin: string, scheme: string, template: string): Promise<boolean>
}

const appsFile = new JsonFile<{ v: 1; apps: AppRec[] }>('apps.json')
const handlersFile = new JsonFile<{ v: 1; handlers: WebHandler[] }>('protocol-handlers.json')
let apps: AppRec[] = []
let handlers: WebHandler[] = []
let hooks: Hooks
let exePath = ''
const openWindows = new Map<string, BrowserWindow>()

const load = async (): Promise<void> => {
  if (hooks.isIncognito()) {
    apps = []
    handlers = []
    return
  }
  const a = await appsFile.read()
  if (a && Array.isArray(a.apps)) apps = a.apps
  const h = await handlersFile.read()
  if (h && Array.isArray(h.handlers)) handlers = h.handlers
}

const saveApps = (): void => {
  if (hooks?.isIncognito()) return
  appsFile.write({ v: 1, apps }, 0)
}

const saveHandlers = (): void => {
  if (hooks?.isIncognito()) return
  handlersFile.write({ v: 1, handlers }, 0)
}

const WIN_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i
const MAX_HANDLERS = 64

const cleanName = (name: string): string => {
  let s = name
    .replace(/[\u0000-\u001f\u007f\\/:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
    .slice(0, 60)
    .replace(/[. ]+$/, '')
  if (s && WIN_RESERVED.test(s)) s = `${s}_`
  return s
}

/** Нормализуем и проверяем URL приложения: только http/https, без кавычек и управляющих символов. */
function normalizeAppUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || /[\u0000-\u001f\u007f"]/.test(trimmed)) return null
  try {
    const u = new URL(trimmed)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    if (/[\u0000-\u001f\u007f"]/.test(u.href)) return null
    return u.href
  } catch {
    return null
  }
}

function isSecureHandlerOrigin(origin: string): boolean {
  try {
    const u = new URL(origin)
    if (u.protocol === 'https:') return true
    if (u.protocol === 'http:') {
      const h = u.hostname.toLowerCase()
      return h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1'
    }
    return false
  } catch {
    return false
  }
}

/** Окно приложения: сайт в собственной рамке, куки и входы — общей сессии вкладок. */
export function openAppWindow(rec: { url: string; name?: string; icon?: string }): BrowserWindow {
  const existing = openWindows.get(rec.url)
  if (existing && !existing.isDestroyed()) {
    if (existing.isMinimized()) existing.restore()
    if (!process.env.MASAKI_TEST_HEADLESS) {
      if (process.env.MASAKI_TEST_INACTIVE) existing.showInactive()
      else {
        existing.show()
        existing.focus()
      }
    }
    return existing
  }
  const name = cleanName(rec.name ?? '') || new URL(rec.url).hostname
  const win = hooks.createWindow(rec.url, name, rec.icon)
  openWindows.set(rec.url, win)
  win.once('closed', () => {
    if (openWindows.get(rec.url) === win) openWindows.delete(rec.url)
  })
  return win
}

/** --app=<адрес> из argv (ярлык приложения или второй запуск): окно приложения вместо/рядом с главным. */
export function appFromArgv(argv: string[]): string | null {
  for (const raw of argv.slice(1)) {
    const a = raw.replace(/^"+|"+$/g, '')
    const m = /^--app=(.+)$/i.exec(a)
    if (m) {
      const target = m[1].replace(/^"+|"+$/g, '')
      if (/^https?:\/\//i.test(target)) return target
    }
  }
  return null
}

/** Открыть приложение по адресу из списка (по url) или новым окном, если его ещё нет в списке. */
export function launchApp(url: string, name?: string, icon?: string): void {
  const rec = apps.find((a) => a.url === url)
  openAppWindow({ url, name: rec?.name ?? name, icon: rec?.icon ?? icon })
}

// ---------- Обработчики протоколов ----------

const SCHEME = /^web\+[a-z\d][a-z\d.+-]*$/i

/** Сайт просит стать обработчиком схемы (navigator.registerProtocolHandler). */
async function registerHandler(
  wc: WebContents,
  origin: string,
  scheme: string,
  template: string,
  title: string
): Promise<{ ok: boolean; error?: string }> {
  if (!SCHEME.test(scheme)) return { ok: false, error: 'Схема должна начинаться с web+' }
  let clean: string
  try {
    const u = new URL(template, origin)
    if (u.origin !== origin) return { ok: false, error: 'Обработчик должен быть на сайте, который его регистрирует' }
    // %s может стоять в пути, запросе или хэше — проверяем весь адрес.
    if (!u.href.includes('%s')) return { ok: false, error: 'В адресе обработчика нет %s' }
    clean = u.href
  } catch {
    return { ok: false, error: 'Неверный адрес обработчика' }
  }
  const lowerScheme = scheme.toLowerCase()
  const existing = handlers.find((h) => h.scheme.toLowerCase() === lowerScheme && h.origin === origin)
  if (existing && existing.url === clean) return { ok: true }
  if (!existing && handlers.length >= MAX_HANDLERS) return { ok: false, error: 'Слишком много обработчиков протоколов' }
  if (hooks.confirmProtocolHandler) {
    const allowed = await hooks.confirmProtocolHandler(wc, origin, lowerScheme, clean)
    if (!allowed) return { ok: false, error: 'Отклонено пользователем' }
  }
  const cleanTitle = cleanName(title) || undefined
  const idx = handlers.findIndex((h) => h.scheme.toLowerCase() === lowerScheme && h.origin === origin)
  if (idx >= 0) {
    handlers[idx] = { ...handlers[idx], url: clean, name: cleanTitle ?? handlers[idx].name, t: Date.now() }
  } else {
    if (handlers.length >= MAX_HANDLERS) return { ok: false, error: 'Слишком много обработчиков протоколов' }
    handlers.push({ scheme: lowerScheme, url: clean, origin, name: cleanTitle, t: Date.now() })
  }
  saveHandlers()
  return { ok: true }
}

/** Ссылку на зарегистрированную схему открывает сайт-обработчик (%s — адрес целиком). */
export function webHandlerFor(url: string): string | null {
  const m = /^([a-z][a-z\d.+-]+):/i.exec(url)
  if (!m) return null
  const h = handlers.find((x) => x.scheme.toLowerCase() === m[1].toLowerCase())
  if (!h) return null
  return h.url.replace('%s', encodeURIComponent(url))
}

function shortcutNameFor(rec: AppRec, allocate = false): string {
  if (rec.shortcutName) return rec.shortcutName
  const host = (() => {
    try {
      return cleanName(new URL(rec.url).hostname)
    } catch {
      return ''
    }
  })()
  const safe = cleanName(rec.name) || host || rec.id
  const baseName = `${safe} (Masaki).lnk`
  const usedByOther = (candidate: string): boolean =>
    apps.some((a) => a.id !== rec.id && (a.shortcutName ?? `${cleanName(a.name) || a.id} (Masaki).lnk`).toLowerCase() === candidate.toLowerCase())

  let chosen = baseName
  if (usedByOther(chosen)) {
    const withHost = host ? `${safe} — ${host} (Masaki).lnk` : ''
    if (withHost && !usedByOther(withHost)) chosen = withHost
    else chosen = `${safe} (${rec.id.slice(-4)}) (Masaki).lnk`
  }
  if (allocate && rec.shortcutName !== chosen) {
    rec.shortcutName = chosen
    saveApps()
  }
  return chosen
}

function shortcutPathFor(rec: AppRec, allocate = false): string {
  const desktop = app.getPath('desktop')
  return path.join(desktop, shortcutNameFor(rec, allocate))
}

function iconPathFor(id: string): string {
  return path.join(app.getPath('userData'), 'app-icons', `${id}.ico`)
}

/** Оборачивает PNG-буфер (<= 256×256) в валидный Windows .ico (поддерживается со времён Vista). */
function pngToIco(png: Buffer, width: number, height: number): Buffer {
  const header = Buffer.alloc(22)
  header.writeUInt16LE(0, 0) // reserved
  header.writeUInt16LE(1, 2) // ICO type
  header.writeUInt16LE(1, 4) // 1 image
  header.writeUInt8(width >= 256 ? 0 : width, 6)
  header.writeUInt8(height >= 256 ? 0 : height, 7)
  header.writeUInt8(0, 8) // palette
  header.writeUInt8(0, 9) // reserved
  header.writeUInt16LE(1, 10) // color planes
  header.writeUInt16LE(32, 12) // bits per pixel
  header.writeUInt32LE(png.length, 14) // image size
  header.writeUInt32LE(22, 18) // image offset
  return Buffer.concat([header, png])
}

/** Сохраняет PNG-значок сайта в .ico для ярлыка Windows; если значка нет — возвращает exe Masaki. */
function ensureAppIconFile(rec: AppRec): string {
  if (!rec.icon || !rec.icon.startsWith('data:image/')) return exePath
  try {
    const img = nativeImage.createFromDataURL(rec.icon)
    if (img.isEmpty()) return exePath
    const resized = img.resize({ width: 128, height: 128, quality: 'best' })
    const { width, height } = resized.getSize()
    const png = resized.toPNG()
    if (!png.length) return exePath
    const file = iconPathFor(rec.id)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, pngToIco(png, width, height))
    return file
  } catch {
    return exePath
  }
}

export function listApps(): AppInfo[] {
  return apps.map((a) => ({
    id: a.id,
    url: a.url,
    name: a.name,
    icon: a.icon,
    hasShortcut: process.platform === 'win32' ? fs.existsSync(shortcutPathFor(a)) : false
  }))
}

/** Ярлык на рабочем столе через нативный Windows Shell API (мгновенно, Unicode-безопасно, со значком сайта). */
function createShortcut(rec: AppRec): { ok: boolean; error?: string } {
  if (process.platform !== 'win32') return { ok: false, error: 'Ярлыки на рабочем столе поддерживаются на Windows' }
  const safeUrl = normalizeAppUrl(rec.url)
  if (!safeUrl) return { ok: false, error: 'Некорректный адрес приложения' }
  try {
    const link = shortcutPathFor(rec, true)
    fs.mkdirSync(path.dirname(link), { recursive: true })
    const profileId = hooks.profileId()
    const parts: string[] = []
    if (!app.isPackaged) parts.push(`"${app.getAppPath()}"`)
    if (profileId && profileId !== 'default') parts.push(`--profile=${profileId}`)
    parts.push(`"--app=${safeUrl}"`)
    const icon = ensureAppIconFile(rec)
    const ok = shell.writeShortcutLink(link, 'create', {
      target: exePath,
      cwd: path.dirname(exePath),
      args: parts.join(' '),
      description: rec.name,
      icon,
      iconIndex: 0
    })
    if (!ok || !fs.existsSync(link)) {
      return { ok: false, error: 'Windows не дал создать ярлык на рабочем столе' }
    }
    return { ok: true }
  } catch (err) {
    return { ok: false, error: 'Не удалось создать ярлык: ' + (err instanceof Error ? err.message : String(err)) }
  }
}

export async function initApps(_partitionName: string, h: Hooks): Promise<void> {
  hooks = h
  exePath = process.execPath
  await load()
  const fromUi = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
    h.isUi(e.sender) && e.senderFrame === e.sender.mainFrame

  ipcMain.handle('apps:list', (e) => (fromUi(e) ? listApps() : []))
  ipcMain.handle('apps:install', (e, rawUrl: unknown, name: unknown, icon: unknown) => {
    if (!fromUi(e)) return { ok: false, error: 'Нет доступа' }
    if (h.isIncognito()) return { ok: false, error: 'В окне инкогнито приложения не устанавливаются' }
    const url = normalizeAppUrl(rawUrl)
    if (!url) return { ok: false, error: 'Нужен корректный адрес сайта' }
    const existing = apps.find((a) => a.url === url)
    const fallbackHost = cleanName(new URL(url).hostname) || 'app'
    const clean = cleanName(typeof name === 'string' && name ? name : fallbackHost) || fallbackHost
    const validIcon = typeof icon === 'string' && icon.startsWith('data:image/') ? icon.slice(0, 500_000) : undefined
    let rec: AppRec
    let shortcut = false
    if (existing) {
      rec = existing
      if (validIcon && !existing.icon) {
        existing.icon = validIcon
        saveApps()
      }
      shortcut = process.platform === 'win32' && fs.existsSync(shortcutPathFor(existing))
      if (!shortcut && process.platform === 'win32' && !process.env.MASAKI_TEST_HEADLESS && !h.isIncognito()) {
        shortcut = createShortcut(existing).ok
      }
    } else {
      rec = {
        id: 'app' + crypto.randomBytes(6).toString('base64url'),
        url,
        name: clean,
        icon: validIcon,
        t: Date.now()
      }
      apps.push(rec)
      saveApps()
      // При установке нового приложения сразу кладём ярлык на рабочий стол (кроме автотестов и инкогнито).
      if (process.platform === 'win32' && !process.env.MASAKI_TEST_HEADLESS && !h.isIncognito()) {
        shortcut = createShortcut(rec).ok
      }
    }
    openAppWindow(rec)
    return { ok: true, shortcut }
  })
  ipcMain.handle('apps:open', (e, id: unknown) => {
    if (!fromUi(e) || typeof id !== 'string') return { ok: false, error: 'Приложение не найдено' }
    const rec = apps.find((a) => a.id === id)
    if (!rec) return { ok: false, error: 'Приложение не найдено' }
    openAppWindow(rec)
    return { ok: true }
  })
  ipcMain.on('apps:remove', (e, id: unknown) => {
    if (!fromUi(e) || typeof id !== 'string') return
    const rec = apps.find((a) => a.id === id)
    if (rec) {
      const opened = openWindows.get(rec.url)
      if (opened && !opened.isDestroyed()) opened.close()
      if (process.platform === 'win32') {
        try {
          fs.rmSync(shortcutPathFor(rec), { force: true })
        } catch {
          // ярлык могли уже убрать вручную
        }
        try {
          fs.rmSync(iconPathFor(rec.id), { force: true })
        } catch {
          // иконку не создавали
        }
      }
    }
    apps = apps.filter((a) => a.id !== id)
    saveApps()
  })
  ipcMain.handle('apps:shortcut', (e, id: unknown) => {
    if (!fromUi(e) || typeof id !== 'string') return { ok: false, error: 'Нет ярлыка' }
    const rec = apps.find((a) => a.id === id)
    return rec ? createShortcut(rec) : { ok: false, error: 'Приложение не найдено' }
  })

  ipcMain.handle('ph:list', (e) => (fromUi(e) ? handlers : []))
  ipcMain.on('ph:remove', (e, scheme: unknown, origin: unknown) => {
    if (!fromUi(e) || typeof scheme !== 'string' || typeof origin !== 'string') return
    handlers = handlers.filter((h) => !(h.scheme === scheme && h.origin === origin))
    saveHandlers()
  })
  // Регистрация от страницы: только главный фрейм https/localhost, не инкогнито, с подтверждением пользователя.
  ipcMain.handle('ph:register', (e, d: unknown) => {
    if (h.isIncognito()) return { ok: false, error: 'Недоступно в окне инкогнито' }
    const frame = e.senderFrame
    if (e.sender.getType() !== 'webview' || !frame || frame !== e.sender.mainFrame) {
      return { ok: false, error: 'Регистрация доступна только с основной страницы' }
    }
    const origin = frame.origin ?? ''
    if (!origin || !isSecureHandlerOrigin(origin)) return { ok: false, error: 'Только https-сайты' }
    const x = (d ?? {}) as { scheme?: unknown; url?: unknown; title?: unknown }
    if (typeof x.scheme !== 'string' || typeof x.url !== 'string') return { ok: false, error: 'Нужны scheme и url' }
    return registerHandler(e.sender, origin, x.scheme, x.url, typeof x.title === 'string' ? x.title : '')
  })
}

/** Не держим приложение открытым, когда все окна закрыты — это обычное поведение. */
export function flushApps(): void {
  if (hooks?.isIncognito()) return
  appsFile.flushSync()
  handlersFile.flushSync()
}
