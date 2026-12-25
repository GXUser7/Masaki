import { BrowserWindow, ipcMain, type WebContents } from 'electron'

/**
 * Страховка от бага Chromium/Electron на Windows: при неудачном HTML5 drag-and-drop
 * (например, перенос выделенного текста из палитры в пустое место или за край окна)
 * системный DoDragDrop завершается, но в Blink не доходит DragSourceSystemDragEnded.
 * Из-за этого флаг doing_drag_and_drop_ в WebFrameWidgetImpl навсегда остаётся true,
 * и рендерер молча отбрасывает все клики и нажатия клавиш (kHandledSuppressed).
 *
 * Отслеживаем начавшиеся доверенные HTML5-переносы и, если окно уже снова получает
 * ввод (WM_SETCURSOR / WM_LBUTTONUP / WM_KEYDOWN / focus / before-input-event), а
 * dragend так и не пришёл, сбрасываем зависшее состояние через CDP Input.dispatchDragEvent(dragCancel).
 */

interface ActiveDrag {
  wc: WebContents
  startedAt: number
  timer?: NodeJS.Timeout
  fireAt?: number
  recovering: boolean
}

const MIN_DRAG_AGE_MS = 100
const SETTLE_DELAY_MS = 60
const FOCUS_DELAY_MS = 80
const MOUSEMOVE_PRESSED_AGE_MS = 180
const SEND_TIMEOUT_MS = 1500
const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])

const WM_SETCURSOR = 0x0020
const WM_MOUSEACTIVATE = 0x0021
const WM_KEYDOWN = 0x0100
const WM_MOUSEMOVE = 0x0200
const WM_LBUTTONDOWN = 0x0201
const WM_LBUTTONUP = 0x0202
const WM_RBUTTONDOWN = 0x0204
const WM_CAPTURECHANGED = 0x0215

const activeDrags = new Map<number, ActiveDrag>()
const watchedContents = new WeakSet<WebContents>()
const watchedWindows = new WeakSet<BrowserWindow>()

function readPtr(buf: Buffer | undefined): bigint {
  if (!buf || buf.length === 0) return 0n
  if (buf.length >= 8) return buf.readBigUInt64LE(0)
  if (buf.length >= 4) return BigInt(buf.readUInt32LE(0))
  return 0n
}

function readU32(buf: Buffer | undefined): number {
  if (!buf || buf.length < 4) return 0
  return buf.readUInt32LE(0)
}

function clearDrag(wcId: number): void {
  const entry = activeDrags.get(wcId)
  if (!entry) return
  if (entry.timer) clearTimeout(entry.timer)
  activeDrags.delete(wcId)
}

async function recoverDrag(wcId: number): Promise<void> {
  const entry = activeDrags.get(wcId)
  if (!entry || entry.recovering) return
  if (entry.wc.isDestroyed()) {
    clearDrag(wcId)
    return
  }
  if (entry.timer) {
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.fireAt = undefined
  }
  entry.recovering = true
  const wc = entry.wc
  const owned = !wc.debugger.isAttached()
  try {
    if (owned) wc.debugger.attach('1.3')
    let timeoutId: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        wc.debugger.sendCommand('Input.dispatchDragEvent', {
          type: 'dragCancel',
          x: 0,
          y: 0,
          data: { items: [], dragOperationsMask: 0 }
        }),
        new Promise<never>((_resolve, reject) => {
          timeoutId = setTimeout(() => reject(new Error('dndGuard sendCommand timeout')), SEND_TIMEOUT_MS)
          timeoutId.unref()
        })
      ])
    } finally {
      if (timeoutId) clearTimeout(timeoutId)
    }
  } catch {
    // Отладчик может быть недоступен, гость завис или окно закрывается — не прерываем работу браузера.
  } finally {
    if (owned && !wc.isDestroyed() && wc.debugger.isAttached()) {
      try {
        wc.debugger.detach()
      } catch {
        // окно уже уничтожено
      }
    }
    // Снимаем запись, только если за время ожидания не начался новый перенос.
    if (activeDrags.get(wcId) === entry) clearDrag(wcId)
  }
}

function scheduleRecovery(entry: ActiveDrag, delayMs: number): void {
  if (entry.recovering || entry.wc.isDestroyed()) return
  const now = Date.now()
  const wait = Math.max(delayMs, MIN_DRAG_AGE_MS - (now - entry.startedAt))
  const targetAt = now + wait
  if (entry.timer && entry.fireAt !== undefined && entry.fireAt <= targetAt) return
  if (entry.timer) clearTimeout(entry.timer)
  entry.fireAt = targetAt
  entry.timer = setTimeout(() => {
    entry.timer = undefined
    entry.fireAt = undefined
    void recoverDrag(entry.wc.id)
  }, wait)
  entry.timer.unref()
}

