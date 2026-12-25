import { Component, memo, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import type { BackgroundMode, GlassLevel } from '../../../shared/types'
import { sendYouCloudTheme, startDiscordPresence, youcloudTransparent } from '../lib/youcloud'
import { startTabMemory } from '../lib/tabMemory'
import { handleCommand } from '../actions'
import { commandFor } from '../../../shared/shortcuts'
import { shapes } from '../lib/shapes'
import { applyTokens, paletteFromLoadedImage, tokensFor, type PalettePair } from '../lib/theme'
import { hostOf } from '../lib/url'
import { takeStageBefore, useStore, wv } from '../store'
import { Dock, ErrorView, FindBar, Popover, Sidebar } from './Chrome'
import { ContextMenu } from './Menu'
import { CopyToast } from './CopyToast'
import { AddonsPage } from './AddonsPage'
import { PasswordsPage } from './PasswordsPage'
import { DownloadsPage } from './DownloadsPage'
import { HistoryPage } from './HistoryPage'
import { startMagnet } from '../lib/magnet'
import { AutofillMenu, PasskeySheet, PasswordBar } from './PasswordUi'
import { ExtInstallSheet } from './ExtInstall'
import { matchesPanel, syncGlassAll } from '../lib/glass'
import { Grain } from './parts'
import { PageDialog, PermissionBar } from './Permissions'
import { SiteInfoSheet } from './SiteInfo'
import { AuthSheet, DeviceSheet, DisplaySheet } from './Devices'
import { openInputMenu, openPageMenu } from '../menus'
import { NewTab } from './NewTab'
import { Palette } from './Palette'
import { PrintModal } from './PrintModal'
import { SettingsPage } from './SettingsPage'
import { WebView } from './WebView'
import { Glance, MorphKeyframes, SnapPicker, SplitDivider, SwipeArrow, TabPreview, TopDragHandle } from './Extras'

const MemoMorphKeyframes = memo(MorphKeyframes)
const MemoWebView = memo(WebView)

function useSystemDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia('(prefers-color-scheme: dark)').matches)
  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)')
    const on = (): void => setDark(mq.matches)
    mq.addEventListener('change', on)
    return () => mq.removeEventListener('change', on)
  }, [])
  return dark
}

const blurredWallCache = new Map<string, string>()

function wallCacheKey(src: string, glass: GlassLevel): string {
  return `${src.length}:${src.slice(0, 48)}:${src.slice(-24)}:${glass}`
}

function clearBlurredWallCache(): void {
  blurredWallCache.clear()
}

async function decodeImage(src: string): Promise<HTMLImageElement | null> {
  const img = new Image()
  img.decoding = 'async'
  img.src = src
  try {
    await img.decode()
    return img
  } catch {
    return null
  }
}

/**
 * Запекаем размытые обои один раз на компактном canvas (384–720px) в data:image/jpeg (разрешён CSP img-src data:)
 * вместо живого GPU filter: blur(39px) на 2K-текстуре: экономит ~50–90 МБ видеопамяти и убирает тяжёлые FBO-проходы композитора.
 */
function bakeBlurredFromImage(img: HTMLImageElement, key: string, glass: GlassLevel): string | null {
  const hit = blurredWallCache.get(key)
  if (hit) {
    blurredWallCache.delete(key)
    blurredWallCache.set(key, hit)
    return hit
  }
  try {
    const spec =
      glass === 's'
        ? { width: 720, blur: 3.4, sat: 1.25 }
        : glass === 'm'
          ? { width: 512, blur: 6.4, sat: 1.2 }
          : { width: 384, blur: 9.6, sat: 1.15 }
    const cw = Math.min(spec.width, Math.max(120, img.naturalWidth || spec.width))
    const ratio = img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : 9 / 16
    const ch = Math.max(64, Math.min(540, Math.round(cw * ratio)))
    const pad = Math.ceil(spec.blur * 2.4)
    const c = document.createElement('canvas')
    c.width = cw
    c.height = ch
    const ctx = c.getContext('2d', { alpha: false })
    if (!ctx) return null
    ctx.filter = `blur(${spec.blur}px) saturate(${spec.sat})`
    ctx.drawImage(img, -pad, -pad, cw + pad * 2, ch + pad * 2)
    const out = c.toDataURL('image/jpeg', 0.9)
    if (!out) return null
    if (blurredWallCache.size >= 6) {
      const first = blurredWallCache.keys().next().value
      if (first !== undefined) blurredWallCache.delete(first)
    }
    blurredWallCache.set(key, out)
    return out
  } catch {
    return null
  }
}

