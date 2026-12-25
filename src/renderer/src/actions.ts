import type { Command } from '../../shared/types'
import { aiModeUrl, hostOf, searchUrl } from './lib/url'
import { sleepInactiveTabs } from './lib/tabMemory'
import { flushSessionNow, glanceWebviewElement, isGlanceWebContents, tabIdOfWebContents, useStore, wv, type Tab } from './store'

const S = useStore.getState

function activeWebview(): Electron.WebviewTag | null {
  const t = S().active()
  return t && t.kind === 'web' ? wv(t.id) : null
}

/** Вкладка по webContents её webview (боковая кнопка мыши, Ctrl+колесо), без wcId — активная веб-вкладка. */
function webTab(wcId?: number): Tab | null {
  if (wcId == null) {
    const t = S().active()
    return t && t.kind === 'web' ? t : null
  }
  const id = tabIdOfWebContents(wcId)
  return (id && S().tabs.find((t) => t.id === id)) || null
}

/** Карточка «взгляда» — тоже webview, но не вкладка: боковая кнопка мыши над ней ходит по её истории. */
function glanceWebview(wcId: number): Electron.WebviewTag | null {
  if (!isGlanceWebContents(wcId)) return null
  return glanceWebviewElement()
}

/** Назад или вперёд в вкладке wcId (при двух вкладках рядом нажали не обязательно в активной), без wcId — в активной. */
export function navigateHistory(dir: 'back' | 'forward', wcId?: number): void {
  let el: Electron.WebviewTag | null
  if (wcId == null) el = activeWebview()
  else {
    const t = webTab(wcId)
    el = t ? wv(t.id) : glanceWebview(wcId)
  }
  if (!el) return
  if (dir === 'back') {
    if (el.canGoBack()) el.goBack()
  } else if (el.canGoForward()) el.goForward()
}

export const goBack = (): void => navigateHistory('back')
export const goForward = (): void => navigateHistory('forward')

export function reloadOrStop(hard = false): void {
  const t = S().active()
  const el = activeWebview()
  if (!el) return
  if (t.loading && !hard) {
    el.stop()
    return
  }
  if (t.error) {
    void el.loadURL(t.error.url).catch(() => undefined)
    return
  }
  if (hard) el.reloadIgnoringCache()
  else el.reload()
}

/** Ключ сайта для индивидуального масштаба (как в Chrome — по хосту, не переносится на другие сайты). */
export function zoomHostOf(url: string): string | null {
  if (/^https?:/i.test(url)) {
    const h = hostOf(url)
    return h || null
  }
  if (url.startsWith('file:')) return 'file:'
  return null
}

/** Сохранённый масштаб сайта (0 — 100%). */
export function siteZoomFor(url: string, siteZooms?: Record<string, number>): number {
  const host = zoomHostOf(url)
  if (!host || !siteZooms) return 0
  const v = siteZooms[host]
  return typeof v === 'number' && Number.isFinite(v) ? v : 0
}

/** Масштаб сайта (Ctrl+колесо, Ctrl+=/-, меню): сохраняется строго по хосту и применяется ко всем вкладкам этого сайта. */
export function zoom(delta: 1 | -1 | 0, wcId?: number): void {
  const t = webTab(wcId)
  const el = t ? wv(t.id) : null
  if (!t || !el) return
  const z = delta === 0 ? 0 : Math.min(5, Math.max(-4, Math.round((t.zoom + delta * 0.5) * 10) / 10))
  const host = zoomHostOf(t.url)
  if (host) {
    const nextZooms = { ...(S().settings.siteZooms ?? {}) }
    if (z === 0) delete nextZooms[host]
    else nextZooms[host] = z
    S().setSettings({ siteZooms: nextZooms })
    for (const tab of S().tabs) {
      if (tab.kind !== 'web' || zoomHostOf(tab.url) !== host) continue
      const view = wv(tab.id)
      try {
        view?.setZoomLevel(z)
      } catch {
        // webview ещё не смонтирован — применит в dom-ready
      }
      S().updateTab(tab.id, { zoom: z })
    }
    return
  }
  el.setZoomLevel(z)
  S().updateTab(t.id, { zoom: z })
}

