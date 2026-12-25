// Доступ к устройству и вход по паролю — то, что в Chrome рисует сам браузер, а в Masaki спрашивает
// интерфейс стеклянным окном: демонстрация экрана (getDisplayMedia), выбор USB/HID/Serial/Bluetooth
// устройства и HTTP/прокси-аутентификация. Права «usb/hid/serial/bluetooth/display-capture» выдаём
// без вопросов — сам выбор устройства и есть подтверждение, а лишний вопрос только мешает.

import { app, desktopCapturer, ipcMain, screen, session, webContents, type Session, type WebContents } from 'electron'
import { randomUUID } from 'crypto'
import type { AuthAsk, DeviceAsk, DisplayAsk, DisplaySource } from '../shared/types'

interface Hooks {
  ui(channel: string, payload?: unknown): void
  /** Основное окно интерфейса — владелец запросов от top-level popup-окон (без hostWebContents). */
  defaultUi?(): WebContents | null
  /** Вопросы имеют смысл только когда окно есть; без него сразу отвечаем отказом. */
  hasWindow(): boolean
  /** В трее окно скрыто — не держим зависших промптов. */
  isInTray?(): boolean
  isUi(sender: WebContents): boolean
}

interface DisplayEntry {
  origin: string
  audio: boolean
  wcId?: number
  ownerUi: WebContents | null
  sources: DisplaySource[]
  done: (video: { id: string; name: string } | null) => void
  detach: () => void
}

interface DeviceEntry {
  ask: DeviceAsk
  ownerUi: WebContents | null
  callback: (deviceId: string) => void
  settled: boolean
  detach: () => void
}

interface AuthEntry {
  meta: { host: string; realm: string; proxy: boolean; wcId?: number }
  ownerUi: WebContents | null
  done: (username?: string, password?: string) => void
  detach: () => void
}

let hooks: Hooks

const displayAsks = new Map<string, DisplayEntry>()
const deviceAsks = new Map<string, DeviceEntry>()
const bluetoothByWc = new Map<number, string>()
const authAsks = new Map<string, AuthEntry>()
let displayGen = 0
const ownerGens = new WeakMap<WebContents, number>()

const getOwnerGen = (owner: WebContents): number => ownerGens.get(owner) ?? 0
const bumpOwnerGen = (owner?: WebContents): void => {
  if (!owner) {
    displayGen++
    return
  }
  ownerGens.set(owner, getOwnerGen(owner) + 1)
}

const inTrayNow = (): boolean => !!hooks.isInTray?.()
const isGone = (wc?: WebContents | null): boolean => !!wc && typeof wc.isDestroyed === 'function' && wc.isDestroyed()

function resolveOwnerUi(wc?: WebContents | null): WebContents | null {
  if (wc && !isGone(wc) && wc.hostWebContents && hooks.isUi(wc.hostWebContents) && !isGone(wc.hostWebContents)) {
    return wc.hostWebContents
  }
  const def = hooks.defaultUi?.() ?? null
  return def && !isGone(def) ? def : null
}

function sendOwner(ownerUi: WebContents | null, channel: string, payload?: unknown): void {
  if (ownerUi) {
    if (!isGone(ownerUi)) ownerUi.send(channel, payload)
    return
  }
  hooks.ui(channel, payload)
}

function watchGuest(wc: WebContents | null | undefined, onGone: () => void): () => void {
  if (!wc || isGone(wc) || typeof wc.once !== 'function') return () => {}
  const onNav = (_e: Electron.Event, _url: string, isInPlace: boolean, isMainFrame: boolean): void => {
    if (isMainFrame && !isInPlace) onGone()
  }
  wc.once('destroyed', onGone)
  wc.on('render-process-gone', onGone)
  wc.on('did-start-navigation', onNav)
  return () => {
    if (isGone(wc)) return
    wc.removeListener('destroyed', onGone)
    wc.removeListener('render-process-gone', onGone)
    wc.removeListener('did-start-navigation', onNav)
  }
}

const displayList = (): (DisplayAsk & { _owner: WebContents | null })[] =>
  [...displayAsks.entries()].map(([id, a]) => ({ id, origin: a.origin, audio: a.audio, wcId: a.wcId, sources: a.sources, _owner: a.ownerUi }))
const deviceList = (): (DeviceAsk & { _owner: WebContents | null })[] =>
  [...deviceAsks.values()].map((a) => ({ ...a.ask, _owner: a.ownerUi }))
