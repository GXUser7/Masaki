import { createElement, useEffect, useRef, useState, type CSSProperties } from 'react'
import { goBack, goForward } from '../actions'
import { shapes } from '../lib/shapes'
import { hostOf } from '../lib/url'
import { registerGlanceWebview, useStore, wv, type Tab } from '../store'
import { useMediaArt } from '../lib/iconColor'
import { mediaAction } from '../lib/youcloud'
import { Icon } from './Icon'
import { Grain, ProgressRing, subscribeCursor, TabFav } from './parts'

const S = useStore.getState

// ---------- Кнопки окна и свои раскладки ----------

export function TopDragHandle(): React.JSX.Element | null {
  const htmlFullscreen = useStore((s) => s.htmlFullscreen)
  const paletteOpen = useStore((s) => s.palette.open)
  const printOpen = useStore((s) => !!s.printTarget)
  const [open, setOpen] = useState(false)
  const barRef = useRef<HTMLDivElement>(null)
  const useOsCursor = useRef(true)

  useEffect(() => {
    if (htmlFullscreen || paletteOpen || printOpen) setOpen(false)
  }, [htmlFullscreen, paletteOpen, printOpen])

  useEffect(() => {
    if (!open) {
      useOsCursor.current = true
      return
    }
    let alive = true
    useOsCursor.current = true
    const onBlur = (): void => setOpen(false)
    window.addEventListener('blur', onBlur)
    const isInside = (p: { x: number; y: number }, padX: number, padY: number): boolean => {
      const el = barRef.current
      if (!el || !el.isConnected) return false
      const r = el.getBoundingClientRect()
      return p.x >= r.left - padX && p.x <= r.right + padX && p.y >= -20 && p.y <= r.bottom + padY
    }
    // Сверяем реальный курсор сразу после коммита barRef: если мышь уже пролетела вниз в webview,
    // немедленно закрываем панель (а не отключаем поллинг), чтобы -webkit-app-region: drag не залип над сайтом.
    void window.masaki
      .cursor()
      .then((p) => {
        if (!alive) return
        if (!isInside(p, 24, 24)) setOpen(false)
      })
      .catch(() => {
        if (alive) useOsCursor.current = false
      })
    const unsubCursor = subscribeCursor((p) => {
      if (!alive || !useOsCursor.current) return
      if (!isInside(p, 14, 12)) setOpen(false)
    })
    return () => {
      alive = false
      window.removeEventListener('blur', onBlur)
      unsubCursor()
    }
  }, [open])

  if (htmlFullscreen) return null

  const triggerOpen = (): void => {
    if (paletteOpen || printOpen || open) return
    setOpen(true)
  }

  return (
    <div className={'top-drag' + (open ? ' open' : '')} aria-hidden="true">
      {!open ? (
        <div className="top-drag-hit" onPointerEnter={triggerOpen} onPointerMove={triggerOpen} />
      ) : (
        <div
          ref={barRef}
          className="top-drag-bar"
          title="Потяните, чтобы переместить окно · двойной клик — развернуть"
          onPointerLeave={() => {
            if (!useOsCursor.current) setOpen(false)
          }}
        >
          <div className="top-drag-vis">
            <span className="top-drag-pill" />
          </div>
        </div>
      )}
    </div>
  )
}