function scheduleWindowDrags(win: BrowserWindow, delayMs: number, minAgeMs = 0): void {
  if (win.isDestroyed()) return
  const host = win.webContents
  const now = Date.now()
  for (const entry of activeDrags.values()) {
    if (entry.wc.isDestroyed()) continue
    if (entry.wc !== host && entry.wc.hostWebContents !== host) continue
    if (minAgeMs > 0 && now - entry.startedAt < minAgeMs) continue
    scheduleRecovery(entry, delayMs)
  }
}

function markDragStart(wc: WebContents): void {
  if (wc.isDestroyed()) return
  watchDndContents(wc)
  clearDrag(wc.id)
  activeDrags.set(wc.id, { wc, startedAt: Date.now(), recovering: false })
}

export function watchDndContents(wc: WebContents): void {
  if (watchedContents.has(wc) || wc.isDestroyed()) return
  watchedContents.add(wc)

  const wcId = wc.id
  wc.on('before-input-event', (_e, input) => {
    // Зажатые модификаторы (Ctrl/Shift/Alt/Meta) используются во время штатного drag-and-drop (копировать/переместить).
    if (input.type !== 'keyDown' || MODIFIER_KEYS.has(input.key)) return
    const own = activeDrags.get(wcId)
    if (own) scheduleRecovery(own, 0)
    const host = !wc.isDestroyed() && wc.hostWebContents ? activeDrags.get(wc.hostWebContents.id) : undefined
    if (host) scheduleRecovery(host, 0)
  })

  wc.on('did-start-navigation', (_e, _url, isInPlace, isMainFrame) => {
    if (isMainFrame && !isInPlace) clearDrag(wcId)
  })
  wc.on('render-process-gone', () => clearDrag(wcId))
  wc.once('destroyed', () => clearDrag(wcId))
}

export function watchDndWindow(win: BrowserWindow): void {
  if (watchedWindows.has(win) || win.isDestroyed()) return
  watchedWindows.add(win)
  watchDndContents(win.webContents)

  win.on('focus', () => scheduleWindowDrags(win, FOCUS_DELAY_MS))
  win.once('closed', () => {
    for (const [id, entry] of activeDrags) {
      if (entry.wc.isDestroyed()) clearDrag(id)
    }
  })

  if (process.platform !== 'win32') return

  const hook = (msg: number, fn: (wParam: Buffer, lParam: Buffer) => void): void => {
    try {
      win.hookWindowMessage(msg, fn)
    } catch {
      // В редких средах без HWND (offscreen-окно автотестов) хук недоступен — остаются focus и before-input-event.
    }
  }

  // Во время активного Win32 DoDragDrop окно не получает WM_SETCURSOR; появление сообщения
  // при возврате мыши в окно означает, что системный перенос уже завершён.
  hook(WM_SETCURSOR, (_wParam, lParam) => {
    const l = readU32(lParam)
    const hitTest = l & 0xffff
    const mouseMsg = (l >>> 16) & 0xffff
    if (hitTest !== 0 && (mouseMsg === WM_MOUSEMOVE || mouseMsg === WM_LBUTTONDOWN || mouseMsg === WM_RBUTTONDOWN)) {
      scheduleWindowDrags(win, SETTLE_DELAY_MS)
    }
  })

  hook(WM_LBUTTONUP, () => scheduleWindowDrags(win, SETTLE_DELAY_MS))
  hook(WM_LBUTTONDOWN, () => scheduleWindowDrags(win, 0))
  hook(WM_RBUTTONDOWN, () => scheduleWindowDrags(win, 0))
  hook(WM_KEYDOWN, () => scheduleWindowDrags(win, 0))
  hook(WM_MOUSEACTIVATE, () => scheduleWindowDrags(win, SETTLE_DELAY_MS))

  // Передача захвата в OLE-окно DoDragDrop приходит с ненулевым lParam (HWND), а сброс захвата — с 0.
  hook(WM_CAPTURECHANGED, (_wParam, lParam) => {
    if (readPtr(lParam) === 0n) scheduleWindowDrags(win, SETTLE_DELAY_MS)
  })

  // Движение мыши без зажатых кнопок (или повторная попытка после паузы) возможно только вне DoDragDrop.
  hook(WM_MOUSEMOVE, (wParam) => {
    const buttons = readU32(wParam) & 0x0013
    if (buttons === 0) scheduleWindowDrags(win, SETTLE_DELAY_MS)
    else scheduleWindowDrags(win, SETTLE_DELAY_MS, MOUSEMOVE_PRESSED_AGE_MS)
  })
}

export function initDndGuard(isAllowed: (sender: WebContents) => boolean): void {
  ipcMain.on('dnd:start', (e) => {
    if (isAllowed(e.sender)) markDragStart(e.sender)
  })
  ipcMain.on('dnd:end', (e) => {
    if (isAllowed(e.sender)) clearDrag(e.sender.id)
  })
}