const authList = (): (AuthAsk & { _owner: WebContents | null })[] =>
  [...authAsks.entries()].map(([id, a]) => ({ id, ...a.meta, _owner: a.ownerUi }))

function cancelDisplay(id: string, emitDismiss: boolean): void {
  const a = displayAsks.get(id)
  if (!a) return
  displayAsks.delete(id)
  a.detach()
  if (emitDismiss) sendOwner(a.ownerUi, 'display-dismiss', id)
  a.done(null)
}

function cancelDevice(id: string, emitDismiss: boolean): void {
  const a = deviceAsks.get(id)
  if (!a) return
  deviceAsks.delete(id)
  if (a.ask.kind === 'bluetooth' && a.ask.wcId !== undefined && bluetoothByWc.get(a.ask.wcId) === id) {
    bluetoothByWc.delete(a.ask.wcId)
  }
  a.detach()
  if (emitDismiss) sendOwner(a.ownerUi, 'device-dismiss', id)
  if (!a.settled) {
    a.settled = true
    a.callback('')
  }
}

function cancelAuth(id: string, emitDismiss: boolean): void {
  const a = authAsks.get(id)
  if (!a) return
  authAsks.delete(id)
  a.detach()
  if (emitDismiss) sendOwner(a.ownerUi, 'auth-dismiss', id)
  a.done()
}

function askDisplay(
  origin: string,
  audio: boolean,
  sources: DisplaySource[],
  done: (video: { id: string; name: string } | null) => void,
  wc?: WebContents | null,
  ownerUi?: WebContents | null
): void {
  const owner = ownerUi !== undefined ? ownerUi : resolveOwnerUi(wc)
  if ((owner && isGone(owner)) || inTrayNow() || !hooks.hasWindow()) return done(null)
  const id = 'd' + randomUUID()
  let settled = false
  const safeDone = (video: { id: string; name: string } | null): void => {
    if (settled) return
    settled = true
    done(video)
  }
  const detach = watchGuest(wc, () => cancelDisplay(id, true))
  const wcId = wc && !isGone(wc) ? wc.id : undefined
  displayAsks.set(id, { origin, audio, wcId, ownerUi: owner, sources, done: safeDone, detach })
  sendOwner(owner, 'display-ask', { id, origin, audio, wcId, sources })
}

function askDevice(
  kind: DeviceAsk['kind'],
  label: string,
  origin: string,
  devices: { id: string; name: string }[],
  callback: (deviceId: string) => void,
  wc?: WebContents | null
): void {
  if (inTrayNow() || !hooks.hasWindow()) return callback('')
  const owner = resolveOwnerUi(wc)
  if (owner && isGone(owner)) return callback('')
  const wcId = wc && !isGone(wc) ? wc.id : undefined

  if (kind === 'bluetooth' && wcId !== undefined) {
    const existingId = bluetoothByWc.get(wcId)
    const existing = existingId ? deviceAsks.get(existingId) : undefined
    if (existing && !existing.settled) {
      // Обновляем единое окно Bluetooth-скана на месте, заменяя callback новым тиком Chromium.
      existing.ask = { ...existing.ask, origin, devices }
      existing.callback = callback
      sendOwner(existing.ownerUi, 'device-ask', existing.ask)
      return
    }
  } else if (!devices.length) {
    // Для USB/HID/Serial пустой список — спрашивать не о чем: отказ сразу.
    return callback('')
  }

  const id = 'v' + randomUUID()
  const ask: DeviceAsk = { id, kind, label, origin, devices, wcId }
  const detach = watchGuest(wc, () => cancelDevice(id, true))
  deviceAsks.set(id, { ask, ownerUi: owner, callback, settled: false, detach })
  if (kind === 'bluetooth' && wcId !== undefined) bluetoothByWc.set(wcId, id)
  sendOwner(owner, 'device-ask', ask)
}

export function answerDisplay(id: string, sourceId: string | null): void {
  const a = displayAsks.get(id)
  if (!a) return
  displayAsks.delete(id)
  a.detach()
  const src = sourceId ? a.sources.find((s) => s.id === sourceId) : null
  a.done(src ? { id: src.id, name: src.name } : null)
}

export function answerDevice(id: string, deviceId?: string): void {
  const a = deviceAsks.get(id)
  if (!a) return
  deviceAsks.delete(id)
  if (a.ask.kind === 'bluetooth' && a.ask.wcId !== undefined && bluetoothByWc.get(a.ask.wcId) === id) {
    bluetoothByWc.delete(a.ask.wcId)
  }
  a.detach()
  if (!a.settled) {
    a.settled = true
    a.callback(deviceId ?? '')
  }
}

