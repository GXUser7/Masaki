import { ipcMain, type WebContents, type WebFrameMain } from 'electron'
import { randomUUID } from 'crypto'
import type { AutofillRequest } from '../shared/types'
import { isCardOriginAllowed } from './autofill'

interface FrameContext {
  /** Одноразовый nonce для проекции из iframe/top-frame (сгорает при первом form:project). */
  projectNonce: string | null
  /** Исходный nonce регистрации — нужен, чтобы form:clear снимал только свой контекст. */
  registeredNonce: string
  /** Приватный токен заполнения: никогда не попадает в main-world postMessage. */
  fillToken: string
  projected: boolean
  frame: WebFrameMain
  origin: string
  request: AutofillRequest
}

const contexts = new Map<number, FrameContext>()
const watched = new WeakSet<WebContents>()

const hasCardItem = (request: AutofillRequest): boolean =>
  Array.isArray(request.items) && request.items.some((it) => it && it.kind === 'card')

/** Токен относится к конкретному документу: навигация любого фрейма снимает старое предложение. */
export function formTarget(wc: WebContents, token: unknown): WebFrameMain | null {
  const c = contexts.get(wc.id)
  try {
    return c && c.projected && typeof token === 'string' && c.fillToken === token && !c.frame.detached && c.frame.origin === c.origin ? c.frame : null
  } catch { return null }
}

export function initFormFrames(): void {
  ipcMain.handle('form:register', (e, request: AutofillRequest) => {
    if (e.sender.getType() !== 'webview' || !e.senderFrame || !/^https?:/.test(e.senderFrame.origin)) return null
    if (!request || !Array.isArray(request.items) || !request.items.length || request.items.length > 64) return null
    if (hasCardItem(request) && !isCardOriginAllowed(e.senderFrame.origin)) return null
    const projectNonce = randomUUID()
    const fillToken = randomUUID()
    contexts.set(e.sender.id, {
      projectNonce,
      registeredNonce: projectNonce,
      fillToken,
      projected: false,
      frame: e.senderFrame,
      origin: e.senderFrame.origin,
      request
    })
    if (!watched.has(e.sender)) {
      watched.add(e.sender)
      e.sender.on('did-start-navigation', (event) => { if (!event.isSameDocument) contexts.delete(e.sender.id) })
      e.sender.once('destroyed', () => contexts.delete(e.sender.id))
    }
    return projectNonce
  })
  ipcMain.on('form:clear', (e, nonce?: unknown) => {
    if (e.sender.getType() !== 'webview' || !e.senderFrame) return
    const c = contexts.get(e.sender.id)
    if (!c) return
    if (typeof nonce === 'string' && nonce) {
      if (c.registeredNonce === nonce) contexts.delete(e.sender.id)
      return
    }
    if (e.senderFrame === e.sender.mainFrame || c.frame === e.senderFrame) contexts.delete(e.sender.id)
  })
  ipcMain.handle('form:project', (e, nonce: unknown, rect: AutofillRequest['rect'], dpr: number) => {
    if (e.sender.getType() !== 'webview' || e.senderFrame !== e.sender.mainFrame) return null
    const c = contexts.get(e.sender.id)
    if (!c || c.projected || typeof nonce !== 'string' || !c.projectNonce || c.projectNonce !== nonce) return null
    try {
      if (c.frame.detached || c.frame.origin !== c.origin) return null
    } catch { return null }
    if (hasCardItem(c.request) && !isCardOriginAllowed(c.origin)) return null
    if (!rect || ![rect.x, rect.y, rect.w, rect.h, dpr].every(Number.isFinite) || rect.w <= 0 || rect.h <= 0 || dpr <= 0) return null
    // Nonce одноразовый: повторная отправка из враждебного родительского окна не откроет меню.
    c.projected = true
    c.projectNonce = null
    return { ...c.request, rect, dpr, frameToken: c.fillToken }
  })
}