/** Кнопки окна: в шапке боковой панели или в конце капсулы. Задержка на «развернуть» — раскладки. */
export function WinButtons({ className = '' }: { className?: string }): React.JSX.Element {
  const maximized = useStore((s) => s.winMaximized)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const showSnap = (el: HTMLElement): void => {
    const r = el.getBoundingClientRect()
    const below = r.top < window.innerHeight / 2
    useStore.setState({ snap: { x: r.left + r.width / 2, y: below ? r.bottom + 8 : r.top - 8 } })
  }
  return (
    <span className={'wbtns ' + className}>
      <button className="ib wb" aria-label="Свернуть окно" title="Свернуть" onClick={() => window.masaki.win.minimize()}>
        <Icon name="minimize" />
      </button>
      <button
        className="ib wb"
        aria-label={maximized ? 'Восстановить окно' : 'Развернуть окно'}
        title={maximized ? 'Восстановить · подержи курсор — раскладки' : 'Развернуть · подержи курсор — раскладки'}
        onClick={() => {
          window.clearTimeout(timer.current)
          window.masaki.win.toggleMaximize()
        }}
        onPointerEnter={(e) => {
          const el = e.currentTarget
          window.clearTimeout(timer.current)
          timer.current = window.setTimeout(() => showSnap(el), 550)
        }}
        onPointerLeave={() => window.clearTimeout(timer.current)}
      >
        <Icon name={maximized ? 'restore' : 'maximize'} />
      </button>
      <button className="ib wb wb-x" aria-label="Закрыть окно" title="Закрыть" onClick={() => window.masaki.win.close()}>
        <Icon name="close" />
      </button>
    </span>
  )
}

type Zone = [number, number, number, number]
const layouts: Zone[][] = [
  [
    [0, 0, 0.5, 1],
    [0.5, 0, 0.5, 1]
  ],
  [
    [0, 0, 2 / 3, 1],
    [2 / 3, 0, 1 / 3, 1]
  ],
  [
    [0, 0, 1 / 3, 1],
    [1 / 3, 0, 1 / 3, 1],
    [2 / 3, 0, 1 / 3, 1]
  ],
  [
    [0, 0, 0.5, 0.5],
    [0.5, 0, 0.5, 0.5],
    [0, 0.5, 0.5, 0.5],
    [0.5, 0.5, 0.5, 0.5]
  ]
]

/** Свои раскладки окна в стиле Masaki: у самодельных кнопок Windows свои Snap Layouts не показывает. */
export function SnapPicker(): React.JSX.Element | null {
  const snap = useStore((s) => s.snap)
  const close = useRef<number | undefined>(undefined)
  useEffect(() => {
    if (!snap) return
    // Курсор так и не зашёл на раскладки — убираем их.
    close.current = window.setTimeout(() => useStore.setState({ snap: null }), 1600)
    return () => window.clearTimeout(close.current)
  }, [snap])
  if (!snap) return null
  const width = 300
  const left = Math.min(Math.max(8, snap.x - width / 2), window.innerWidth - width - 8)
  const below = snap.y < window.innerHeight / 2
  return (
    <div
      className="glass snap"
      style={below ? { left, top: snap.y, width } : { left, bottom: window.innerHeight - snap.y, width }}
      role="menu"
      aria-label="Раскладка окна"
      onPointerEnter={() => window.clearTimeout(close.current)}
      onPointerLeave={() => {
        close.current = window.setTimeout(() => useStore.setState({ snap: null }), 250)
      }}
    >
      <Grain />
      <span className="snap-h">Раскладка окна</span>
      <div className="snap-grid">
        {layouts.map((zones, i) => (
          <div key={i} className="snap-l">
            {zones.map(([x, y, w, h], j) => (
              <button
                key={j}
                className="snap-z"
                aria-label={`Раскладка ${i + 1}, часть ${j + 1}`}
                style={{ left: `${x * 100}%`, top: `${y * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` }}
                onClick={() => {
                  window.masaki.win.snap({ x, y, w, h })
                  useStore.setState({ snap: null })
                }}
              />
            ))}
          </div>
        ))}
      </div>
    </div>
  )
}

// ---------- Превью вкладки ----------

function ago(t?: number): string {
  if (!t) return ''
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return 'только что'
  if (m < 60) return `в фоне ${m} мин`
  const h = Math.round(m / 60)
  return h < 24 ? `в фоне ${h} ч` : `в фоне ${Math.round(h / 24)} дн`
}