export function answerAuth(id: string, username?: string, password?: string): void {
  const a = authAsks.get(id)
  if (!a) return
  authAsks.delete(id)
  a.detach()
  a.done(username, password)
}

/** Интерфейс перезагрузился или упал: снимаем только вопросы этого окна, чтобы не ломать соседние PWA-окна. */
export function dropDevicePending(ownerWc?: WebContents): void {
  bumpOwnerGen(ownerWc)
  for (const [id, a] of [...displayAsks.entries()]) {
    if (!ownerWc || a.ownerUi === ownerWc) cancelDisplay(id, true)
  }
  for (const [id, a] of [...deviceAsks.entries()]) {
    if (!ownerWc || a.ownerUi === ownerWc) cancelDevice(id, true)
  }
  for (const [id, a] of [...authAsks.entries()]) {
    if (!ownerWc || a.ownerUi === ownerWc) cancelAuth(id, true)
  }
}

export function initDevices(partition: string, h: Hooks): void {
  hooks = h
  const ses: Session = session.fromPartition(partition)

  // Демонстрация экрана: источники собираем заранее — снимок привязан к конкретному запросу.
  ses.setDisplayMediaRequestHandler((request, callback) => {
    if (!hooks.hasWindow() || inTrayNow()) return callback(null)
    const reqWc = request.frame ? webContents.fromFrame(request.frame) : undefined
    const owner = resolveOwnerUi(reqWc)
    if (owner && isGone(owner)) return callback(null)
    const gen = displayGen
    const oGen = owner ? getOwnerGen(owner) : 0
    desktopCapturer
      .getSources({ types: ['screen', 'window'], thumbnailSize: { width: 320, height: 180 }, fetchWindowIcons: true })
      .then((sources) => {
        if (
          gen !== displayGen ||
          (owner && (oGen !== getOwnerGen(owner) || isGone(owner))) ||
          !hooks.hasWindow() ||
          inTrayNow() ||
          (reqWc && isGone(reqWc))
        ) {
          return callback(null)
        }
        const displays = screen.getAllDisplays()
        const primary = screen.getPrimaryDisplay().id
        let screenIndex = 0
        const askSources: DisplaySource[] = sources.map((s) => {
          const isScreen = s.id.startsWith('screen:')
          if (isScreen) screenIndex++
          const display = isScreen ? displays.find((d) => String(d.id) === s.display_id) : undefined
          // display_id связывает снимок с монитором; порядковый номер из id источника этого не гарантирует.
          const number = display ? displays.indexOf(display) + 1 : screenIndex
          const detail = display
            ? [display.label, display.id === primary ? 'Основной' : '', `${Math.round(display.bounds.width * display.scaleFactor)} × ${Math.round(display.bounds.height * display.scaleFactor)}`].filter(Boolean).join(' · ')
            : isScreen ? 'Весь экран' : 'Окно приложения'
          return {
            id: s.id,
            name: isScreen ? `Экран ${number}` : s.name || 'Окно без названия',
            detail,
            icon: !isScreen && s.appIcon && !s.appIcon.isEmpty() ? s.appIcon.resize({ width: 24, height: 24 }).toDataURL() : undefined,
            thumb: s.thumbnail.isEmpty() ? '' : s.thumbnail.toDataURL(),
            screen: isScreen
          }
        })
        askDisplay(
          request.securityOrigin,
          request.audioRequested,
          askSources,
          (video) =>
            // Звук системы (loopback) умеет только Windows; на Mac демонстрация пойдёт без звука.
            callback(video ? { video, audio: request.audioRequested && process.platform === 'win32' ? 'loopback' : undefined } : null),
          reqWc,
          owner
        )
      })
      .catch(() => callback(null))
  })

  const hostOf = (frame: Electron.WebFrameMain | null | undefined): string => {
    try {
      return new URL(frame?.origin ?? '').host
    } catch {
      return ''
    }
  }
  const hostOfContents = (wc: WebContents | undefined): string => {
    try {
      return new URL(wc?.getURL() ?? '').host
    } catch {
      return ''
    }
  }
  ses.on('select-usb-device', (event, details, callback) => {
    event.preventDefault()
    const wc = details.frame ? webContents.fromFrame(details.frame) : undefined
    askDevice('usb', 'USB-устройства', hostOf(details.frame), details.deviceList.map((d) => ({ id: d.deviceId, name: d.productName || 'USB-устройство' })), callback, wc)
  })
  ses.on('select-hid-device', (event, details, callback) => {
    event.preventDefault()
    const wc = details.frame ? webContents.fromFrame(details.frame) : undefined
    askDevice('hid', 'HID-устройства', hostOf(details.frame), details.deviceList.map((d) => ({ id: d.deviceId, name: d.name || 'HID-устройство' })), callback, wc)
  })
  ses.on('select-serial-port', (event, portList, wc, callback) => {
    event.preventDefault()
    askDevice('serial', 'Последовательные порты', hostOfContents(wc), portList.map((p) => ({ id: p.portId, name: p.displayName || p.portName || 'Порт' })), (id) => callback(id), wc)
  })
  // Bluetooth спрашивает само содержимое, а не сессия: фильтруем строго по нашей сессии.
  app.on('web-contents-created', (_e, contents) => {
    if (contents.session !== ses) return
    contents.on('select-bluetooth-device', (event, devices, callback) => {
      event.preventDefault()
      askDevice('bluetooth', 'Bluetooth-устройства', hostOfContents(contents), devices.map((d) => ({ id: d.deviceId, name: d.deviceName || 'Устройство' })), (id) => callback(id), contents)
    })
  })

  // HTTP Basic/Digest/NTLM и прокси: вместо молчаливого отказа — окно логина, как у браузеров.
  app.on('login', (event, wc, _details, authInfo, callback) => {
    // Без хоста (внутренние запросы) или не наша сессия — не спрашиваем.
    if (!authInfo.host || (wc && wc.session && wc.session !== ses)) return
    if (!hooks.hasWindow() || inTrayNow()) return
    const owner = resolveOwnerUi(wc)
    if (owner && isGone(owner)) return
    const meta = { host: authInfo.host + (authInfo.port ? ':' + authInfo.port : ''), realm: authInfo.realm ?? '', proxy: authInfo.isProxy, wcId: wc?.id }
    // Сайт с авторетраем может стучаться много раз в секунду: пока пользователь не ответил,
    // повторные 401 того же realm молча отклоняем — иначе окна входа плодились бы бесконечно.
    for (const a of [...authAsks.values()]) if (a.meta.host === meta.host && a.meta.realm === meta.realm && a.meta.wcId === meta.wcId) return
    event.preventDefault()
    const id = 'a' + randomUUID()
    let settled = false
    const safeDone = (username?: string, password?: string): void => {
      if (settled) return
      settled = true
      callback(username, password)
    }
    const detach = watchGuest(wc, () => cancelAuth(id, true))
    authAsks.set(id, { meta, ownerUi: owner, done: safeDone, detach })
    sendOwner(owner, 'auth-ask', { id, ...meta })
  })

  const isMainFrameSender = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent): boolean =>
    hooks.isUi(e.sender) && (e.senderFrame === undefined || e.senderFrame === e.sender.mainFrame)
  const owns = (e: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent, ownerUi: WebContents | null | undefined): boolean =>
    isMainFrameSender(e) && (!ownerUi || ownerUi === e.sender || isGone(ownerUi))

  ipcMain.handle('devices:asks', (e) => {
    if (!isMainFrameSender(e)) return { display: [], device: [], auth: [] }
    return {
      display: displayList()
        .filter((a) => !a._owner || a._owner === e.sender)
        .map(({ _owner: _, ...rest }) => rest),
      device: deviceList()
        .filter((a) => !a._owner || a._owner === e.sender)
        .map(({ _owner: _, ...rest }) => rest),
      auth: authList()
        .filter((a) => !a._owner || a._owner === e.sender)
        .map(({ _owner: _, ...rest }) => rest)
    }
  })
  ipcMain.on('display:answer', (e, id: unknown, sourceId: unknown) => {
    if (typeof id === 'string' && owns(e, displayAsks.get(id)?.ownerUi)) answerDisplay(id, typeof sourceId === 'string' ? sourceId : null)
  })
  ipcMain.on('device:answer', (e, id: unknown, deviceId: unknown) => {
    if (typeof id === 'string' && owns(e, deviceAsks.get(id)?.ownerUi)) answerDevice(id, typeof deviceId === 'string' ? deviceId : undefined)
  })
  ipcMain.on('auth:answer', (e, id: unknown, username: unknown, password: unknown) => {
    if (typeof id === 'string' && owns(e, authAsks.get(id)?.ownerUi)) {
      answerAuth(id, typeof username === 'string' ? username : undefined, typeof password === 'string' ? password : undefined)
    }
  })
}
