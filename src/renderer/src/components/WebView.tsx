import { createElement, Fragment, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { AutofillRequest } from '../../../shared/types'
import { finishSwipe } from './Extras'
import { pickAutofill } from './PasswordUi'
import { siteZoomFor } from '../actions'
import { hostOf } from '../lib/url'
import { captureThumb, markReady, registerWebview, unregisterWebview, useStore, type Tab } from '../store'
import { syncGlass } from '../lib/glass'
import { cancelGoogleAccountEntry, continueGoogleAccountEntry } from '../lib/googleAccount'
import { isYouCloud, parseMedia, sendYouCloudTheme, youcloudTransparent } from '../lib/youcloud'
import { paintHostGlass, parseHostGlass, type HostGlass } from '../lib/youcloudGlass'

/** Не чаще раза за столько мс док меняет размер: дольше, чем перетекание (0,45 с). */
const DOCK_HOLD = 500
let dockChangedAt = -Infinity
let dockTimer: number | undefined

/** Качели «вниз — вверх» (пружинящая прокрутка сайта, сдвиги от смены высоты страницы) схлопываются в
 *  последнее решение: оно применяется, когда пройдёт пауза, а не мигает на каждый сигнал. */
function setDockSmall(tabId: string, small: boolean): void {
  window.clearTimeout(dockTimer)
  const st = useStore.getState()
  if (st.activeId !== tabId || !st.settings.sidebarCollapsed || st.capsuleSmall === small) return
  const wait = dockChangedAt + DOCK_HOLD - performance.now()
  if (wait > 0) {
    dockTimer = window.setTimeout(() => setDockSmall(tabId, small), wait)
    return
  }
  dockChangedAt = performance.now()
  useStore.setState({ capsuleSmall: small })
}

/** Webview существует только у загруженной вкладки; выгрузка удаляет её гостевой процесс. */
export function WebView({ tab, active, pane, ratio = 0.5 }: { tab: Tab; active: boolean; pane?: 'a' | 'b'; ratio?: number }): React.JSX.Element {
  const ref = useRef<Electron.WebviewTag | null>(null)
  const glassRef = useRef<HTMLDivElement | null>(null)
  const geometry = useRef<HostGlass | null>(null)
  const [canvas, setCanvas] = useState<string>()
  const id = tab.id
  const transparent = youcloudTransparent(tab.url)
  const resumeSrc = useRef(tab.resumeKey ? 'about:blank#masaki-resume=' + tab.resumeKey : null)
  const initialReferrer = useRef(tab.resumeKey ? undefined : tab.referrer)
  const initialUrlRef = useRef(tab.initialUrl)
  if (tab.initialUrl !== initialUrlRef.current) {
    initialUrlRef.current = tab.initialUrl
    if (!tab.resumeKey) resumeSrc.current = null
  }
  const enteredFsRef = useRef(false)
  const thumbTimerRef = useRef<number | undefined>(undefined)

  useEffect(() => {
    const el = ref.current
    if (!el) return
    registerWebview(id, el)
    const isCardGlassy = (): boolean => !!el.closest('.card.glassy')
    const resize = new ResizeObserver(() => {
      if (isCardGlassy()) return
      paintHostGlass(glassRef.current, geometry.current)
    })
    if (glassRef.current) resize.observe(glassRef.current)
    const store = useStore.getState
    const liveTab = (): Tab | undefined => store().tabs.find((x) => x.id === id)
    const up = (patch: Partial<Tab>): void => store().updateTab(id, patch)
    const clearThumbTimer = (): void => {
      if (thumbTimerRef.current !== undefined) {
        window.clearTimeout(thumbTimerRef.current)
        thumbTimerRef.current = undefined
      }
    }
    const syncNav = (): void => {
      try {
        up({ url: el.getURL(), canBack: el.canGoBack(), canFwd: el.canGoForward() })
      } catch {
        // webview ещё не готов
      }
    }

    const handlers: [string, (e: never) => void][] = [
      [
        'dom-ready',
        () => {
          markReady(id)
          const t = liveTab()
          const rk = t?.resumeKey
          if (rk && el.getURL() === 'about:blank') {
            // Снимок уже исчез (например, после перезагрузки интерфейса): хотя бы вернём адрес.
            up({ resumeKey: undefined })
            if (t?.url && t.url !== 'about:blank') void el.loadURL(t.url).catch(() => undefined)
            return
          }
          if (rk) up({ resumeKey: undefined })
          syncNav()
          if (store().activeId === id) window.masaki.extensions.activeTab(el.getWebContentsId())
          const curUrl = el.getURL()
          // Масштаб — строго для текущего хоста (при переходе на другой сайт сбрасывается на его собственный).
          const targetZoom = siteZoomFor(curUrl, store().settings.siteZooms)
          el.setZoomLevel(targetZoom)
          if (t?.zoom !== targetZoom) up({ zoom: targetZoom })
          if (t?.muted) el.setAudioMuted(true)
          void window.masaki.site.certAllowed(curUrl).then((bypassed) => up({ certBypassed: bypassed }))
          // Новая страница — новый документ: прозрачность ставим заново.
          up({ glassBg: undefined })
          void syncGlass(id)
          if (isYouCloud(curUrl)) sendYouCloudTheme(id)
        }
      ],
      [
        'did-start-loading',
        () => {
          clearThumbTimer()
          up({ loading: true, error: undefined })
          if (store().autofill?.tabId === id) useStore.setState({ autofill: null })
        }
      ],
      [
        // Скрипт страницы просит показать (или спрятать) список аккаунтов у поля входа.
        'ipc-message',
        (e: Electron.IpcMessageEvent) => {
          const st = store()
          switch (e.channel) {
            case 'yc:glass':
              if (!isCardGlassy() && isYouCloud(el.getURL()) && youcloudTransparent(el.getURL())) {
                geometry.current = parseHostGlass(e.args[0])
                paintHostGlass(glassRef.current, geometry.current)
              }
              break
            case 'page:canvas': {
              const color = e.args[0]
              if (typeof color === 'string' && /^rgb\(\d{1,3},\s*\d{1,3},\s*\d{1,3}\)$/.test(color)) setCanvas(color)
              break
            }
            case 'page:glass-bg': {
              const bg = e.args[0]
              if (typeof bg === 'string' && /^\d{1,3},\d{1,3},\d{1,3}$/.test(bg)) up({ glassBg: bg })
              break
            }
            case 'pw:show': {
              const inSplit =
                !!st.split &&
                (st.split.a === st.activeId || st.split.b === st.activeId) &&
                (st.split.a === id || st.split.b === id)
              if (st.activeId === id || inSplit) {
                if (st.activeId !== id) st.activate(id)
                useStore.setState({ autofill: { tabId: id, wcId: el.getWebContentsId(), req: e.args[0] as AutofillRequest } })
              }
              break
            }
            case 'pw:hide':
              if (st.autofill?.tabId === id) useStore.setState({ autofill: null })
              break
            case 'pw:sel':
              // Стрелки в поле страницы: строку ведёт guest.ts, здесь только подсветка.
              if (st.autofill?.tabId === id && Number.isInteger(e.args[0])) useStore.setState({ autofill: { ...st.autofill, sel: e.args[0] as number } })
              break
            case 'pw:pick':
              if (st.autofill?.tabId === id && Number.isInteger(e.args[0])) pickAutofill(e.args[0] as number)
              break
            case 'glance': {
              // Alt+клик по ссылке: карточка поверх страницы вместо новой вкладки.
              const url = String(e.args[0] ?? '')
              if (/^https?:/i.test(url)) useStore.setState({ glance: url })
              break
            }
            case 'scroll':
              // Листают вниз — капсула сжимается до домена, вверх — возвращается.
              setDockSmall(id, e.args[0] === 'down')
              break
            case 'swipe':
              if (st.activeId === id) useStore.setState({ swipe: { tabId: id, dx: Number(e.args[0]) || 0 } })
              break
            case 'swipe-end':
              finishSwipe(id, Number(e.args[0]) || 0)
              break
            case 'media': {
              // Что играет на странице (Media Session) — для мини-плеера с обложкой и кнопками.
              const nextMedia = parseMedia(e.args[0])
              const prevPlaying = liveTab()?.media?.playing === true
              const becamePlaying = !prevPlaying && nextMedia?.playing === true
              up(becamePlaying ? { media: nextMedia, pausedByUs: false } : { media: nextMedia })
              break
            }
            case 'drag-end':
              // Перенос со страницы или на страницу закончился — снимаем состояние переноса в интерфейсе.
              window.dispatchEvent(new CustomEvent('masaki:drag-end'))
              break
          }
        }
      ],
      [
        // В режиме «рядом» клик по второй половине делает её активной (адрес, поиск на странице).
        'focus',
        () => {
          const st = store()
          if (st.activeId !== id && st.split && (st.split.a === id || st.split.b === id)) st.activate(id)
        }
      ],
      ['did-stop-loading', () => {
        up({ loading: false })
        syncNav()
        continueGoogleAccountEntry(id)
        // Повторно проверяем базу стекла после загрузки внешних CSS (поздний тёмный CSS мог прийти после dom-ready).
        void syncGlass(id)
        // Снимок для превью, пока вкладка видна: потом, в фоне, она не рисуется.
        clearThumbTimer()
        thumbTimerRef.current = window.setTimeout(() => {
          thumbTimerRef.current = undefined
          if (store().activeId === id) captureThumb(id)
        }, 1200)
      }],
      [
        'did-navigate',
        (e: Electron.DidNavigateEvent) => {
          const prev = liveTab()
          if (e.url === 'about:blank' && (prev?.resumeKey || prev?.initialUrl.startsWith('about:blank#masaki-'))) return
          geometry.current = null
          if (!isCardGlassy()) paintHostGlass(glassRef.current, null)
          const sameHost = prev && hostOf(prev.url) === hostOf(e.url)
          const targetZoom = siteZoomFor(e.url, store().settings.siteZooms)
          try {
            el.setZoomLevel(targetZoom)
          } catch {
            // применится в dom-ready
          }
          // Новый документ — прежний плеер страницы и звук ушли вместе с ним.
          up({ url: e.url, zoom: targetZoom, favicon: sameHost ? prev?.favicon : undefined, media: undefined, audible: false, pausedByUs: false })
          void window.masaki.site.certAllowed(e.url).then((bypassed) => up({ certBypassed: bypassed }))
          syncNav()
          store().addHistory(e.url, el.getTitle())
          // После входа или выхода из Google обновляем аватар в панели.
          try {
            if (/(^|\.)google\.com$/i.test(new URL(e.url).hostname)) store().loadAccounts()
          } catch {
            // нестандартный или пустой URL
          }
        }
      ],
      [
        // Если сайт сам закрыл всплывшую вкладку (например, окно скачивания через window.close()),
        // аккуратно закрываем её с возвратом на родительскую вкладку по openerId.
        'close',
        () => {
          if (!window.masaki.appUrl) store().closeTab(id, false)
        }
      ],
      [
        'did-navigate-in-page',
        (e: Electron.DidNavigateInPageEvent) => {
          if (!e.isMainFrame) return
          if (store().autofill?.tabId === id) useStore.setState({ autofill: null })
          up({ url: e.url })
          syncNav()
        }
      ],
      [
        'page-title-updated',
        (e: Electron.PageTitleUpdatedEvent) => {
          if (liveTab()?.resumeKey && el.getURL() === 'about:blank') return
          up({ title: e.title })
          store().addHistory(el.getURL(), e.title)
        }
      ],
      [
        'page-favicon-updated',
        (e: Electron.PageFaviconUpdatedEvent) => {
          up({ favicon: e.favicons[0] })
          // Значок сайта из избранного или ярлыков — запоминаем для плиток.
          const url = el.getURL()
          const host = hostOf(url)
          const st = store().settings
          if (e.favicons[0] && [...st.favorites, ...st.shortcuts].some((x) => hostOf(x.url) === host)) {
            window.masaki.learnFavicon(url, e.favicons[0])
          }
        }
      ],
      [
        'did-fail-load',
        (e: Electron.DidFailLoadEvent) => {
          // -3 — отменённая загрузка (например, новая навигация поверх старой), это не ошибка.
          if (!e.isMainFrame || e.errorCode === -3) return
          up({ loading: false, error: { code: e.errorCode, desc: e.errorDescription, url: e.validatedURL } })
        }
      ],
      // Настоящий звук вкладки приходит из main по audio-state-changed (команда tab-audio):
      // media-started-playing срабатывал и на немых авто-видео (например, на Яндекс Диске).
      [
        'enter-html-full-screen',
        () => {
          enteredFsRef.current = true
          useStore.setState({ htmlFullscreen: true })
          window.masaki.win.setFullScreen(true)
        }
      ],
      [
        'leave-html-full-screen',
        () => {
          enteredFsRef.current = false
          useStore.setState({ htmlFullscreen: false })
          window.masaki.win.setFullScreen(false)
        }
      ],
      [
        'found-in-page',
        (e: Electron.FoundInPageEvent) => {
          const r = e.result
          store().setFind({ active: r.activeMatchOrdinal, matches: r.matches })
        }
      ]
    ]
    for (const [name, fn] of handlers) el.addEventListener(name, fn as EventListener)
    return () => {
      clearThumbTimer()
      resize.disconnect()
      for (const [name, fn] of handlers) el.removeEventListener(name, fn as EventListener)
      if (store().autofill?.tabId === id) useStore.setState({ autofill: null })
      if (enteredFsRef.current) {
        enteredFsRef.current = false
        if (document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined)
        }
        if (store().htmlFullscreen) {
          useStore.setState({ htmlFullscreen: false })
          window.masaki.win.setFullScreen(false)
        }
      }
      cancelGoogleAccountEntry(id)
      unregisterWebview(id)
    }
  }, [id])

  useEffect(() => {
    if (!transparent) geometry.current = null
    if (ref.current?.closest('.card.glassy')) return
    paintHostGlass(glassRef.current, geometry.current)
  }, [transparent, active, pane, ratio])

  const paneStyle: CSSProperties = pane === 'a' ? { width: `calc(${ratio * 100}% - 4px)` }
    : pane === 'b' ? { left: `calc(${ratio * 100}% + 4px)`, width: 'auto', right: 0 } : {}

  return createElement(Fragment, null,
    createElement('div', { ref: glassRef, className: 'yc-host-glass' + (transparent && (active || pane) ? ' on' : ''), style: paneStyle, 'aria-hidden': true }),
    createElement('webview', {
    ref,
    src: resumeSrc.current ?? tab.initialUrl,
    ...(initialReferrer.current ? { httpreferrer: initialReferrer.current } : {}),
    partition: window.masaki.partition || 'persist:frost',
    allowpopups: 'true',
    webpreferences: 'spellcheck=yes',
    className: 'wv' + (active || pane ? ' on' : '') + (tab.glassBg || transparent ? ' clear' : '') + (transparent ? ' yc-clear' : '') + (pane ? ' pane' : '') + (pane && active ? ' focused' : ''),
    style: {
      '--site-canvas': tab.glassBg ? `rgb(${tab.glassBg})` : transparent ? 'var(--page)' : canvas,
      ...paneStyle
    } as CSSProperties & { '--site-canvas'?: string },
    'data-tab': id
  }))
}