async function bakeBlurredWallpaper(src: string, glass: GlassLevel): Promise<string | null> {
  if (!src || src.startsWith('data:image/gif')) return null
  const key = wallCacheKey(src, glass)
  const hit = blurredWallCache.get(key)
  if (hit) return hit
  const img = await decodeImage(src)
  if (!img) return null
  return bakeBlurredFromImage(img, key, glass)
}

const Background = memo(function Background({
  mode,
  wallpaper,
  preblurred,
  unavailable
}: {
  mode: BackgroundMode
  wallpaper: string | null
  preblurred: string | null
  unavailable: boolean
}): React.JSX.Element {
  const isGif = !!wallpaper && wallpaper.startsWith('data:image/gif')
  const showShapes = mode === 'shapes' || unavailable
  return (
    <div className="wall" aria-hidden="true">
      {showShapes ? (
        <>
          <svg viewBox="0 0 200 200" className="blob b-a">
            <path d={shapes.cookie9} className="s1" />
          </svg>
          <svg viewBox="0 0 200 200" className="blob b-b">
            <path d={shapes.sunny8} className="s3" />
          </svg>
          <svg viewBox="0 0 200 200" className="blob b-c">
            <path d={shapes.clover4} className="s2" />
          </svg>
          <svg viewBox="0 0 200 200" className="blob b-d">
            <path d={shapes.flower6} className="s4" />
          </svg>
        </>
      ) : preblurred ? (
        <>
          <img className="wall-img preblurred" src={preblurred} alt="" decoding="async" />
          <div className="wall-tint" />
        </>
      ) : isGif ? (
        <>
          <img className="wall-img" src={wallpaper} alt="" decoding="async" />
          <div className="wall-tint" />
        </>
      ) : null}
    </div>
  )
})

/** Изолированный слой webview: перерисовывается на split.ratio / updateTab, не трогая App, Sidebar и Dock. */
const WebViewLayer = memo(function WebViewLayer(): React.JSX.Element {
  const tabs = useStore((s) => s.tabs)
  const activeId = useStore((s) => s.activeId)
  const split = useStore((s) => s.split)
  // Webview рисуем в порядке создания: перестановка узла в DOM перезагрузила бы страницу.
  const webTabs = useMemo(
    () => tabs.filter((t) => t.kind === 'web' && !t.sleeping).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))),
    [tabs]
  )
  const sp = split && (split.a === activeId || split.b === activeId) ? split : null
  return (
    <>
      {webTabs.map((t) => {
        const pane = sp ? (sp.a === t.id ? 'a' : sp.b === t.id ? 'b' : undefined) : undefined
        return <MemoWebView key={t.id} tab={t} active={t.id === activeId} pane={pane} ratio={pane ? sp!.ratio : 0.5} />
      })}
    </>
  )
})

const ActiveErrorView = memo(function ActiveErrorView(): React.JSX.Element | null {
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.activeId) ?? s.tabs[0])
  if (!tab || tab.kind !== 'web' || !tab.error) return null
  return <ErrorView tab={tab} />
})

