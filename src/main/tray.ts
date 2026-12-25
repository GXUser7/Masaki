import { app, Menu, nativeImage, session, Tray, webContents, type BrowserWindow } from 'electron'
import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'
import { testHeadless } from './testMode'
import type { Command, MemorySummary, PowerMode, Settings } from '../shared/types'

interface TrayHooks {
  partition: string
  win: () => BrowserWindow | null
  settings: () => Settings
  isIncognito: () => boolean
  hasActiveDownloads: () => boolean
  hasAppWindows: () => boolean
  send: (c: Command) => void
  openIncognito: () => void
  prepareHibernate: () => void
  destroyMainWindow: () => void
  createMainWindow: () => void
}

let hooks: TrayHooks | null = null
let tray: Tray | null = null
let trayCreating = false
let trayIconCache: Electron.NativeImage | null = null
let quitting = false
let inTray = false
let hibernated = false
let creatingMainWindow = false
let trayGen = 0
let lastPowerMode: PowerMode = 'active'
let deepSleepTimer: NodeJS.Timeout | undefined
let hibernateTimer: NodeJS.Timeout | undefined
let uiReady = false
let readyFallbackTimer: NodeJS.Timeout | undefined
const pendingCommands: Command[] = []
const sleepAckWaiters = new Map<string, (count: number) => void>()

export function markQuitting(): void {
  quitting = true
}

export function isQuitting(): boolean {
  return quitting
}

export function isInTray(): boolean {
  return inTray
}

export function isHibernated(): boolean {
  return hibernated
}

export function isCreatingMainWindow(): boolean {
  return creatingMainWindow
}

export function setCreatingMainWindow(creating: boolean): void {
  creatingMainWindow = creating
}

export function resetUiReady(): void {
  uiReady = false
  clearTimeout(readyFallbackTimer)
  readyFallbackTimer = undefined
}

export function markUiReady(): void {
  clearTimeout(readyFallbackTimer)
  readyFallbackTimer = undefined
  uiReady = true
  if (!hooks) return
  const w = hooks.win()
  if (!w || w.isDestroyed()) return
  while (pendingCommands.length) {
    const cmd = pendingCommands.shift()!
    hooks.send(cmd)
  }
}

export function queueCommand(cmd: Command): void {
  const w = hooks?.win()
  if (w && !w.isDestroyed() && uiReady && hooks) {
    hooks.send(cmd)
    return
  }
  if (pendingCommands.length < 32) pendingCommands.push(cmd)
}

export function ackSleepTabs(reqId: string, count: number): void {
  const resolve = sleepAckWaiters.get(reqId)
  if (!resolve) return
  sleepAckWaiters.delete(reqId)
  resolve(Number.isFinite(count) && count >= 0 ? Math.floor(count) : 0)
}

function trayAllowed(): boolean {
  if (!hooks || hooks.isIncognito()) return false
  if (testHeadless && process.env.MASAKI_TEST_TRAY !== '1') return false
  return true
}

function liveWebviewCount(): number {
  return webContents.getAllWebContents().filter((w) => !w.isDestroyed() && w.getType() === 'webview').length
}

export function emitPowerMode(mode: PowerMode): void {
  if (lastPowerMode === mode) return
  lastPowerMode = mode
  const w = hooks?.win()
  if (w && !w.isDestroyed()) w.webContents.send('power-mode', mode)
}

export function getMemorySummary(): MemorySummary {
  const metrics = app.getAppMetrics()
  const w = hooks?.win()
  const uiPid = w && !w.isDestroyed() ? w.webContents.getOSProcessId() : -1
  let totalKb = 0
  let privateKb = 0
  let browserKb = 0
  let gpuKb = 0
  let uiKb = 0
  let tabsKb = 0
  for (const m of metrics) {
    const ws = m.memory?.workingSetSize ?? 0
    const priv = m.memory?.privateBytes ?? ws
    totalKb += ws
    privateKb += priv
    if (m.type === 'Browser') browserKb += priv
    else if (m.type === 'GPU') gpuKb += priv
    else if (m.type === 'Tab') {
      if (m.pid === uiPid) uiKb += priv
      else tabsKb += priv
    }
  }
  return {
    totalMb: Math.round(totalKb / 1024),
    privateMb: Math.round(privateKb / 1024),
    browserMb: Math.round(browserKb / 1024),
    gpuMb: Math.round(gpuKb / 1024),
    uiMb: Math.round(uiKb / 1024),
    tabsMb: Math.round(tabsKb / 1024),
    processes: metrics.length,
    liveWebviews: liveWebviewCount()
  }
}

async function clearChromiumCaches(): Promise<void> {
  if (!hooks) return
  const ses = session.fromPartition(hooks.partition)
  // Дисковый V8 bytecode cache (clearCodeCaches) намеренно не сносим: RAM он почти не освобождает,
  // а его очистка заставляет заново парсить и компилировать JS на каждом сайте и при старте UI.
  try {
    ses.flushStorageData()
  } catch {
    // flushStorageData необязателен
  }
}