export function printPage(wcId?: number): void {
  if (wcId != null) {
    const t = webTab(wcId)
    const el = t ? wv(t.id) : glanceWebview(wcId)
    if (!el) return
    const url = t ? t.url : (() => { try { return el.getURL() } catch { return '' } })()
    const title = t ? t.title || hostOf(t.url) : (() => { try { return el.getTitle() || hostOf(url) } catch { return hostOf(url) } })()
    try {
      S().openPrint({ wcId: el.getWebContentsId(), title, url })
    } catch {
      el.print()
    }
    return
  }
  const t = S().active()
  const el = activeWebview()
  if (!t || t.kind !== 'web' || !el) return
  try {
    S().openPrint({ wcId: el.getWebContentsId(), title: t.title || hostOf(t.url), url: t.url })
  } catch {
    el.print()
  }
}

export function toggleDevtools(): void {
  const el = activeWebview()
  if (!el) return
  if (el.isDevToolsOpened()) el.closeDevTools()
  else el.openDevTools()
}

export function toggleMute(id: string): void {
  const t = S().tabs.find((x) => x.id === id)
  const el = wv(id)
  if (!t || !el) return
  el.setAudioMuted(!t.muted)
  S().updateTab(id, { muted: !t.muted })
}

export function findInPage(text: string, forward = true, next = false): void {
  const el = activeWebview()
  if (!el) return
  if (!text) {
    el.stopFindInPage('clearSelection')
    S().setFind({ matches: 0, active: 0 })
    return
  }
  el.findInPage(text, { forward, findNext: next })
}

export function closeFind(): void {
  activeWebview()?.stopFindInPage('clearSelection')
  S().setFind({ open: false, matches: 0, active: 0 })
}

/** Кнопка AI Mode — это действие «спросить»: всегда открывает палитру сразу в режиме AI Mode. */
export function aiButton(): void {
  S().openPalette(false, 'current', undefined, true)
}

/** Есть ли страница вкладки в избранном или среди ярлыков новой вкладки. */
export function isSaved(list: 'favorites' | 'shortcuts', tab: Tab): boolean {
  return tab.kind === 'web' && S().settings[list].some((f) => f.url === tab.url)
}

/** Страница вкладки в избранное или ярлыком на новую вкладку; уже есть — убирает. Список не обрезаем:
 *  избранного, перенесённого из Chrome, бывает больше восьми, и старое не должно молча пропадать. */
export function toggleSaved(list: 'favorites' | 'shortcuts', tab: Tab): void {
  if (tab.kind !== 'web') return
  const s = S()
  const items = s.settings[list]
  const next = isSaved(list, tab) ? items.filter((f) => f.url !== tab.url) : [...items, { title: tab.title || tab.url, url: tab.url }]
  s.setSettings(list === 'favorites' ? { favorites: next } : { shortcuts: next })
}

export function toggleFavorite(): void {
  toggleSaved('favorites', S().active())
}

/**
 * AI Mode о картинке. Картинку main отправляет в Google Lens прямо во вкладке, а ответ Lens переводит в AI Mode
 * с вопросом. Вкладке нужен готовый webview: пустая новая вкладка (React-страница) сначала становится обычной.
 */
export async function askAiWithImage(query: string, image: string, target: 'current' | 'new'): Promise<boolean> {
  const s = S()
  s.closePalette()
  const active = s.active()
  let id: string
  if (target === 'new') id = s.newTab('about:blank')
  else if (active.kind === 'web') id = active.id
  else {
    s.navigate('about:blank', { raw: true })
    id = active.id
  }
  for (let i = 0; i < 160 && !wv(id); i++) await new Promise((r) => setTimeout(r, 50))
  const el = wv(id)
  if (!el) return false
  S().updateTab(id, { loading: true, title: query || 'AI Mode' })
  const ok = await window.masaki.aiImage(el.getWebContentsId(), query, image).catch(() => false)
  if (!ok) S().updateTab(id, { loading: false })
  return ok
}

/** Избранное открывается новой вкладкой, а не вместо текущей страницы; пустую новую вкладку просто занимает. */
export function openFavorite(url: string): void {
  const s = S()
  s.navigate(url, { raw: true, target: s.active().kind === 'newtab' ? 'current' : 'new' })
}