export function TabPreview(): React.JSX.Element | null {
  const preview = useStore((s) => s.preview)
  const tab = useStore((s) => s.tabs.find((t) => t.id === s.preview?.tabId))
  const thumb = useStore((s) => (s.preview ? s.thumbs[s.preview.tabId] : undefined))
  if (!preview || !tab) return null
  // Над доком превью встаёт над вкладкой, в боковой панели — справа от неё.
  const top = preview.above ? Math.max(8, preview.y - 238) : Math.min(Math.max(8, preview.y - 40), window.innerHeight - 250)
  const left = preview.above ? Math.min(Math.max(8, preview.x - 144), window.innerWidth - 296) : preview.x
  return (
    <div className="glass tprev" style={{ left, top }} aria-hidden="true">
      <Grain />
      <div className="tprev-img">
        {thumb ? <img src={thumb} alt="" draggable={false} /> : <TabFav tab={tab} className="tprev-fav" />}
      </div>
      <div className="tprev-t">
        <b>{tab.title || hostOf(tab.url)}</b>
        <small>
          {hostOf(tab.url)}
          {tab.audible ? ' · играет звук' : tab.lastActive ? ' · ' + ago(tab.lastActive) : ''}
        </small>
      </div>
    </div>
  )
}

// ---------- Мини-плеер ----------

const DEEP_MEDIA_WALK = `const walk=(root,fn)=>{if(!root)return;const stack=[root];const seen=new Set();while(stack.length){const r=stack.pop();if(!r||seen.has(r))continue;seen.add(r);for(const m of r.querySelectorAll('video,audio'))fn(m);for(const el of r.querySelectorAll('*')){if(el.shadowRoot)stack.push(el.shadowRoot);if(el.tagName==='IFRAME'){try{if(el.contentDocument)stack.push(el.contentDocument)}catch{}}}}};`
const PAUSE_JS = `(()=>{${DEEP_MEDIA_WALK}walk(document,m=>{if(!m.paused){m.dataset.masakiPaused='1';m.pause()}})})()`
const PLAY_JS = `(()=>{${DEEP_MEDIA_WALK}const resumed=[];let first=null;walk(document,m=>{if(!first)first=m;if(m.dataset.masakiPaused){delete m.dataset.masakiPaused;resumed.push(m);Promise.resolve(m.play()).catch(()=>{})}});if(!resumed.length&&first)Promise.resolve(first.play()).catch(()=>{})})()`

function useBackgroundAudio() {
  const tab = useStore((s) => {
    const bg = s.tabs.filter(
      (t) =>
        t.id !== s.activeId &&
        t.kind === 'web' &&
        (t.audible || t.pausedByUs || (!!t.media?.title && t.media.playing))
    )
    return (
      bg.find((t) => (t.audible || (!!t.media?.title && t.media.playing)) && !t.pausedByUs) ??
      bg.find((t) => t.pausedByUs) ??
      bg[0]
    )
  })
  const playing = !!tab && (tab.audible || (!!tab.media?.title && tab.media.playing)) && !tab.pausedByUs
  const toggle = (): void => {
    if (!tab) return
    // У сайта свой плеер (Media Session) — пауза через него, как медиаклавишей: он сам
    // запомнит место, обновит кнопки и не сочтёт паузу ошибкой.
    if (tab.media) {
      mediaAction(tab, playing ? 'pause' : 'play')
      return
    }
    const el = wv(tab.id)
    if (!el) return
    void el.executeJavaScript(playing ? PAUSE_JS : PLAY_JS, true).catch(() => undefined)
    S().updateTab(tab.id, { pausedByUs: playing })
  }
  return { tab, playing, toggle }
}

const placeOf = (url: string): string => (url.startsWith('file:') ? 'файл на компьютере' : hostOf(url))

