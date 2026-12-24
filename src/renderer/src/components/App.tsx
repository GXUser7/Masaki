import { useEffect, useLayoutEffect, useMemo, useState } from 'react'
import type { GlassLevel } from '../../../shared/types'
import { sendYouCloudTheme, startDiscordPresence, youcloudTransparent } from '../lib/youcloud'
import { startTabMemory } from '../lib/tabMemory'
import { handleCommand } from '../actions'
import { commandFor } from '../../../shared/shortcuts'
import { shapes } from '../lib/shapes'
import { applyTokens, paletteFromImage, tokensFor, type PalettePair } from '../lib/theme'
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

/**
 * Запекаем размытые обои один раз на компактном canvas (320–480px) вместо живого GPU filter: blur(39px)
 * на 2K-текстуре: экономит ~50–90 МБ видеопамяти и убирает тяжелые FBO-проходы композитора.
 */
async function bakeBlurredWallpaper(src: string, glass: GlassLevel): Promise<string | null> {
  if (!src || src.startsWith('data:image/gif')) return null
  const key = `${src.length}:${src.slice(0, 48)}:${src.slice(-24)}:${glass}`
  const hit = blurredWallCache.get(key)
  if (hit) return hit
  return await new Promise<string | null>((resolve) => {
    const img = new Image()
    img.decoding = 'async'
    img.onload = () => {
      try {
        const spec =
          glass === 's'
            ? { width: 480, blur: 3.0 }
            : glass === 'm'
              ? { width: 384, blur: 5.2 }
              : { width: 320, blur: 8.0 }
        const cw = Math.min(spec.width, Math.max(120, img.naturalWidth || spec.width))
        const ratio = img.naturalWidth > 0 ? img.naturalHeight / img.naturalWidth : 9 / 16
        const ch = Math.max(64, Math.min(480, Math.round(cw * ratio)))
        const pad = Math.ceil(spec.blur * 2.4)
        const c = document.createElement('canvas')
        c.width = cw
        c.height = ch
        const ctx = c.getContext('2d', { alpha: false })
        if (!ctx) return resolve(null)
        ctx.filter = `blur(${spec.blur}px) saturate(1.1)`
        ctx.drawImage(img, -pad, -pad, cw + pad * 2, ch + pad * 2)
        const out = c.toDataURL('image/jpeg', 0.9)
        if (blurredWallCache.size >= 6) {
          const first = blurredWallCache.keys().next().value
          if (first) blurredWallCache.delete(first)
        }
        blurredWallCache.set(key, out)
        resolve(out)
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = src
  })
}

function Background({
  wallpaper,
  preblurred
}: {
  wallpaper: string | null
  preblurred: string | null
}): React.JSX.Element {
  return (
    <div className="wall" aria-hidden="true">
      {preblurred ? (
        <>
          <img className="wall-img preblurred" src={preblurred} alt="" decoding="async" />
          <div className="wall-tint" />
        </>
      ) : wallpaper ? (
        <>
          <img className="wall-img" src={wallpaper} alt="" decoding="async" />
          <div className="wall-tint" />
        </>
      ) : (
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
      )}
    </div>
  )
}

export function App(): React.JSX.Element {
  const booted = useStore((s) => s.booted)
  const settings = useStore((s) => s.settings)
  const tabs = useStore((s) => s.tabs)
  const activeId = useStore((s) => s.activeId)
  const paletteOpen = useStore((s) => s.palette.open)
  const paletteAnchor = useStore((s) => s.palette.anchor)
  const findOpen = useStore((s) => s.find.open)
  const htmlFullscreen = useStore((s) => s.htmlFullscreen)
  const cleanView = useStore((s) => s.cleanView)
  const printTarget = useStore((s) => s.printTarget)
  const maximized = useStore((s) => s.winMaximized)
  const split = useStore((s) => s.split)
  const powerMode = useStore((s) => s.powerMode)
  // Страница меняет высоту вместе с началом перетекания дока, а не после него (так просил пользователь).
  const capSmall = useStore((s) => s.capsuleSmall)
  const systemDark = useSystemDark()
  const dark = settings.scheme === 'dark' || (settings.scheme === 'system' && systemDark)
  const [wallpaper, setWallpaper] = useState<string | null>(null)
  const [preblurredWall, setPreblurredWall] = useState<string | null>(null)
  const [dynamic, setDynamic] = useState<PalettePair | null>(null)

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
    })()
    // Запасной путь для хоткеев: обычно их ловит главный процесс и до окна они не доходят.
    const onKey = (e: KeyboardEvent): void => {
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
      window.masaki.win.onState((st) => useStore.setState({ winMaximized: st.maximized })),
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
      window.masaki.devices.onDeviceAsk((a) => useStore.setState((st) => ({ deviceAsks: [...st.deviceAsks.filter((x) => x.id !== a.id), a] }))),
      window.masaki.devices.onAuthAsk((a) => useStore.setState((st) => ({ authAsks: [...st.authAsks.filter((x) => x.id !== a.id), a] })))
    ]
    return () => offs.forEach((off) => off())
  }, [])

  // Картинка нужна и для фона, и для палитры «из обоев» (Material You, как на Pixel).
  // Своя картинка из файла важнее обоев Windows.
  const wallpaperRev = useStore((s) => s.wallpaperRev)
  const imageSource =
    settings.background === 'custom'
      ? 'custom'
      : settings.background === 'wallpaper' || settings.palette === 'wallpaper'
        ? 'windows'
        : null
  useEffect(() => {
    if (!imageSource) {
      setWallpaper(null)
      setPreblurredWall(null)
      return
    }
    let alive = true
    const load = imageSource === 'custom' ? window.masaki.customWallpaper() : window.masaki.wallpaper()
    void load.then(async (w) => {
      if (!alive) return
      setWallpaper(w)
      setDynamic(w ? await paletteFromImage(w) : null)
    })
    return () => {
      alive = false
    }
  }, [imageSource, wallpaperRev])

  useEffect(() => {
    if (settings.background === 'shapes' || !wallpaper || powerMode === 'tray') {
      setPreblurredWall(null)
      return
    }
    let alive = true
    void bakeBlurredWallpaper(wallpaper, settings.glass).then((baked) => {
      if (alive) setPreblurredWall(baked)
    })
    return () => {
      alive = false
    }
  }, [wallpaper, settings.background, settings.glass, powerMode])

  useLayoutEffect(() => {
    applyTokens(document.documentElement, tokensFor(settings.palette, dark, dynamic, settings.customColor))
    // YouCloud во вкладках берёт тему браузера: сменилась палитра или светлота — и у него тоже.
    sendYouCloudTheme()
  }, [settings.palette, settings.customColor, dark, dynamic, settings.addons.glass.exclude])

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
  }, [settings.sidebarCollapsed, cleanView])

  // Аддон «Прозрачные сайты»: включили, выключили или сменили силу — применяем ко всем вкладкам.
  // В режиме «как у панели» шапки сайтов красятся цветом панели — он меняется вместе с темой.
  const g = settings.addons.glass
  const glassKey = `${g.enabled}|${g.strength}|${g.match}|${g.exclude.join(',')}|${g.match ? `${dark}|${settings.palette}|${settings.customColor}|${dynamic ? 1 : 0}` : ''}`
  useEffect(() => {
    if (booted) syncGlassAll()
  }, [glassKey, booted, dynamic])

  const active = tabs.find((t) => t.id === activeId) ?? tabs[0]
  const activeKind = active?.kind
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

  // Webview рисуем в порядке создания: перестановка узла в DOM перезагрузила бы страницу.
  const webTabs = useMemo(
    () => tabs.filter((t) => t.kind === 'web' && !t.sleeping).sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1))),
    [tabs]
  )

  if (!booted || !active) return <div className={'app ' + (dark ? 'dark' : 'light')} />

  // Прозрачный режим YouCloud оставляет обои открытыми; стекло рисуется только под его карточками.
  const yc = active.kind === 'web' && youcloudTransparent(active.url)
  const cls = [
    'app',
    window.masaki.platform === 'darwin' ? 'mac' : '',
    dark ? 'dark' : 'light',
    'blur-' + settings.glass,
    settings.sidebarCollapsed ? 'collapsed' : '',
    maximized ? 'max' : '',
    capSmall && settings.sidebarCollapsed ? 'cap-small' : '',
    settings.background !== 'shapes' && wallpaper ? 'wallbg' : '',
    active.kind === 'newtab' ? 'on-ntp' : '',
    paletteOpen ? 'pal-open pal-src-' + paletteAnchor : '',
    window.masaki.incognito ? 'incognito' : '',
    htmlFullscreen ? 'htmlfs' : '',
    cleanView ? 'clean-view' : '',
    active.loading ? 'tab-loading' : '',
    powerMode === 'tray' ? 'in-tray' : '',
    powerMode !== 'active' ? 'win-hidden' : ''
  ].join(' ')

  // Две вкладки рядом показываются, только когда активна одна из них.
  const sp = split && (split.a === active.id || split.b === active.id) ? split : null
  const clearYouCloud = yc || !!(sp && tabs.some((t) => (t.id === sp.a || t.id === sp.b) && youcloudTransparent(t.url)))
  // YouCloud в прозрачном режиме подчиняется тем же настройкам стекла и прозрачности, что указал пользователь.
  const ycMatch = clearYouCloud && settings.addons.glass.match
  const ycCustom = clearYouCloud && !settings.addons.glass.match
  const siteGlassy = active.kind === 'web' && !!active.glassBg && !clearYouCloud
  const siteMatch = active.kind === 'web' && matchesPanel(active.glassBg, dark) && !clearYouCloud
  const cardGlassy = siteGlassy || clearYouCloud
  const cardMatch = siteMatch || ycMatch
  const cardStyle: React.CSSProperties | undefined = ycCustom
    ? ({ '--page-bg': `color-mix(in srgb, var(--wall) ${100 - settings.addons.glass.opacity}%, transparent)` } as React.CSSProperties)
    : siteGlassy && !siteMatch
      ? ({ '--page-bg': `rgba(${active.glassBg}, ${(100 - settings.addons.glass.opacity) / 100})` } as React.CSSProperties)
      : undefined
  const pane = (id: string): 'a' | 'b' | undefined => (sp ? (sp.a === id ? 'a' : sp.b === id ? 'b' : undefined) : undefined)
  // Новая вкладка с картинкой фона: картинка чёткая, как экран блокировки Pixel, а не серое пятно.
  const photo = active.kind === 'newtab' && settings.background !== 'shapes' && wallpaper

  const appMode = !!window.masaki.appUrl

  return (
    <div className={cls + (appMode ? ' app-mode' : '')}>
      {!appMode && <MorphKeyframes />}
      {!appMode && powerMode !== 'tray' && (
        <Background wallpaper={settings.background !== 'shapes' ? wallpaper : null} preblurred={preblurredWall} />
      )}
      <div className="lay">
        {!appMode && (
          <div className="side-wrap">
            <Sidebar />
          </div>
        )}
        <div className="stage">
          {!appMode && <TopDragHandle />}
          <main
            className={
              'card' +
              (active.kind === 'web' ? ' page' : ' glass') +
              (cardGlassy ? ' glassy' : '') +
              (cardMatch ? ' match' : '') +
              (photo ? ' photo' : '') +
              (sp ? ' split' : '')
            }
            style={cardStyle}
          >
            {(cardMatch || (active.kind !== 'web' && !photo)) && <Grain />}
            {webTabs.map((t) => (
              <WebView key={t.id} tab={t} active={t.id === active.id} pane={pane(t.id)} ratio={sp?.ratio ?? 0.5} />
            ))}
            {!appMode && <SplitDivider />}
            {!appMode && active.kind === 'newtab' && <NewTab />}
            {!appMode && active.kind === 'settings' && <SettingsPage />}
            {!appMode && active.kind === 'addons' && <AddonsPage />}
            {!appMode && active.kind === 'passwords' && <PasswordsPage />}
            {!appMode && active.kind === 'downloads' && <DownloadsPage />}
            {!appMode && active.kind === 'history' && <HistoryPage />}
            {active.kind === 'web' && active.error && <ErrorView tab={active} />}
          </main>
          <SwipeArrow />
          {findOpen && active.kind === 'web' && <FindBar />}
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