export function handleCommand(c: Command): void {
  const s = S()
  const appMode = !!window.masaki.appUrl
  switch (c.type) {
    case 'new-tab':
      if (!appMode) s.newTab()
      break
    case 'incognito':
      window.masaki.openIncognito()
      break
    case 'close-tab':
      if (appMode) window.masaki.win.close()
      else s.closeTab()
      break
    case 'reopen-tab':
      if (!appMode) s.reopenTab()
      break
    case 'next-tab':
      if (!appMode) s.cycle(1)
      break
    case 'prev-tab':
      if (!appMode) s.cycle(-1)
      break
    case 'tab-index':
      if (!appMode) s.activateIndex(c.index)
      break
    case 'palette':
      if (appMode) break
      // По хоткею результат открывается в новой вкладке; клик по строке поиска заменяет текущую.
      // Пустую новую вкладку новой вкладкой не плодим.
      s.openPalette(c.withUrl, s.active().kind === 'newtab' ? 'current' : 'new')
      break
    case 'toggle-sidebar':
      if (!appMode) s.toggleSidebar()
      break
    case 'toggle-clean-view':
      if (!appMode) s.toggleCleanView()
      break
    case 'back':
      navigateHistory('back', c.wcId)
      break
    case 'forward':
      navigateHistory('forward', c.wcId)
      break
    case 'reload':
      reloadOrStop(!!c.hard)
      break
    case 'find':
      if (s.active().kind === 'web') s.setFind({ open: true, focusTick: s.find.focusTick + 1 })
      break
    case 'zoom':
      zoom(c.delta, c.wcId)
      break
    case 'devtools':
      toggleDevtools()
      break
    case 'settings':
      if (!appMode) s.openSettings()
      break
    case 'addons':
      if (!appMode) s.openAddons()
      break
    case 'save-page': {
      const el = activeWebview()
      if (el) window.masaki.pageAction(el.getWebContentsId(), { type: 'save-page' })
      break
    }
    case 'view-source': {
      if (appMode) break
      const t = s.active()
      if (t.kind === 'web' && !t.url.startsWith('view-source:')) s.newTab('view-source:' + t.url)
      break
    }
    case 'print':
      printPage(c.wcId)
      break
    case 'escape': {
      if (s.autofill) {
        const af = s.autofill
        useStore.setState({ autofill: null })
        try {
          wv(af.tabId)?.send('pw:force-hide')
        } catch {
          // webview уже выгружен
        }
        break
      }
      if (s.siteInfo) {
        useStore.setState({ siteInfo: null })
        break
      }
      const activeDialog = s.jsDialogs.find((x) => tabIdOfWebContents(x.wcId) === s.activeId || isGlanceWebContents(x.wcId))
      if (activeDialog) {
        window.masaki.jsDialogs.answer(activeDialog.id, activeDialog.type === 'alert')
        useStore.setState((st) => ({ jsDialogs: st.jsDialogs.filter((x) => x.id !== activeDialog.id) }))
        break
      }
      const activePk = s.pkPrompts.find((x) => tabIdOfWebContents(x.wcId) === s.activeId || isGlanceWebContents(x.wcId))
      if (activePk) {
        window.masaki.passkeys.answer(activePk.id, 'cancel')
        useStore.setState((st) => ({ pkPrompts: st.pkPrompts.filter((x) => x.id !== activePk.id) }))
        break
      }
      const matchDevice = (wcId?: number): boolean =>
        wcId === undefined || tabIdOfWebContents(wcId) === s.activeId || isGlanceWebContents(wcId) || tabIdOfWebContents(wcId) === null
      const activeAuth = s.authAsks.find((x) => matchDevice(x.wcId))
      if (activeAuth) {
        window.masaki.devices.answerAuth(activeAuth.id)
        useStore.setState((st) => ({ authAsks: st.authAsks.filter((x) => x.id !== activeAuth.id) }))
        break
      }
      const activeDevice = s.deviceAsks.find((x) => matchDevice(x.wcId))
      if (activeDevice) {
        window.masaki.devices.answerDevice(activeDevice.id)
        useStore.setState((st) => ({ deviceAsks: st.deviceAsks.filter((x) => x.id !== activeDevice.id) }))
        break
      }
      const activeDisplay = s.displayAsks.find((x) => matchDevice(x.wcId))
      if (activeDisplay) {
        window.masaki.devices.answerDisplay(activeDisplay.id, null)
        useStore.setState((st) => ({ displayAsks: st.displayAsks.filter((x) => x.id !== activeDisplay.id) }))
        break
      }
      if (s.printTarget) s.closePrint()
      else if (s.glance) useStore.setState({ glance: null })
      else if (s.snap) useStore.setState({ snap: null })
      else if (s.menu) s.closeMenu()
      else if (s.palette.open) s.closePalette()
      else if (s.popover) s.setPopover(null)
      else if (s.find.open) closeFind()
      // Ничего открытого нет — Esc останавливает загрузку страницы, как в Chrome.
      else if (s.active().kind === 'web' && s.active().loading) activeWebview()?.stop()
      break
    }
    case 'stop':
      if (s.active().kind === 'web') activeWebview()?.stop()
      break
    case 'favorite':
      if (!appMode) toggleFavorite()
      break
    case 'history':
      // Как в Chrome: Ctrl+H — страница истории; история ищется и в палитре.
      if (!appMode) s.openHistory()
      break
    // Как в Chrome: Ctrl+J — страница загрузок; короткий список — кнопкой загрузок.
    case 'downloads':
      if (appMode) break
      s.setPopover(null)
      s.openDownloads()
      break
    case 'menu':
      if (!appMode) s.setPopover(s.popover === 'menu' ? null : 'menu')
      break
    case 'move-tab': {
      if (appMode) break
      const i = s.tabs.findIndex((t) => t.id === s.activeId)
      // moveTab принимает место вставки до изъятия вкладки: вправо на одну — это i + 2.
      if (i >= 0 && (c.delta < 0 ? i > 0 : i < s.tabs.length - 1)) s.moveTab(s.activeId, c.delta < 0 ? i - 1 : i + 2)
      break
    }
    case 'find-next':
      if (s.active().kind !== 'web') break
      // Поиск закрыт или в нём пусто — открываем его, как Ctrl+F; иначе идём по совпадениям.
      if (!s.find.open || !s.find.text) s.setFind({ open: true, focusTick: s.find.focusTick + 1 })
      else findInPage(s.find.text, !c.back, true)
      break
    case 'open-url':
      if (!appMode) s.newTab(c.url, { background: c.background, eager: c.eager, referrer: c.referrer })
      break
    case 'search':
      if (!appMode) s.newTab(c.ai ? aiModeUrl(c.text) : searchUrl(c.text))
      break
    case 'tab-search':
      if (!appMode) s.openTabSearch()
      break
    case 'close-empty-tab': {
      const id = tabIdOfWebContents(c.wcId)
      if (id) s.closeTab(id, false)
      break
    }
    case 'activate-wc': {
      // Расширение просит переключиться на вкладку (chrome.tabs.update).
      const id = tabIdOfWebContents(c.wcId)
      if (id) s.activate(id)
      break
    }
    case 'close-wc': {
      const id = tabIdOfWebContents(c.wcId)
      const back = c.then != null ? tabIdOfWebContents(c.then) : null
      if (back) s.activate(back)
      if (id) S().closeTab(id, false)
      break
    }
    case 'close-tabs':
      for (const t of s.tabs.filter((t) => t.kind === 'web' && t.url.startsWith(c.prefix))) S().closeTab(t.id)
      break
    case 'tab-audio': {
      const id = tabIdOfWebContents(c.wcId)
      if (id) s.updateTab(id, c.audible ? { audible: true, pausedByUs: false } : { audible: false })
      break
    }
    case 'sleep-tabs': {
      useStore.setState({ thumbs: {} })
      flushSessionNow()
      void sleepInactiveTabs(Date.now(), { force: true, includeActive: c.includeActive })
        .catch(() => 0)
        .then((unloaded) => {
          flushSessionNow()
          if (c.reqId) window.masaki.memory.ackSleepTabs?.(c.reqId, unloaded)
        })
      break
    }
  }
}
