import { app, shell, type WebContents } from 'electron'
import { randomUUID } from 'crypto'
import type { PermissionPrompt } from '../shared/types'
import { webHandlerFor } from './apps'

// Эти адреса принадлежат браузеру: передавать их обработчику Windows нельзя.
const INTERNAL = new Set(['http:', 'https:', 'file:', 'about:', 'data:', 'blob:', 'javascript:', 'masaki:', 'frost:', 'chrome:', 'chrome-extension:', 'devtools:', 'crx:', 'view-source:', 'ws:', 'wss:'])
const BLOCKED = new Set([
  'shell:', 'cmd:', 'powershell:', 'ms-msdt:', 'search-ms:', 'ms-search:',
  'ms-officecmd:', 'ms-word:', 'ms-excel:', 'ms-powerpoint:',
  'ms-appinstaller:', 'ms-windows-store:', 'ms-settings:', 'ms-cxh:',
  'search:', 'mhtml:', 'hcp:', 'smb:', 'ldap:', 'ftp:'
])
type Pending = {
  wc: WebContents
  ownerWc: WebContents | null
  frame: Electron.WebFrameMain | null
  url: string
  origin: string
  close(): void
}
const pending = new Map<string, Pending>()
let notify: (channel: string, payload: unknown) => void
let openWebHandler: ((url: string) => void) | undefined

export function initExternalProtocols(ui: typeof notify, openUrl?: (url: string) => void): void {
  notify = ui
  openWebHandler = openUrl
}

function normalizedScheme(raw: string): string | null {
  const trimmed = raw.replace(/^[\u0000-\u0020\u007f]+/, '')
  const m = /^([a-z][a-z\d.+-]*):/i.exec(trimmed)
  return m ? m[1].toLowerCase() + ':' : null
}

/** Только прикладные URI. Ни файлы, ни код, ни адреса с управляющими символами не идут в ОС. */
export function externalScheme(url: string): string | null {
  if (typeof url !== 'string' || url.length > 8192 || /[\u0000-\u0020\u007f]/.test(url)) return null
  try {
    const scheme = new URL(url).protocol.toLowerCase()
    return INTERNAL.has(scheme) || BLOCKED.has(scheme) ? null : scheme
  } catch {
    return null
  }
}

/** Снимаем зависшие запросы при перезагрузке/краше окна интерфейса. */
export function dropExternalPending(ownerWc?: WebContents): void {
  for (const p of [...pending.values()]) {
    if (!ownerWc || p.ownerWc === ownerWc) p.close()
  }
}

/** Перехват ссылки/редиректа: запрос остаётся у исходной страницы, пустую вкладку не создаём. */
export function requestExternal(wc: WebContents, url: string, frame?: Electron.WebFrameMain | null): boolean {
  const rawScheme = typeof url === 'string' ? normalizedScheme(url) : null
  if (rawScheme && BLOCKED.has(rawScheme)) return true
  const scheme = externalScheme(url)
  if (!scheme) {
    // Обфусцированный пробелами/управляющими символами внешний протокол тоже блокируем.
    return !!rawScheme && !INTERNAL.has(rawScheme)
  }
  // Ссылку на схему, чей обработчик зарегистрировал сайт, открывает сам сайт (шаблон с %s) —
  // мимо вопроса «открыть приложение?»: это веб-обработчик, а не программа Windows.
  const handler = webHandlerFor(url)
  if (handler) {
    if (openWebHandler) openWebHandler(handler)
    else notify?.('command', { type: 'open-url', url: handler })
    return true
  }
  if (!notify || wc.isDestroyed()) return true
  const srcFrame = frame && !frame.detached ? frame : null
  const origin = srcFrame && srcFrame.origin && srcFrame.origin !== 'null' ? srcFrame.origin : wc.mainFrame.origin
  if (!/^(https?:\/\/|file:\/\/)/.test(origin)) return true
  if ([...pending.values()].some((p) => p.wc === wc)) return true
  const id = 'external-' + randomUUID()
  const close = (): void => {
    if (!pending.delete(id)) return
    if (!wc.isDestroyed()) {
      wc.removeListener('did-start-navigation', navigate)
      wc.removeListener('destroyed', close)
      wc.removeListener('render-process-gone', close)
    }
    notify('permission-dismiss', id)
  }
  const navigate = (e: Electron.Event<Electron.WebContentsDidStartNavigationEventParams>): void => {
    if (e.isMainFrame && !e.isSameDocument && externalScheme(e.url) !== scheme) close()
  }
  pending.set(id, { wc, ownerWc: wc.hostWebContents ?? null, frame: srcFrame, url, origin, close })
  wc.on('did-start-navigation', navigate)
  wc.once('destroyed', close)
  wc.on('render-process-gone', close)
  let name = scheme.slice(0, -1)
  try { name = app.getApplicationNameForProtocol(url) || name } catch { /* Обработчик может быть не установлен. */ }
  const prompt: PermissionPrompt = {
    id, wcId: wc.id, origin, kind: 'external',
    text: `хочет открыть приложение «${name}»`, externalUrl: url
  }
  notify('permission', prompt)
  return true
}

export function answerExternal(id: string, allow: boolean): boolean {
  const p = pending.get(id)
  if (!p) return false
  p.close()
  const sameOrigin = p.frame ? !p.frame.detached && p.frame.origin === p.origin : !p.wc.isDestroyed() && p.wc.mainFrame.origin === p.origin
  if (allow && !p.wc.isDestroyed() && sameOrigin) {
    void shell.openExternal(p.url).catch(() => {
      const stillSame = p.frame ? !p.frame.detached && p.frame.origin === p.origin : !p.wc.isDestroyed() && p.wc.mainFrame.origin === p.origin
      if (p.wc.isDestroyed() || !stillSame) return
      notify('permission', {
        id: 'external-error-' + randomUUID(), origin: p.origin, kind: 'external', wcId: p.wc.id,
        text: 'не смог открыть приложение. Проверьте, что оно установлено.'
      } satisfies PermissionPrompt)
    })
  }
  return true
}

export function watchExternalProtocols(wc: WebContents): void {
  wc.on('will-frame-navigate', (e) => {
    if (requestExternal(wc, e.url, e.frame)) e.preventDefault()
  })
  wc.on('will-redirect', (e, url) => {
    const frame = (e as unknown as { frame?: Electron.WebFrameMain | null }).frame ?? null
    if (requestExternal(wc, url, frame)) e.preventDefault()
  })
}