const StageCard = memo(function StageCard({
  appMode,
  dark,
  hasWallpaper
}: {
  appMode: boolean
  dark: boolean
  hasWallpaper: boolean
}): React.JSX.Element {
  const activeKind = useStore((s) => (s.tabs.find((t) => t.id === s.activeId) ?? s.tabs[0])?.kind)
  const activeGlassBg = useStore((s) => {
    if (appMode) return undefined
    const t = s.tabs.find((x) => x.id === s.activeId) ?? s.tabs[0]
    return t?.kind === 'web' ? t.glassBg : undefined
  })
  const activeHasError = useStore((s) => {
    const t = s.tabs.find((x) => x.id === s.activeId) ?? s.tabs[0]
    return t?.kind === 'web' && !!t.error
  })
  const inSplit = useStore((s) => !appMode && !!s.split && (s.split.a === s.activeId || s.split.b === s.activeId))
  const clearYouCloud = useStore((s) => {
    if (appMode) return false
    const t = s.tabs.find((x) => x.id === s.activeId) ?? s.tabs[0]
    if (!t) return false
    if (t.kind === 'web' && youcloudTransparent(t.url)) return true
    const sp = s.split && (s.split.a === t.id || s.split.b === t.id) ? s.split : null
    return !!sp && s.tabs.some((x) => (x.id === sp.a || x.id === sp.b) && youcloudTransparent(x.url))
  })
  const glassMatch = useStore((s) => s.settings.addons.glass.match)
  const glassOpacity = useStore((s) => s.settings.addons.glass.opacity)

  // В appMode (PWA) и YouCloud-, и сайтовое стекло отключены: под окном нет фонового слоя обоев.
  const ycMatch = !appMode && clearYouCloud && glassMatch
  const ycCustom = !appMode && clearYouCloud && !glassMatch
  const siteGlassy = !appMode && activeKind === 'web' && !!activeGlassBg && !clearYouCloud
  const siteMatch = !appMode && activeKind === 'web' && matchesPanel(activeGlassBg, dark) && !clearYouCloud
  const cardGlassy = siteGlassy || (!appMode && clearYouCloud)
  const cardMatch = siteMatch || ycMatch
  const cardStyle: React.CSSProperties | undefined = ycCustom
    ? ({ '--page-bg': `color-mix(in srgb, var(--wall) ${100 - glassOpacity}%, transparent)` } as React.CSSProperties)
    : siteGlassy && !siteMatch
      ? ({ '--page-bg': `rgba(${activeGlassBg}, ${(100 - glassOpacity) / 100})` } as React.CSSProperties)
      : undefined
  // Новая вкладка с картинкой фона: картинка чёткая, как экран блокировки Pixel, а не серое пятно.
  const photo = !appMode && activeKind === 'newtab' && hasWallpaper

  return (
    <main
      className={
        'card' +
        (activeKind === 'web' ? ' page' : ' glass') +
        (cardGlassy ? ' glassy' : '') +
        (cardMatch ? ' match' : '') +
        (photo ? ' photo' : '') +
        (inSplit ? ' split' : '')
      }
      style={cardStyle}
    >
      {(cardMatch || (activeKind !== 'web' && !photo)) && <Grain />}
      <WebViewLayer />
      {!appMode && <SplitDivider />}
      {!appMode && activeKind === 'newtab' && <NewTab />}
      {!appMode && activeKind === 'settings' && <SettingsPage />}
      {!appMode && activeKind === 'addons' && <AddonsPage />}
      {!appMode && activeKind === 'passwords' && <PasswordsPage />}
      {!appMode && activeKind === 'downloads' && <DownloadsPage />}
      {!appMode && activeKind === 'history' && <HistoryPage />}
      {activeHasError && <ActiveErrorView />}
    </main>
  )
})

class AppErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  componentDidCatch(error: Error): void {
    console.error('[Masaki UI ErrorBoundary]', error)
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div className="app dark" style={{ display: 'grid', placeItems: 'center', padding: 24 }}>
          <div className="glass err-card" style={{ maxWidth: 460, textAlign: 'center', padding: 24, borderRadius: 24 }}>
            <h2>Интерфейс Masaki столкнулся с ошибкой</h2>
            <p style={{ opacity: 0.8, wordBreak: 'break-word' }}>{this.state.error.message || 'Непредвиденная ошибка отрисовки'}</p>
            <div className="err-acts" style={{ justifyContent: 'center', marginTop: 16, display: 'flex', gap: 8 }}>
              <button
                className="tonal"
                onClick={() => {
                  const st = useStore.getState()
                  useStore.setState({
                    palette: { ...st.palette, open: false },
                    popover: null,
                    menu: null,
                    siteInfo: null
                  })
                  this.setState({ error: null })
                }}
              >
                Попробовать восстановить
              </button>
              <button className="err-sec" onClick={() => window.location.reload()}>
                Перезагрузить интерфейс
              </button>
            </div>
          </div>
        </div>
      )
    }
    return this.props.children
  }
}