export async function purgeMemoryNow(
  includeActive = false
): Promise<{ beforeMb: number; afterMb: number; unloaded: number; liveAfter: number }> {
  const before = getMemorySummary()
  const w = hooks?.win()
  let ackedCount: number | null = null
  if (w && !w.isDestroyed()) {
    const reqId = randomUUID()
    const fallbackMs = process.env.MASAKI_TRAY_SLEEP_MS
      ? Math.min(2000, Math.max(400, Number(process.env.MASAKI_TRAY_SLEEP_MS) || 800))
      : 4500
    ackedCount = await new Promise<number | null>((resolve) => {
      let done = false
      const finish = (val: number | null): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        sleepAckWaiters.delete(reqId)
        if (!w.isDestroyed()) w.removeListener('closed', onClosed)
        resolve(val)
      }
      const onClosed = (): void => finish(null)
      const timer = setTimeout(() => finish(null), fallbackMs)
      timer.unref()
      sleepAckWaiters.set(reqId, (count) => finish(count))
      w.once('closed', onClosed)
      hooks?.send({ type: 'sleep-tabs', includeActive, reqId })
    })
  }
  await clearChromiumCaches()
  await new Promise((r) => setTimeout(r, 150))
  const after = getMemorySummary()
  refreshTrayUi()
  const byDiff = Math.max(0, before.liveWebviews - after.liveWebviews)
  return {
    beforeMb: before.privateMb,
    afterMb: after.privateMb,
    unloaded: ackedCount !== null ? Math.max(ackedCount, byDiff) : byDiff,
    liveAfter: after.liveWebviews
  }
}

function buildTrayMenu(): Menu {
  return Menu.buildFromTemplate([
    inTray
      ? { label: 'Открыть Masaki', click: () => showFromTray() }
      : { label: 'Свернуть в трей', click: () => hideToTray() },
    {
      label: 'Новая вкладка',
      click: () => {
        if (!hooks?.win() || !uiReady) {
          queueCommand({ type: 'new-tab' })
          showFromTray()
        } else {
          showFromTray()
          hooks.send({ type: 'new-tab' })
        }
      }
    },
    {
      label: 'Новое окно инкогнито',
      click: () => hooks?.openIncognito()
    },
    { type: 'separator' },
    {
      label: 'Освободить память сейчас',
      click: () => {
        void purgeMemoryNow(inTray)
      }
    },
    { type: 'separator' },
    {
      label: 'Выход',
      click: () => {
        markQuitting()
        app.quit()
      }
    }
  ])
}

function refreshTrayUi(): void {
  if (!tray || tray.isDestroyed()) return
  tray.setContextMenu(buildTrayMenu())
  if (!inTray) {
    tray.setToolTip('Masaki')
  } else {
    const m = getMemorySummary()
    tray.setToolTip(hibernated ? `Masaki — глубокий сон · ${m.privateMb} МБ` : `Masaki — в трее · ${m.privateMb} МБ`)
  }
}

async function loadTrayIcon(): Promise<Electron.NativeImage> {
  if (trayIconCache && !trayIconCache.isEmpty()) return trayIconCache
  const devPath = path.join(__dirname, '../../build/icon.png')
  if (fs.existsSync(devPath)) {
    const img = nativeImage.createFromPath(devPath)
    if (!img.isEmpty()) {
      trayIconCache = img.resize({ width: 32, height: 32, quality: 'best' })
      return trayIconCache
    }
  }
  if (process.platform === 'win32') {
    const exeIcon = await app.getFileIcon(process.execPath, { size: 'normal' }).catch(() => nativeImage.createEmpty())
    if (!exeIcon.isEmpty()) {
      trayIconCache = exeIcon.resize({ width: 32, height: 32, quality: 'best' })
      return trayIconCache
    }
  }
  const rgba = Buffer.alloc(16 * 16 * 4)
  for (let y = 0; y < 16; y++) {
    for (let x = 0; x < 16; x++) {
      const dx = x - 7.5
      const dy = y - 7.5
      const idx = (y * 16 + x) * 4
      if (dx * dx + dy * dy <= 49) {
        rgba[idx] = 0x80
        rgba[idx + 1] = 0xd5
        rgba[idx + 2] = 0xb8
        rgba[idx + 3] = 0xff
      }
    }
  }
  trayIconCache = nativeImage.createFromBuffer(rgba, { width: 16, height: 16 })
  return trayIconCache
}

export function initTray(h: TrayHooks): void {
  hooks = h
}