/** Где трек, от 0 до 1 (пока играет — раз в секунду); null — сайт не сообщает. */
function useMediaPos(tab: Tab | undefined, playing: boolean, visible: boolean): number | null {
  const position = tab?.media?.position
  const [now, setNow] = useState(() => Date.now())
  const frozenRef = useRef<{ tabId: string; duration: number; pos: number; at: number; value: number } | null>(null)

  useEffect(() => {
    if (!playing || !position || !visible) return
    setNow(Date.now())
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [playing, position, visible])

  if (!tab || !position) {
    frozenRef.current = null
    return null
  }
  const sameSnap =
    frozenRef.current &&
    frozenRef.current.tabId === tab.id &&
    frozenRef.current.duration === position.duration &&
    frozenRef.current.pos === position.position &&
    frozenRef.current.at === position.at

  if (playing) {
    const at = position.position + (Math.max(0, now - position.at) / 1000) * position.rate
    const value = Math.min(1, Math.max(0, at / position.duration))
    frozenRef.current = { tabId: tab.id, duration: position.duration, pos: position.position, at: position.at, value }
    return value
  }
  if (sameSnap && frozenRef.current) return frozenRef.current.value
  const value = Math.min(1, Math.max(0, position.position / position.duration))
  frozenRef.current = { tabId: tab.id, duration: position.duration, pos: position.position, at: position.at, value }
  return value
}

/** Волна M3 Expressive для шкалы трека: период 16 px, 20 циклов — плавно едет по GPU без скачков. */
const WAVY_LINE_PATH = (() => {
  const period = 16
  let d = 'M0 9'
  for (let i = 0; i < 20; i++) {
    const x = i * period
    d += `Q${x + 4} 3.8 ${x + 8} 9T${x + 16} 9`
  }
  return d
})()

/**
 * Шкала воспроизведения Material 3 Expressive: живая синусоида на пройденной части (на паузе
 * выравнивается в ровную линию), вертикальная капсула-бегунок с зазором и спокойная дорожка остатка.
 */
function WavyTimeline({ tab, p, playing }: { tab: Tab; p: number; playing: boolean }): React.JSX.Element {
  const position = tab.media?.position
  const seekable = !!position && !!tab.media?.actions.includes('seekto')
  const [drag, setDrag] = useState<number | null>(null)
  const shown = drag ?? p
  const ratioFrom = (el: HTMLElement, clientX: number): number => {
    const r = el.getBoundingClientRect()
    return r.width > 0 ? Math.min(1, Math.max(0, (clientX - r.left) / r.width)) : 0
  }
  return (
    <div
      className={'mp-wave' + (seekable ? ' seek' : '') + (playing ? ' playing' : '') + (drag !== null ? ' drag' : '')}
      style={{ '--mp-p': shown } as CSSProperties}
      role={seekable ? 'slider' : undefined}
      tabIndex={seekable ? 0 : undefined}
      aria-label={seekable ? 'Позиция трека' : undefined}
      aria-valuemin={seekable ? 0 : undefined}
      aria-valuemax={seekable ? 100 : undefined}
      aria-valuenow={seekable ? Math.round(shown * 100) : undefined}
      onKeyDown={(e) => {
        if (!seekable || !position) return
        let next: number | null = null
        if (e.key === 'ArrowRight' || e.key === 'ArrowUp') next = Math.min(1, shown + 0.05)
        else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') next = Math.max(0, shown - 0.05)
        else if (e.key === 'Home') next = 0
        else if (e.key === 'End') next = 1
        if (next === null) return
        e.preventDefault()
        mediaAction(tab, 'seekto', next * position.duration)
      }}
      onPointerDown={(e) => {
        if (!seekable || e.button !== 0) return
        try {
          e.currentTarget.setPointerCapture(e.pointerId)
        } catch {
          // указатель уже отпущен
          return
        }
        setDrag(ratioFrom(e.currentTarget, e.clientX))
      }}
      onPointerMove={(e) => {
        if (drag === null) return
        if ((e.buttons & 1) === 0) {
          setDrag(null)
          return
        }
        setDrag(ratioFrom(e.currentTarget, e.clientX))
      }}
      onPointerUp={(e) => {
        if (drag === null || !position) return
        const next = ratioFrom(e.currentTarget, e.clientX)
        setDrag(null)
        mediaAction(tab, 'seekto', next * position.duration)
      }}
      onPointerCancel={() => setDrag(null)}
      onLostPointerCapture={() => setDrag(null)}
    >
      <span className="mp-wave-done" aria-hidden="true">
        <svg className="mp-wave-svg" viewBox="0 0 320 18" preserveAspectRatio="none">
          <path d={WAVY_LINE_PATH} />
        </svg>
        <i className="mp-wave-flat" />
      </span>
      <span className="mp-wave-thumb" aria-hidden="true" />
      <span className="mp-wave-rest" aria-hidden="true" />
    </div>
  )
}

/** Звук в фоновой вкладке: что играет и кнопки прямо в панели, не надо искать, где играет.
 *  Сайт с Media Session (YouCloud, YouTube, SoundCloud…) даёт обложку, название и «следующий».
 *  dock — прозрачным стеклянным островом справа от капсулы в свёрнутом режиме. */
export function MiniPlayer({ dock = false }: { dock?: boolean }): React.JSX.Element | null {
  const sidebarCollapsed = useStore((s) => s.settings.sidebarCollapsed)
  const powerMode = useStore((s) => s.powerMode)
  const visible = sidebarCollapsed === !!dock && powerMode === 'active'
  const { tab, playing, toggle } = useBackgroundAudio()
  const m = tab?.media
  const art = useMediaArt(m?.artwork || undefined)
  const p = useMediaPos(tab, playing, visible)
  if (!tab) return null
  if (!m?.title) {
    return (
      <div className={(dock ? 'glass ' : '') + 'mplayer' + (dock ? ' dock' : '') + (playing ? ' playing' : '')}>
        {dock && <Grain />}
        <button className="mp-main" title="Перейти на вкладку" onClick={() => S().activate(tab.id)}>
          <TabFav tab={tab} />
          <span className="mp-t">
            <b>{tab.title || hostOf(tab.url)}</b>
            <small>
              <span className="eq" aria-hidden="true">
                <i />
                <i />
                <i />
              </span>
              {playing ? 'играет' : 'пауза'} · {placeOf(tab.url)}
            </small>
          </span>
        </button>
        <button className="mp-btn" aria-label={playing ? 'Пауза' : 'Продолжить'} onClick={toggle}>
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
      </div>
    )
  }
  const style = { '--mp-p': p ?? 0 } as CSSProperties
  const hasPrev = m.actions.includes('previoustrack')
  const hasNext = m.actions.includes('nexttrack')
  const artNode = m.artwork ? <img src={art ?? m.artwork} alt="" draggable={false} /> : <TabFav tab={tab} />

  // В доке — один стеклянный остров наравне с вкладками и капсулой; прогресс трека живёт в волнистом кольце обложки.
  if (dock) {
    return (
      <div className={'glass mplayer rich dock' + (playing ? ' playing' : '') + (p !== null ? ' has-prog' : '')} style={style}>
        <Grain />
        <button className="mp-art" title="Перейти на вкладку" onClick={() => S().activate(tab.id)}>
          {p !== null ? (
            <ProgressRing value={p} className="mp-ring">
              <span className="mp-ring-in">{artNode}</span>
            </ProgressRing>
          ) : (
            artNode
          )}
        </button>
        <button className="mp-main" title={m.title + (m.artist ? ' — ' + m.artist : '') + ' · перейти на вкладку'} onClick={() => S().activate(tab.id)}>
          <span className="mp-t">
            <b>{m.title}</b>
            <small>{m.artist || placeOf(tab.url)}</small>
          </span>
        </button>
        <div className="mp-ctl">
          {hasPrev && (
            <button className="mp-ib" aria-label="Предыдущий трек" title="Предыдущий трек" onClick={() => mediaAction(tab, 'previoustrack')}>
              <Icon name="skipPrev" />
            </button>
          )}
          <button className="mp-btn" aria-label={playing ? 'Пауза' : 'Продолжить'} onClick={toggle}>
            <Icon name={playing ? 'pause' : 'play'} />
          </button>
          {hasNext && (
            <button className="mp-ib" aria-label="Следующий трек" title="Следующий трек" onClick={() => mediaAction(tab, 'nexttrack')}>
              <Icon name="skipNext" />
            </button>
          )}
        </div>
      </div>
    )
  }

  // В боковой панели — карточка Material 3 Expressive: верх (обложка, трек, морф-кнопка) и нижняя волнистая шкала с переключением.
  return (
    <div className={'mplayer rich' + (playing ? ' playing' : '')} style={style}>
      <div className="mp-top">
        <button className="mp-art" title="Перейти на вкладку" onClick={() => S().activate(tab.id)}>
          {artNode}
        </button>
        <button className="mp-main" title={m.title + (m.artist ? ' — ' + m.artist : '') + ' · перейти на вкладку'} onClick={() => S().activate(tab.id)}>
          <span className="mp-t">
            <b>{m.title}</b>
            <small>{m.artist || placeOf(tab.url)}</small>
          </span>
        </button>
        <button className="mp-btn" aria-label={playing ? 'Пауза' : 'Продолжить'} onClick={toggle}>
          <Icon name={playing ? 'pause' : 'play'} />
        </button>
      </div>
      {(p !== null || hasPrev || hasNext) && (
        <div className="mp-bar">
          {hasPrev && (
            <button className="mp-ib" aria-label="Предыдущий трек" title="Предыдущий трек" onClick={() => mediaAction(tab, 'previoustrack')}>
              <Icon name="skipPrev" />
            </button>
          )}
          {p !== null ? <WavyTimeline tab={tab} p={p} playing={playing} /> : <span className="mp-sp" />}
          {hasNext && (
            <button className="mp-ib" aria-label="Следующий трек" title="Следующий трек" onClick={() => mediaAction(tab, 'nexttrack')}>
              <Icon name="skipNext" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

// ---------- Загрузка страницы ----------

/**
 * Заливка адресной капсулы — индикатор загрузки вместо волны по кромке страницы (она на сайте
 * смотрелась чужой). Точного процента webview не отдаёт, поэтому, как у настоящих индикаторов:
 * быстрый рывок до пятой части, потом ползёт к ~85 % и ждёт; готово — доезжает до края и гаснет.
 * Фазы ставим прямо в data-p (без перерисовок React), едет только transform — вёрстку не трогаем.
 * Состояние живёт в самом компоненте, а Chrome держит его с key = id вкладки: переключение
 * вкладок не «доезжает» чужую загрузку, а новая вкладка начинает с нуля.
 */
export function LoadFill({ loading }: { loading: boolean }): React.JSX.Element {
  const ref = useRef<HTMLSpanElement>(null)
  const ran = useRef(false) // загрузка шла при нас — её нужно довести до конца
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const timers: number[] = []
    // Чтение offsetWidth заставляет браузер посчитать стиль прежней фазы — иначе переход не стартует.
    const set = (p: string): void => {
      el.dataset.p = p
      void el.offsetWidth
    }
    const after = (ms: number, fn: () => void): void => {
      timers.push(window.setTimeout(fn, ms))
    }
    if (loading) {
      ran.current = true
      set('idle')
      set('start')
      after(480, () => set('crawl'))
    } else if (ran.current) {
      ran.current = false
      set('finish')
      after(220, () => set('fade'))
      after(620, () => set('idle'))
    }
    return () => timers.forEach((t) => window.clearTimeout(t))
  }, [loading])
  return (
    <span className="abar-fill" ref={ref} data-p="idle" aria-hidden="true">
      <i />
    </span>
  )
}

/** Кадры для морфинга форм: индикатор загрузки M3 Expressive перетекает из формы в форму. */
export function MorphKeyframes(): React.JSX.Element {
  const seq = [shapes.cookie9, shapes.sunny8, shapes.clover4, shapes.flower6, shapes.cookie9]
  const frames = seq.map((d, i) => `${(i * 100) / (seq.length - 1)}%{d:path("${d}")}`).join('')
  return <style>{`@keyframes m3morph{${frames}}`}</style>
}

// ---------- «Взгляд»: ссылка поверх страницы ----------

export function Glance(): React.JSX.Element | null {
  const url = useStore((s) => s.glance)
  const [current, setCurrent] = useState<string | null>(null)
  const [canvas, setCanvas] = useState<string>()
  const ref = useRef<HTMLElement | null>(null)
  useEffect(() => {
    setCurrent(url)
    setCanvas(undefined)
    const el = ref.current as Electron.WebviewTag | null
    if (!el) {
      registerGlanceWebview(null)
      return
    }
    registerGlanceWebview(el)
    const nav = (e: Event): void => setCurrent((e as Electron.DidNavigateEvent).url)
    const navInPage = (e: Event): void => {
      const ev = e as Electron.DidNavigateInPageEvent
      if (!ev.isMainFrame) return
      setCurrent(ev.url)
    }
    const message = (e: Event): void => {
      const m = e as Electron.IpcMessageEvent
      if (m.channel === 'pw:show') {
        // В Glance список автозаполнения не рисуется — сразу сбрасываем shown в госте, чтобы стрелки/Enter/Esc не глотались.
        try {
          el.send('pw:force-hide')
        } catch {
          // webview ещё не готов
        }
        return
      }
      const color = m.args[0]
      if (m.channel === 'page:canvas' && typeof color === 'string' && /^rgb\(\d{1,3},\s*\d{1,3},\s*\d{1,3}\)$/.test(color)) setCanvas(color)
    }
    el.addEventListener('ipc-message', message)
    el.addEventListener('did-navigate', nav)
    el.addEventListener('did-navigate-in-page', navInPage)
    return () => {
      el.removeEventListener('did-navigate', nav)
      el.removeEventListener('did-navigate-in-page', navInPage)
      el.removeEventListener('ipc-message', message)
      registerGlanceWebview(null)
    }
  }, [url])
  if (!url) return null
  const close = (): void => useStore.setState({ glance: null })
  const shown = current ?? url
  return (
    <div className="gl-layer">
      <button className="gl-scrim" aria-label="Закрыть взгляд" onClick={close} />
      <div className="glass gl-card" role="dialog" aria-label={'Взгляд: ' + hostOf(shown)}>
        <Grain />
        <div className="gl-bar">
          <Icon name={shown.startsWith('https:') ? 'lock' : 'globe'} />
          <span className="gl-host">{hostOf(shown)}</span>
          <span className="sp" />
          <button
            className="tonal gl-open"
            onClick={() => {
              close()
              S().newTab(shown)
            }}
          >
            <Icon name="openInNew" />
            Открыть вкладкой
          </button>
          <button className="ib" aria-label="Закрыть (Esc)" title="Закрыть · Esc" onClick={close}>
            <Icon name="close" />
          </button>
        </div>
        {createElement('webview', {
          ref,
          src: url,
          partition: window.masaki.partition || 'persist:frost',
          allowpopups: 'true',
          className: 'gl-wv',
          style: { '--site-canvas': canvas } as CSSProperties & { '--site-canvas'?: string }
        })}
      </div>
    </div>
  )
}

// ---------- Две вкладки рядом: ползунок ----------

export function SplitDivider(): React.JSX.Element | null {
  const split = useStore((s) => s.split)
  const visible = useStore((s) => !!s.split && (s.activeId === s.split.a || s.activeId === s.split.b))
  const stopResize = useRef<(() => void) | null>(null)
  useEffect(() => () => stopResize.current?.(), [])
  useEffect(() => {
    if (!split || !visible) stopResize.current?.()
  }, [split, visible])
  if (!split || !visible) return null
  return (
    <div className="split-div" style={{ left: `${split.ratio * 100}%` }}>
      <span
        className="split-grip"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Граница между вкладками"
        aria-valuemin={20}
        aria-valuemax={80}
        aria-valuenow={Math.round(split.ratio * 100)}
        onKeyDown={(e) => {
          let next: number | null = null
          if (e.key === 'ArrowLeft') next = Math.max(0.2, Math.round((split.ratio - 0.05) * 100) / 100)
          else if (e.key === 'ArrowRight') next = Math.min(0.8, Math.round((split.ratio + 0.05) * 100) / 100)
          else if (e.key === 'Home') next = 0.2
          else if (e.key === 'End') next = 0.8
          else if (e.key === 'Enter' || e.key === ' ') next = 0.5
          if (next === null) return
          e.preventDefault()
          useStore.setState((st) => (st.split ? { split: { ...st.split, ratio: next! } } : {}))
        }}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          const el = e.currentTarget
          const pointerId = e.pointerId
          const card = (el.closest('.card') as HTMLElement | null)?.getBoundingClientRect()
          if (!card || card.width <= 0) return
          stopResize.current?.()
          try {
            el.setPointerCapture(pointerId)
          } catch {
            return
          }
          document.querySelector('.app')?.classList.add('resizing')
          let done = false
          const stop = (): void => {
            if (done) return
            done = true
            stopResize.current = null
            window.removeEventListener('pointermove', move)
            window.removeEventListener('pointerup', up)
            window.removeEventListener('pointercancel', stop)
            window.removeEventListener('blur', stop)
            document.removeEventListener('visibilitychange', onHidden)
            el.removeEventListener('lostpointercapture', stop)
            if (el.hasPointerCapture?.(pointerId)) {
              try {
                el.releasePointerCapture(pointerId)
              } catch {
                // захват уже снят
              }
            }
            document.querySelector('.app')?.classList.remove('resizing')
          }
          const move = (ev: PointerEvent): void => {
            if (ev.pointerId !== pointerId) return
            if ((ev.buttons & 1) === 0) return stop()
            const ratio = Math.min(0.8, Math.max(0.2, (ev.clientX - card.left) / card.width))
            useStore.setState((st) => (st.split ? { split: { ...st.split, ratio } } : {}))
          }
          const up = (ev: PointerEvent): void => {
            if (ev.pointerId === pointerId) stop()
          }
          const onHidden = (): void => { if (document.hidden) stop() }
          stopResize.current = stop
          window.addEventListener('pointermove', move)
          window.addEventListener('pointerup', up)
          window.addEventListener('pointercancel', stop)
          window.addEventListener('blur', stop)
          document.addEventListener('visibilitychange', onHidden)
          el.addEventListener('lostpointercapture', stop)
        }}
      />
      <button className="split-x" aria-label="Убрать разделение экрана" title="Убрать разделение" onClick={() => S().closeSplit()}>
        <Icon name="close" />
      </button>
    </div>
  )
}

// ---------- Жест «назад» с тачпада ----------

const SWIPE_AT = 180

export function SwipeArrow(): React.JSX.Element | null {
  const swipe = useStore((s) => (s.swipe && s.swipe.tabId === s.activeId ? s.swipe : null))
  if (!swipe) return null
  const back = swipe.dx < 0
  const p = Math.min(1, Math.abs(swipe.dx) / SWIPE_AT)
  const t = S().active()
  if (back ? !t.canBack : !t.canFwd) return null
  return (
    <div
      className={'swipe ' + (back ? 'back' : 'fwd') + (p >= 1 ? ' ready' : '')}
      style={{ '--p': p } as React.CSSProperties}
      aria-hidden="true"
    >
      <Icon name={back ? 'back' : 'forward'} />
    </div>
  )
}

/** Конец жеста: дотянул до порога — назад или вперёд. */
export function finishSwipe(tabId: string, dx: number): void {
  useStore.setState({ swipe: null })
  if (S().activeId !== tabId || Math.abs(dx) < SWIPE_AT) return
  if (dx < 0) goBack()
  else goForward()
}