function AppInner(): React.JSX.Element {
  const booted = useStore((s) => s.booted)
  const scheme = useStore((s) => s.settings.scheme)
  const palette = useStore((s) => s.settings.palette)
  const customColor = useStore((s) => s.settings.customColor)
  const glassLevel = useStore((s) => s.settings.glass)
  const background = useStore((s) => s.settings.background)
  const sidebarCollapsed = useStore((s) => s.settings.sidebarCollapsed)
  const glassEnabled = useStore((s) => s.settings.addons.glass.enabled)
  const glassStrength = useStore((s) => s.settings.addons.glass.strength)
  const glassMatch = useStore((s) => s.settings.addons.glass.match)
  const glassExclude = useStore((s) => s.settings.addons.glass.exclude)
  const activeId = useStore((s) => s.activeId)
  const activeKind = useStore((s) => (s.tabs.find((t) => t.id === s.activeId) ?? s.tabs[0])?.kind)
  const activeWebAlive = useStore((s) => {
    const t = s.tabs.find((x) => x.id === s.activeId) ?? s.tabs[0]
    return !!t && t.kind === 'web' && !t.sleeping
  })
  const paletteOpen = useStore((s) => s.palette.open)
  const paletteAnchor = useStore((s) => s.palette.anchor)
  const findOpen = useStore((s) => s.find.open)
  const htmlFullscreen = useStore((s) => s.htmlFullscreen)
  const glanceOpen = useStore((s) => !!s.glance)
  const cleanView = useStore((s) => s.cleanView)
  const printTarget = useStore((s) => s.printTarget)
  const maximized = useStore((s) => s.winMaximized)
  const powerMode = useStore((s) => s.powerMode)
  // Страница меняет высоту вместе с началом перетекания дока, а не после него (так просил пользователь).
  const capSmall = useStore((s) => s.capsuleSmall)
  const systemDark = useSystemDark()
  const dark = scheme === 'dark' || (scheme === 'system' && systemDark)
  const [wallpaper, setWallpaper] = useState<string | null>(null)
  const [wallUnavailable, setWallUnavailable] = useState(false)
  const [preblurredWall, setPreblurredWall] = useState<string | null>(null)
  const [dynamic, setDynamic] = useState<PalettePair | null>(null)
  const appMode = !!window.masaki.appUrl

  const glassRef = useRef(glassLevel)
  const bgRef = useRef(background)
  glassRef.current = glassLevel
  bgRef.current = background

  useEffect(() => {
    void (async () => {
      const [s, session, history] = await Promise.all([
        window.masaki.settings.get(),
        window.masaki.session.load(),
        window.masaki.history.list()
      ])
      const appUrl = window.masaki.appUrl
      useStore.getState().boot(appUrl ? { ...s, sidebarCollapsed: false } : s, appUrl ? { active: 0, tabs: [{ url: appUrl, title: appUrl }] } : session, history)
      void useStore.getState().loadDownloads()
      // Ссылка, с которой Masaki запустили (он — браузер по умолчанию): поверх восстановленных вкладок.
      // Восстанавливать было нечего (первый запуск, окно инкогнито) — она занимает пустую новую вкладку.
      const launch = appUrl ? null : await window.masaki.system.launchUrl()
      if (launch) {
        const st = useStore.getState()
        if (st.tabs.length === 1 && st.active().kind === 'newtab') st.navigate(launch, { raw: true, target: 'current' })
        else st.newTab(launch)
      }
      useStore.getState().loadAccounts()
      useStore.setState({ sync: await window.masaki.sync.state() })
      useStore.setState({ update: await window.masaki.update.state() })
      // Окна, что уже ждали ответа, пока интерфейса не было (ключи доступа).
      useStore.setState({ pkPrompts: await window.masaki.passkeys.prompts() })
      const asks = await window.masaki.devices.displayAsks().then((display) => window.masaki.devices.deviceAsks().then((device) => ({ display, device })))
      useStore.setState({ displayAsks: asks.display, deviceAsks: asks.device, authAsks: await window.masaki.devices.authAsks() })
      window.masaki.tray.uiReady?.()
    })()
    // Запасной путь для хоткеев: обычно их ловит главный процесс и до окна они не доходят.
    const onKey = (e: KeyboardEvent): void => {
      if (!e.defaultPrevented && e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        const st = useStore.getState()
        if (st.autofill || st.siteInfo) {
          e.preventDefault()
          handleCommand({ type: 'escape' })
          return
        }
        if (
          st.printTarget ||
          st.glance ||
          st.snap ||
          st.menu ||
          st.palette.open ||
          st.popover ||
          st.find.open ||
          st.jsDialogs.length > 0 ||
          st.pkPrompts.length > 0 ||
          st.authAsks.length > 0 ||
          st.deviceAsks.length > 0 ||
          st.displayAsks.length > 0 ||
          (st.active()?.kind === 'web' && st.active()?.loading)
        ) {
          e.preventDefault()
          handleCommand({ type: 'escape' })
        }
        return
      }
      const c = commandFor({ code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey })
      if (!c) return
      e.preventDefault()
      handleCommand(c)
    }
    window.addEventListener('keydown', onKey)
    // Боковые кнопки мыши над самим интерфейсом (над страницей их ловит preload/guest.ts, мимо app-command).
    const onMouseUp = (e: MouseEvent): void => {
      if (e.isTrusted && !e.defaultPrevented && (e.button === 3 || e.button === 4)) window.masaki.navMouse(e.button === 3 ? 'back' : 'forward')
    }
    window.addEventListener('mouseup', onMouseUp)
    // Своё меню для полей ввода интерфейса; у остального интерфейса меню нет.
    const onContext = (e: MouseEvent): void => {
      const t = e.target
      if (e.defaultPrevented) return
      e.preventDefault()
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) openInputMenu(e.clientX, e.clientY, t)
    }
    window.addEventListener('contextmenu', onContext)
    // Копирование в полях самого интерфейса (палитра, поиск, настройки) — та же плашка, что у страниц.
    const onCopy = (e: ClipboardEvent): void => {
      const t = document.activeElement
      let text = ''
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) {
        if (t.type === 'password') return
        text = t.value.slice(t.selectionStart ?? 0, t.selectionEnd ?? 0)
      } else text = window.getSelection()?.toString() ?? ''
      if (text.trim()) useStore.getState().showCopied({ title: e.type === 'cut' ? 'Вырезано' : 'Скопировано', text })
    }
    document.addEventListener('copy', onCopy)
    document.addEventListener('cut', onCopy)
    // Неудачный внутренний перенос (вкладка/плитка мимо цели или сброс на подложку scrim) не уводит окно на URL.
    const onDragStart = (e: DragEvent): void => {
      if (e.isTrusted && !e.defaultPrevented) window.masaki.dnd.start()
    }
    const onDrop = (e: DragEvent): void => {
      if (e.defaultPrevented) return
      const target = e.target instanceof Element ? e.target : null
      if (e.dataTransfer?.types.includes('application/x-masaki-reorder') || target?.closest('.scrim, .pop-scrim, .cm-scrim')) {
        e.preventDefault()
      }
    }
    const onDragEnd = (e: DragEvent): void => {
      if (e.isTrusted) window.masaki.dnd.end()
      window.dispatchEvent(new CustomEvent('masaki:drag-end'))
    }
    window.addEventListener('dragstart', onDragStart)
    window.addEventListener('drop', onDrop)
    window.addEventListener('dragend', onDragEnd, true)
    const offs = [
      () => window.removeEventListener('dragstart', onDragStart),
      () => window.removeEventListener('drop', onDrop),
      () => window.removeEventListener('dragend', onDragEnd, true),
      () => window.removeEventListener('contextmenu', onContext),
      () => document.removeEventListener('copy', onCopy),
      () => document.removeEventListener('cut', onCopy),
      window.masaki.onCopied((c) => useStore.getState().showCopied(c)),
      window.masaki.onPageMenu(openPageMenu),
      window.masaki.permissions.onPrompt((p) => useStore.getState().addPermission(p)),
      window.masaki.permissions.onDismiss((id) => useStore.getState().dropPermission(id)),
      () => window.removeEventListener('keydown', onKey),
      startDiscordPresence(),
      startMagnet(),
      () => window.removeEventListener('mouseup', onMouseUp),
      window.masaki.onCommand(handleCommand),
      window.masaki.tray.onPowerMode((mode) => useStore.getState().setPowerMode(mode)),
      window.masaki.downloads.onUpdate((d) => useStore.getState().upsertDownload(d)),
      window.masaki.win.onState((st) => {
        if (!st.fullscreen && document.fullscreenElement) {
          void document.exitFullscreen().catch(() => undefined)
        }
        useStore.setState((prev) =>
          !st.fullscreen && prev.htmlFullscreen
            ? { winMaximized: st.maximized, htmlFullscreen: false }
            : { winMaximized: st.maximized }
        )
      }),
      // Синхронизация: пришедшие с Диска настройки и история просто встают в состояние (без отправки обратно).
      window.masaki.settings.onChanged((settings) => useStore.setState({ settings })),
      window.masaki.history.onChanged((history) => useStore.setState({ history })),
      window.masaki.sync.onState((sync) => useStore.setState({ sync })),
      window.masaki.update.onState((update) => useStore.setState({ update })),
      window.masaki.passwords.onOffer((o) =>
        useStore.setState((st) => ({ pwOffers: [...st.pwOffers.filter((x) => x.id !== o.id), o] }))
      ),
      // Панель загрузок открылась сама при скачивании — убираем её, иначе первый клик по плашке уйдёт в неё.
      window.masaki.passwords.onCsv((c) =>
        useStore.setState((st) => ({ pwCsv: [...st.pwCsv, c], popover: st.popover === 'downloads' ? null : st.popover }))
      ),
      window.masaki.passwords.onChanged(() => useStore.setState((st) => ({ pwRev: st.pwRev + 1 }))),
      window.masaki.autofill.onChanged(() => useStore.setState((st) => ({ pwRev: st.pwRev + 1 }))),
      window.masaki.passkeys.onChanged(() => useStore.setState((st) => ({ pwRev: st.pwRev + 1 }))),
      window.masaki.passkeys.onPrompt((p) => useStore.setState((st) => ({ pkPrompts: [...st.pkPrompts.filter((x) => x.id !== p.id), p] }))),
      window.masaki.passkeys.onPromptClose((id) => useStore.setState((st) => ({ pkPrompts: st.pkPrompts.filter((x) => x.id !== id) }))),
      window.masaki.jsDialogs.onShow((d) => useStore.setState((st) => ({ jsDialogs: [...st.jsDialogs.filter((x) => x.id !== d.id), d] }))),
      window.masaki.jsDialogs.onClose((id) => useStore.setState((st) => ({ jsDialogs: st.jsDialogs.filter((x) => x.id !== id) }))),
      window.masaki.devices.onDisplayAsk((a) => useStore.setState((st) => ({ displayAsks: [...st.displayAsks.filter((x) => x.id !== a.id), a] }))),
      window.masaki.devices.onDisplayDismiss?.((id) => useStore.setState((st) => ({ displayAsks: st.displayAsks.filter((x) => x.id !== id) }))),
      window.masaki.devices.onDeviceAsk((a) => useStore.setState((st) => ({ deviceAsks: [...st.deviceAsks.filter((x) => x.id !== a.id), a] }))),
      window.masaki.devices.onDeviceDismiss?.((id) => useStore.setState((st) => ({ deviceAsks: st.deviceAsks.filter((x) => x.id !== id) }))),
      window.masaki.devices.onAuthAsk((a) => useStore.setState((st) => ({ authAsks: [...st.authAsks.filter((x) => x.id !== a.id), a] }))),
      window.masaki.devices.onAuthDismiss?.((id) => useStore.setState((st) => ({ authAsks: st.authAsks.filter((x) => x.id !== id) }))),
      window.masaki.cert?.onRevoked?.((host) => {
        const target = host.trim().toLowerCase()
        if (!target) return
        useStore.setState((st) => {
          let changed = false
          const tabs = st.tabs.map((t) => {
            if (!t.certBypassed || t.kind !== 'web') return t
            if (hostOf(t.url).toLowerCase() !== target) {
              try {
                if (new URL(t.url).hostname.toLowerCase() !== target) return t
              } catch {
                return t
              }
            }
            changed = true
            return { ...t, certBypassed: false }
          })
          return changed ? { tabs } : {}
        })
      })
    ].filter((off): off is () => void => typeof off === 'function')
    return () => offs.forEach((off) => off())
  }, [])

  // Если вкладка с HTML5 fullscreen закрылась, переключилась или уснула — гарантированно снимаем .htmlfs,
  // Chromium top-layer document.fullscreenElement (иначе скрытый <webview> перехватывает все клики по сайдбару!) и fullscreen окна.
  const fsTabRef = useRef<string | null>(null)
  useEffect(() => {
    const leaveHtmlFullscreen = (prevTabId: string | null): void => {
      if (prevTabId) {
        const view = wv(prevTabId)
        if (view) {
          void view.executeJavaScript('document.fullscreenElement && document.exitFullscreen()', true).catch(() => undefined)
        }
      }
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined)
      }
      useStore.setState({ htmlFullscreen: false })
      window.masaki.win.setFullScreen(false)
    }
    if (!htmlFullscreen) {
      fsTabRef.current = null
      return
    }
    if (!activeWebAlive) {
      const prev = fsTabRef.current
      fsTabRef.current = null
      leaveHtmlFullscreen(prev)
      return
    }
    if (fsTabRef.current === null) {
      fsTabRef.current = activeId
      return
    }
    if (activeId !== fsTabRef.current) {
      const prev = fsTabRef.current
      fsTabRef.current = null
      leaveHtmlFullscreen(prev)
    }
  }, [htmlFullscreen, activeId, activeWebAlive])

  // Картинка нужна и для фона, и для палитры «из обоев» (Material You, как на Pixel).
  // Своя картинка из файла важнее обоев Windows. В трее очищаем обои и blob-кэш, при возврате перечитываем за 1 декод.
  const wallpaperRev = useStore((s) => s.wallpaperRev)
  const inTray = powerMode === 'tray'
  const imageSource =
    background === 'custom'
      ? 'custom'
      : background === 'wallpaper' || palette === 'wallpaper'
        ? 'windows'
        : null
  useEffect(() => {
    if (!imageSource || inTray) {
      setWallpaper(null)
      setPreblurredWall(null)
      setWallUnavailable(false)
      if (inTray) clearBlurredWallCache()
      if (!imageSource) setDynamic(null)
      return
    }
    let alive = true
    setWallUnavailable(false)
    const load = imageSource === 'custom' ? window.masaki.customWallpaper() : window.masaki.wallpaper()
    void load.then(async (w) => {
      if (!alive) return
      if (!w) {
        setWallpaper(null)
        setPreblurredWall(null)
        setDynamic(null)
        setWallUnavailable(true)
        return
      }
      const img = await decodeImage(w)
      if (!alive) return
      const dyn = img ? paletteFromLoadedImage(img) : null
      let baked: string | null = null
      if (!appMode && bgRef.current !== 'shapes' && !w.startsWith('data:image/gif')) {
        const key = wallCacheKey(w, glassRef.current)
        const cached = blurredWallCache.get(key)
        baked = cached ?? (img ? bakeBlurredFromImage(img, key, glassRef.current) : null)
      }
      if (!alive) return
      setWallpaper(w)
      setDynamic(dyn)
      setPreblurredWall(baked)
      setWallUnavailable(false)
    })
    return () => {
      alive = false
    }
  }, [imageSource, wallpaperRev, inTray, appMode])

  useEffect(() => {
    if (appMode || background === 'shapes' || !wallpaper || inTray || wallpaper.startsWith('data:image/gif')) {
      setPreblurredWall(null)
      return
    }
    const key = wallCacheKey(wallpaper, glassLevel)
    const hit = blurredWallCache.get(key)
    if (hit) {
      setPreblurredWall(hit)
      return
    }
    let alive = true
    void bakeBlurredWallpaper(wallpaper, glassLevel).then((baked) => {
      if (alive) setPreblurredWall(baked)
    })
    return () => {
      alive = false
    }
  }, [wallpaper, background, glassLevel, inTray, appMode])

  useLayoutEffect(() => {
    applyTokens(document.documentElement, tokensFor(palette, dark, dynamic, customColor))
    // YouCloud во вкладках берёт тему браузера: сменилась палитра или светлота — и у него тоже.
    sendYouCloudTheme()
  }, [palette, customColor, dark, dynamic, glassExclude])

  // Сворачивание панели: страница сразу встаёт на новое место (один пересчёт вёрстки сайта),
  // а плавность даёт сдвиг уже готовой картинки — его считает видеокарта.
  useLayoutEffect(() => {
    const before = takeStageBefore()
    const stage = document.querySelector<HTMLElement>('.stage')
    const app = document.querySelector<HTMLElement>('.app')
    if (!before || !stage || !app) return
    const after = stage.getBoundingClientRect()
    const dx = before.left - after.left
    if (!dx) return
    app.classList.add('animating')
    const anim = stage.animate([{ transform: `translateX(${dx}px)` }, { transform: 'translateX(0)' }], {
      duration: 520,
      easing: 'cubic-bezier(0.38, 1.21, 0.22, 1)'
    })
    anim.onfinish = anim.oncancel = () => app.classList.remove('animating')
  }, [sidebarCollapsed, cleanView])

  // Аддон «Прозрачные сайты»: включили, выключили или сменили силу — применяем ко всем вкладкам (кроме PWA appMode).
  // В режиме «как у панели» шапки сайтов красятся цветом панели — он меняется вместе с темой.
  const glassKey = `${glassEnabled}|${glassStrength}|${glassMatch}|${glassExclude.join(',')}|${glassMatch ? `${dark}|${palette}|${customColor}|${dynamic ? 1 : 0}` : ''}`
  useEffect(() => {
    if (!booted || appMode) return
    const t = window.setTimeout(() => syncGlassAll(), 40)
    return () => window.clearTimeout(t)
  }, [glassKey, booted, dynamic, appMode])

  useEffect(() => {
    if (!activeId) return
    if (activeKind === 'web') {
      const el = document.querySelector<HTMLElement>(`webview[data-tab="${activeId}"]`)
      el?.focus()
      // Расширениям — какая вкладка активна (chrome.tabs, состояние кнопок). Не готов webview — скажет WebView.
      try {
        const id = wv(activeId)?.getWebContentsId()
        if (id) window.masaki.extensions.activeTab(id)
      } catch {
        // webview ещё не готов
      }
    } else {
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      window.focus()
    }
  }, [activeId, activeKind])
  // Архив: раз в 10 минут убираем вкладки, которые давно не открывали (если включено в настройках).
  useEffect(startTabMemory, [])
  useEffect(() => {
    const t = window.setInterval(() => {
      if (useStore.getState().powerMode !== 'tray') useStore.getState().archiveStale()
    }, 10 * 60_000)
    return () => window.clearInterval(t)
  }, [])

  if (!booted || !activeKind) return <div className={'app ' + (dark ? 'dark' : 'light')} />

  const isGifWall = !!wallpaper && wallpaper.startsWith('data:image/gif')
  const syncBaked =
    !appMode && background !== 'shapes' && wallpaper && !isGifWall && !inTray
      ? (blurredWallCache.get(wallCacheKey(wallpaper, glassLevel)) ?? null)
      : null
  const effectivePreblurred = syncBaked ?? preblurredWall
  const hasVisibleWall = !appMode && background !== 'shapes' && !!(effectivePreblurred || isGifWall)

  const cls = [
    'app',
    window.masaki.platform === 'darwin' ? 'mac' : '',
    dark ? 'dark' : 'light',
    'blur-' + glassLevel,
    sidebarCollapsed ? 'collapsed' : '',
    maximized ? 'max' : '',
    capSmall && sidebarCollapsed ? 'cap-small' : '',
    hasVisibleWall ? 'wallbg' : '',
    activeKind === 'newtab' ? 'on-ntp' : '',
    paletteOpen ? 'pal-open pal-src-' + paletteAnchor : '',
    window.masaki.incognito ? 'incognito' : '',
    htmlFullscreen ? 'htmlfs' : '',
    glanceOpen ? 'glance-open' : '',
    cleanView ? 'clean-view' : '',
    inTray ? 'in-tray' : '',
    powerMode !== 'active' ? 'win-hidden' : ''
  ].join(' ')

  return (
    <div className={cls + (appMode ? ' app-mode' : '')}>
      {!appMode && <MemoMorphKeyframes />}
      {!appMode && !inTray && (
        <Background
          mode={background}
          wallpaper={background !== 'shapes' ? wallpaper : null}
          preblurred={effectivePreblurred}
          unavailable={wallUnavailable}
        />
      )}
      <div className="lay">
        {!appMode && (
          <div className="side-wrap">
            <Sidebar />
          </div>
        )}
        <div className="stage">
          <StageCard appMode={appMode} dark={dark} hasWallpaper={hasVisibleWall} />
          <SwipeArrow />
          {findOpen && activeKind === 'web' && <FindBar />}
          <PermissionBar />
          <PasswordBar />
          <PasskeySheet />
          <PageDialog />
          <DisplaySheet />
          <DeviceSheet />
          <AuthSheet />
          {!appMode && <ExtInstallSheet />}
          <CopyToast />
          {!appMode && <Dock />}
        </div>
      </div>
      {!appMode && <TopDragHandle />}
      {!appMode && paletteOpen && <Palette />}
      {!appMode && <Glance />}
      {!appMode && <SiteInfoSheet />}
      {!appMode && <TabPreview />}
      {!appMode && <SnapPicker />}
      <AutofillMenu />
      {!appMode && <Popover />}
      {printTarget && <PrintModal target={printTarget} />}
      <ContextMenu />
    </div>
  )
}

export function App(): React.JSX.Element {
  return (
    <AppErrorBoundary>
      <AppInner />
    </AppErrorBoundary>
  )
}