export function syncTrayEnabled(enabled: boolean, force = false): void {
  if (!hooks) return
  if ((!enabled && !force) || !trayAllowed()) {
    trayGen++
    if (inTray) showFromTray()
    destroyTray()
    return
  }
  if (tray || trayCreating) return
  trayCreating = true
  const gen = trayGen
  void loadTrayIcon()
    .then((icon) => {
      trayCreating = false
      // Проверяем актуальное состояние после асинхронной загрузки иконки: если окно уже развернули
      // при выключенном trayEnabled, лишний значок в трее не создаём.
      if (gen !== trayGen || !hooks || (!hooks.settings().trayEnabled && !inTray) || !trayAllowed() || quitting || tray) return
      tray = new Tray(icon)
      tray.setToolTip('Masaki')
      tray.setContextMenu(buildTrayMenu())
      tray.on('click', () => showFromTray())
      tray.on('right-click', () => refreshTrayUi())
      refreshTrayUi()
    })
    .catch(() => {
      trayCreating = false
    })
}

function clearTimers(): void {
  clearTimeout(deepSleepTimer)
  deepSleepTimer = undefined
  clearTimeout(hibernateTimer)
  hibernateTimer = undefined
}

/**
 * Стадия 2 глубокого сна в трее: если ни одна вкладка не играет музыку, не держит звонок/загрузку
 * и не содержит несохранённую форму (0 живых webview), безопасно сохраняем сессию/историю/скролл
 * и выгружаем само окно UI — исчезает целый процесс рендерера UI и его GPU-поверхности.
 */
function tryHibernateWindow(expectedGen: number): void {
  if (expectedGen !== trayGen || !inTray || quitting || !hooks) return
  if (!hooks.settings().trayDeepSleep) return
  if (liveWebviewCount() > 0 || hooks.hasActiveDownloads() || hooks.hasAppWindows()) return
  const w = hooks.win()
  if (!w || w.isDestroyed()) return
  hibernated = true
  resetUiReady()
  hooks.prepareHibernate()
  hooks.destroyMainWindow()
  void clearChromiumCaches().then(() => {
    setTimeout(() => refreshTrayUi(), 500).unref()
  })
}

export function hideToTray(): void {
  if (!hooks) return
  const w = hooks.win()
  if (!w || w.isDestroyed()) return
  const gen = ++trayGen
  inTray = true
  hibernated = false
  if (!tray && trayAllowed()) syncTrayEnabled(true, true)
  emitPowerMode('tray')
  w.hide()
  refreshTrayUi()

  clearTimers()
  const isTestTiming = !!process.env.MASAKI_TRAY_SLEEP_MS
  const stage1Ms = isTestTiming ? Math.max(50, Number(process.env.MASAKI_TRAY_SLEEP_MS) || 300) : 3_000
  // 5 минут перед полной выгрузкой окна UI, чтобы короткое сворачивание в трей возвращалось мгновенно.
  const stage2GapMs = isTestTiming ? 250 : 300_000

  deepSleepTimer = setTimeout(() => {
    if (gen !== trayGen || !inTray || !hooks) return
    const cur = hooks.win()
    if (!cur || cur.isDestroyed()) return
    if (hooks.settings().trayDeepSleep) {
      void purgeMemoryNow(true).then(() => {
        if (gen !== trayGen || !inTray || quitting) return
        hibernateTimer = setTimeout(() => tryHibernateWindow(gen), stage2GapMs)
        hibernateTimer.unref()
      })
    } else {
      void clearChromiumCaches().then(() => refreshTrayUi())
    }
  }, stage1Ms)
  deepSleepTimer.unref()
}

export function clearTrayState(): void {
  trayGen++
  clearTimers()
  inTray = false
  hibernated = false
  lastPowerMode = 'active'
  refreshTrayUi()
}

export function onMainWindowReady(): void {
  lastPowerMode = 'active'
  if (uiReady) {
    markUiReady()
    return
  }
  // Ждём явного IPC 'ui:ready' после завершения boot(); резервный таймер на случай, если UI не успел послать сигнал.
  clearTimeout(readyFallbackTimer)
  readyFallbackTimer = setTimeout(() => markUiReady(), 2500)
  readyFallbackTimer.unref()
}

export function showFromTray(): void {
  trayGen++
  clearTimers()
  const wasInTray = inTray
  inTray = false
  hibernated = false
  const w = hooks?.win()
  if (w && !w.isDestroyed()) {
    emitPowerMode('active')
    if (w.isMinimized()) w.restore()
    if (!testHeadless) {
      if (process.env.MASAKI_TEST_INACTIVE) w.showInactive()
      else {
        w.show()
        w.focus()
      }
    }
  } else if (hooks && !quitting) {
    lastPowerMode = 'active'
    if (!creatingMainWindow) {
      creatingMainWindow = true
      hooks.createMainWindow()
    }
  }
  if (wasInTray) {
    if (hooks && !hooks.settings().trayEnabled) destroyTray()
    else refreshTrayUi()
  }
}

export function destroyTray(): void {
  trayGen++
  clearTimers()
  clearTimeout(readyFallbackTimer)
  readyFallbackTimer = undefined
  if (tray && !tray.isDestroyed()) tray.destroy()
  tray = null
}
