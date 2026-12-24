import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AI_PORT,
  type AiControlState,
  type AppInfo,
  type BackgroundMode,
  type ChromeProfile,
  type ClockColor,
  type ClockSettings,
  type DefaultBrowserState,
  type GlassLevel,
  type Scheme,
  type Shortcut,
  type UpdateState,
  type WebHandler
} from '../../../shared/types'
import { handmadeIds, handmadeNames, hueOf, seedFromHue, seedPresets, swatchOf } from '../lib/theme'
import { moveTiles, tileKeys } from '../lib/reorder'
import { getSettingsProgress, patchSettingsProgress, pruneSettingsProgress, settingsDataCache } from '../lib/settingsCache'
import { useStore } from '../store'
import { Clock, clockStyles } from './Clock'
import { VirtualList, type RowAnim } from './FeedList'
import { Icon } from './Icon'
import { PasswordsSummary } from './PasswordsPage'
import { PermissionList } from './Permissions'
import { SyncSection } from './SyncSection'

// Строки списков настроек (.sc-item) фиксированной высоты — для O(1)-виртуализации и перетаскивания.
const SC_ROW_H = 52
const SC_ROW_GAP = 6
const SC_ROW_STEP = SC_ROW_H + SC_ROW_GAP

/** Предвычисленные трио-образцы всех палитр — не считаются заново при каждом рендере. */
const SWATCH_LIST = [...handmadeIds, ...Object.keys(seedPresets)].map((id) => ({
  id,
  name: handmadeNames[id as keyof typeof handmadeNames] ?? seedPresets[id].name,
  colors: swatchOf(id)
}))

function Seg<T extends string>({
  value,
  options,
  onChange,
  label
}: {
  value: T
  options: [T, string][]
  onChange: (v: T) => void
  label: string
}): React.JSX.Element {
  return (
    <div className="seg" role="radiogroup" aria-label={label}>
      {options.map(([v, name]) => (
        <button key={v} role="radio" aria-checked={v === value} className={v === value ? 'on' : ''} onClick={() => onChange(v)}>
          {v === value && <Icon name="check" />}
          {name}
        </button>
      ))}
    </div>
  )
}

function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }): React.JSX.Element {
  return (
    <button role="switch" aria-checked={on} aria-label={label} className={'switch' + (on ? ' on' : '')} onClick={() => onChange(!on)}>
      <span className="knob">{on && <Icon name="check" />}</span>
    </button>
  )
}

// ---------- Виртуализованные списки приложений и обработчиков ----------

const AppRow = memo(function AppRow({
  app: a,
  onShortcut,
  onRemove,
  animCls,
  animDelay,
  top
}: {
  app: AppInfo
  onShortcut: (id: string) => void
  onRemove: (id: string) => void
  animCls: string
  animDelay: number
  top: number
}): React.JSX.Element {
  return (
    <div
      className={'sc-item' + (animCls ? ' ' + animCls : '')}
      style={{ top, ...(animDelay ? { animationDelay: `${animDelay}ms` } : undefined) }}
    >
      {a.icon ? <img className="sc-ic" src={a.icon} alt="" draggable={false} /> : <Icon name="globe" />}
      <span className="sc-item-t">
        <b>{a.name}</b>
        <small>{a.url}</small>
      </span>
      <button
        className="ib"
        aria-label={`Открыть «${a.name}»`}
        title="Открыть окно приложения"
        onClick={() => void window.masaki.apps.install(a.url, a.name)}
      >
        <Icon name="openInNew" />
      </button>
      <button
        className="ib"
        aria-label={`Ярлык «${a.name}» на рабочем столе`}
        title="Ярлык на рабочем столе"
        onClick={() => onShortcut(a.id)}
      >
        <Icon name="download" />
      </button>
      <button className="ib" aria-label={`Удалить «${a.name}»`} title="Удалить приложение" onClick={() => onRemove(a.id)}>
        <Icon name="delete" />
      </button>
    </div>
  )
})

const appKey = (a: AppInfo): string => a.id

/** Установленные приложения-сайты: окно без интерфейса Masaki, свои куки и входы. */
const AppsSection = memo(function AppsSection({
  scrollRef
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const [apps, setApps] = useState<AppInfo[] | null>(() => settingsDataCache.apps)
  const [msg, setMsg] = useState<string | null>(null)
  const reload = useCallback((): void => {
    void window.masaki.apps.list().then((next) => {
      settingsDataCache.apps = next
      setApps(next)
    })
  }, [])
  useEffect(reload, [reload])

  const makeShortcut = useCallback((id: string): void => {
    void window.masaki.apps.shortcut(id).then((r) => setMsg(r.ok ? 'Ярлык создан на рабочем столе.' : (r.error ?? null)))
  }, [])

  const removeApp = useCallback(
    (id: string): void => {
      window.masaki.apps.remove(id)
      setApps((prev) => {
        const next = prev ? prev.filter((x) => x.id !== id) : prev
        settingsDataCache.apps = next
        return next
      })
      reload()
    },
    [reload]
  )

  const renderRow = useCallback(
    (a: AppInfo, _i: number, anim: RowAnim, top: number) => (
      <AppRow key={a.id} app={a} onShortcut={makeShortcut} onRemove={removeApp} animCls={anim.cls} animDelay={anim.delay} top={top} />
    ),
    [makeShortcut, removeApp]
  )

  return (
    <section>
      <h2>Приложения</h2>
      <p className="hint">
        Сайты в собственных окнах — как «Установить приложение» в Chrome: без панели и вкладок, но с общими куками
        и входами. Ставятся из меню страницы: правый клик → «Установить как приложение…».
      </p>
      {msg && <p className="hint ci-done">{msg}</p>}
      {apps === null ? (
        <p className="hint">Читаю…</p>
      ) : apps.length === 0 ? (
        <p className="hint">Пока ничего не установлено.</p>
      ) : (
        <div className="sc-edit">
          <VirtualList scrollRef={scrollRef} items={apps} rowHeight={SC_ROW_H} rowGap={SC_ROW_GAP} itemKey={appKey} renderRow={renderRow} />
        </div>
      )}
    </section>
  )
})

const HandlerRow = memo(function HandlerRow({
  h,
  onRemove,
  animCls,
  animDelay,
  top
}: {
  h: WebHandler
  onRemove: (scheme: string, origin: string) => void
  animCls: string
  animDelay: number
  top: number
}): React.JSX.Element {
  return (
    <div
      className={'sc-item' + (animCls ? ' ' + animCls : '')}
      style={{ top, ...(animDelay ? { animationDelay: `${animDelay}ms` } : undefined) }}
    >
      <Icon name="globe" />
      <span className="sc-item-t">
        <b>{h.scheme}</b>
        <small>
          {h.origin}
          {h.name ? ` · ${h.name}` : ''}
        </small>
      </span>
      <button
        className="ib"
        aria-label={`Убрать обработчик ${h.scheme}`}
        title="Убрать обработчик"
        onClick={() => onRemove(h.scheme, h.origin)}
      >
        <Icon name="delete" />
      </button>
    </div>
  )
})

const handlerKey = (h: WebHandler): string => h.scheme + '\0' + h.origin

/** Схемы web+…, обработчиками которых сайты себя назначили (navigator.registerProtocolHandler). */
const HandlersSection = memo(function HandlersSection({
  scrollRef
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const [list, setList] = useState<WebHandler[] | null>(() => settingsDataCache.handlers)
  const reload = useCallback((): void => {
    void window.masaki.handlers.list().then((next) => {
      settingsDataCache.handlers = next
      setList(next)
    })
  }, [])
  useEffect(reload, [reload])

  const removeHandler = useCallback(
    (scheme: string, origin: string): void => {
      window.masaki.handlers.remove(scheme, origin)
      setList((prev) => {
        const next = prev ? prev.filter((x) => !(x.scheme === scheme && x.origin === origin)) : prev
        settingsDataCache.handlers = next
        return next
      })
      reload()
    },
    [reload]
  )

  const renderRow = useCallback(
    (h: WebHandler, _i: number, anim: RowAnim, top: number) => (
      <HandlerRow key={handlerKey(h)} h={h} onRemove={removeHandler} animCls={anim.cls} animDelay={anim.delay} top={top} />
    ),
    [removeHandler]
  )

  return (
    <section>
      <h2>Обработчики протоколов</h2>
      <p className="hint">
        Сайты, которым Masaki передаёт ссылки вида web+…: клик по такой ссылке откроется на сайте-обработчике.
        Регистрируют себя сами пунктом «Настройки → Обработчики» у себя на сайте.
      </p>
      {list === null ? (
        <p className="hint">Читаю…</p>
      ) : list.length === 0 ? (
        <p className="hint">Пока ни один сайт не зарегистрировался.</p>
      ) : (
        <div className="sc-edit">
          <VirtualList scrollRef={scrollRef} items={list} rowHeight={SC_ROW_H} rowGap={SC_ROW_GAP} itemKey={handlerKey} renderRow={renderRow} />
        </div>
      )}
    </section>
  )
})

// ---------- Виртуализованный редактор ярлыков и избранного с O(1)-перетаскиванием ----------

type Drag = { from: number; to: number }

function slotOf(i: number, { from, to }: Drag): number {
  if (i === from) return to
  const j = i - (i > from ? 1 : 0)
  return j + (j >= to ? 1 : 0)
}

const ShortcutRow = memo(function ShortcutRow({
  item,
  index,
  rowKey,
  top,
  animCls,
  animDelay,
  dragging,
  dragShift,
  onDragStart,
  onDragEnd,
  onFolderChange,
  onRemove
}: {
  item: Shortcut
  index: number
  rowKey: string
  top: number
  animCls: string
  animDelay: number
  dragging: boolean
  dragShift: number | null
  onDragStart: (e: React.DragEvent<HTMLDivElement>, index: number, url: string) => void
  onDragEnd: () => void
  onFolderChange: (index: number, value: string) => void
  onRemove: (index: number) => void
}): React.JSX.Element {
  const style: React.CSSProperties = {
    top,
    ...(animDelay && dragShift === null ? { animationDelay: `${animDelay}ms` } : undefined),
    ...(dragShift !== null ? { transform: dragShift ? `translate3d(0, ${dragShift}px, 0)` : '' } : undefined)
  }
  return (
    <div
      draggable
      data-rk={rowKey}
      className={'sc-item' + (dragging ? ' rd-drag' : '') + (dragShift === null && animCls ? ' ' + animCls : '')}
      style={style}
      title="Тяните, чтобы переставить"
      onDragStart={(e) => onDragStart(e, index, item.url)}
      onDragEnd={onDragEnd}
    >
      <Icon name="drag" />
      <span className="sc-item-t">
        <b>{item.title}</b>
        <small>{item.url}</small>
      </span>
      {/* Папка закладок: плитки одной папки стоят в панели под её заголовком. */}
      <input
        className="sc-folder"
        placeholder="Папка"
        value={item.folder ?? ''}
        aria-label={`Папка закладки «${item.title}»`}
        onChange={(e) => onFolderChange(index, e.target.value)}
      />
      <button className="ib" aria-label={`Удалить «${item.title}»`} onClick={() => onRemove(index)}>
        <Icon name="delete" />
      </button>
    </div>
  )
})

const ShortcutEditor = memo(function ShortcutEditor({
  scrollRef,
  tabId,
  draftKey,
  items,
  onChange,
  addLabel
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  tabId: string
  draftKey: 'shortcutsDraft' | 'favoritesDraft'
  items: Shortcut[]
  onChange: (v: Shortcut[]) => void
  addLabel: string
}): React.JSX.Element {
  const initialDraft = getSettingsProgress(tabId)[draftKey]
  const [title, setTitle] = useState(() => initialDraft?.title ?? '')
  const [url, setUrl] = useState(() => initialDraft?.url ?? '')
  const boxRef = useRef<HTMLDivElement>(null)
  const [drag, setDragState] = useState<Drag | null>(null)
  const live = useRef<Drag | null>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const setDrag = useCallback((d: Drag | null): void => {
    live.current = d
    setDragState(d)
  }, [])

  // Страховка от зависшего перетаскивания на Windows (#3): те же события сброса, что в useReorder.
  useEffect(() => {
    if (!drag) return
    const abort = (): void => {
      if (live.current) setDrag(null)
    }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') abort()
    }
    const onMove = (e: MouseEvent): void => {
      if (e.buttons === 0) abort()
    }
    const onHidden = (): void => {
      if (document.hidden) abort()
    }
    window.addEventListener('dragend', abort)
    window.addEventListener('blur', abort)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('pointerdown', abort, true)
    window.addEventListener('mousedown', abort, true)
    window.addEventListener('masaki:drag-end', abort)
    document.addEventListener('visibilitychange', onHidden)
    return () => {
      window.removeEventListener('dragend', abort)
      window.removeEventListener('blur', abort)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('pointerdown', abort, true)
      window.removeEventListener('mousedown', abort, true)
      window.removeEventListener('masaki:drag-end', abort)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [drag !== null, setDrag])

  const keys = useMemo(() => tileKeys(items), [items])
  const keysRef = useRef(keys)
  keysRef.current = keys

  const itemKey = useCallback((_it: Shortcut, i: number) => keysRef.current[i] ?? String(i), [])

  const updateDraft = (nextTitle: string, nextUrl: string): void => {
    setTitle(nextTitle)
    setUrl(nextUrl)
    patchSettingsProgress(tabId, { [draftKey]: { title: nextTitle, url: nextUrl } })
  }

  const add = (): void => {
    const u = url.trim()
    if (!u) return
    const full = /^[a-z]+:/i.test(u) ? u : 'https://' + u
    onChangeRef.current([...itemsRef.current, { title: title.trim() || u, url: full }])
    updateDraft('', '')
  }

  const handleDragStart = useCallback(
    (e: React.DragEvent<HTMLDivElement>, i: number, itemUrl: string): void => {
      e.dataTransfer.effectAllowed = 'copyMove'
      e.dataTransfer.setData('application/x-masaki-reorder', 'tile')
      e.dataTransfer.setData('text/uri-list', itemUrl)
      e.dataTransfer.setData('text/plain', itemUrl)
      setDrag({ from: i, to: i })
    },
    [setDrag]
  )

  const handleDragEnd = useCallback((): void => {
    if (live.current) setDrag(null)
  }, [setDrag])

  const handleFolderChange = useCallback((i: number, raw: string): void => {
    const v = raw.trim()
    const cur = itemsRef.current
    onChangeRef.current(
      cur.map((x, j) => (j === i ? (v ? { ...x, folder: v } : (({ folder: _f, ...rest }) => rest)(x)) : x))
    )
  }, [])

  const handleRemove = useCallback((i: number): void => {
    onChangeRef.current(itemsRef.current.filter((_, j) => j !== i))
  }, [])

  const boxProps = useMemo<React.HTMLAttributes<HTMLDivElement>>(
    () => ({
      onDragEnter: (e) => {
        if (live.current) e.preventDefault()
      },
      onDragOver: (e) => {
        const d = live.current
        const box = boxRef.current
        if (!d || !box) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        const py = e.clientY - box.getBoundingClientRect().top
        const max = itemsRef.current.length - 1
        if (max < 0) return
        const to = Math.max(0, Math.min(max, Math.floor(py / SC_ROW_STEP)))
        if (to !== d.to) setDrag({ ...d, to })
      },
      onDrop: (e) => {
        const d = live.current
        if (!d) return
        e.preventDefault()
        setDrag(null)
        if (d.from !== d.to) onChangeRef.current(moveTiles(itemsRef.current, d.from, d.to))
      }
    }),
    [setDrag]
  )

  const renderRow = useCallback(
    (it: Shortcut, i: number, anim: RowAnim, top: number) => {
      const shift = drag ? (slotOf(i, drag) - i) * SC_ROW_STEP : null
      return (
        <ShortcutRow
          key={keys[i]}
          item={it}
          index={i}
          rowKey={keys[i]}
          top={top}
          animCls={anim.cls}
          animDelay={anim.delay}
          dragging={drag?.from === i}
          dragShift={shift}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onFolderChange={handleFolderChange}
          onRemove={handleRemove}
        />
      )
    },
    [drag, keys, handleDragStart, handleDragEnd, handleFolderChange, handleRemove]
  )

  return (
    <div className="sc-edit">
      <VirtualList
        scrollRef={scrollRef}
        items={items}
        rowHeight={SC_ROW_H}
        rowGap={SC_ROW_GAP}
        itemKey={itemKey}
        renderRow={renderRow}
        className={'sc-list' + (drag !== null ? ' rd-on' : '')}
        alwaysRenderIndex={drag?.from ?? null}
        boxRef={boxRef}
        boxProps={boxProps}
      />
      <div className="sc-add">
        <input placeholder="Название" value={title} onChange={(e) => updateDraft(e.target.value, url)} aria-label="Название" />
        <input
          placeholder="Адрес, например github.com"
          value={url}
          onChange={(e) => updateDraft(title, e.target.value)}
          onKeyDown={(e) => e.key === 'Enter' && add()}
          aria-label="Адрес"
        />
        <button className="tonal" onClick={add}>
          <Icon name="add" />
          {addLabel}
        </button>
      </div>
    </div>
  )
})

const urlKey = (u: string): string => u.replace(/#.*$/, '').replace(/\/$/, '').replace(/^https?:\/\/(www\.)?/i, '').toLowerCase()

/** Добавить сайты в конец списка, пропуская те, что в нём уже есть. */
function mergeSites(have: Shortcut[], add: Shortcut[]): { list: Shortcut[]; added: number } {
  const keys = new Set(have.map((x) => urlKey(x.url)))
  const fresh = add.filter((x) => {
    const k = urlKey(x.url)
    if (keys.has(k)) return false
    keys.add(k)
    return true
  })
  return { list: [...have, ...fresh], added: fresh.length }
}

/** Перенос из Chrome: закладки → избранное, ярлыки новой вкладки, история для подсказок палитры. */
const ChromeImport = memo(function ChromeImport({ tabId }: { tabId: string }): React.JSX.Element {
  const saved = getSettingsProgress(tabId)
  const [profiles, setProfiles] = useState<ChromeProfile[] | null>(() => settingsDataCache.chromeProfiles)
  const [dir, setDirState] = useState(() => saved.chromeDir ?? settingsDataCache.chromeProfiles?.[0]?.dir ?? '')
  const [what, setWhatState] = useState(() => saved.chromeWhat ?? { bookmarks: true, shortcuts: true, history: true })
  const [busy, setBusy] = useState(false)
  const [done, setDone] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const setDir = (next: string): void => {
    setDirState(next)
    patchSettingsProgress(tabId, { chromeDir: next })
  }
  const setWhat = (next: { bookmarks: boolean; shortcuts: boolean; history: boolean }): void => {
    setWhatState(next)
    patchSettingsProgress(tabId, { chromeWhat: next })
  }

  useEffect(() => {
    let alive = true
    void window.masaki.chrome.profiles().then((list) => {
      if (!alive) return
      settingsDataCache.chromeProfiles = list
      setProfiles(list)
      setDirState((prev) => {
        if (prev && list.some((x) => x.dir === prev)) return prev
        const first = list[0]?.dir ?? ''
        patchSettingsProgress(tabId, { chromeDir: first })
        return first
      })
    })
    return () => {
      alive = false
    }
  }, [tabId])

  if (!profiles) return <p className="hint">Ищу Chrome…</p>
  if (profiles.length === 0) return <p className="hint">Chrome на этом компьютере не найден.</p>
  const p = profiles.find((x) => x.dir === dir) ?? profiles[0]
  const pick = {
    bookmarks: what.bookmarks && p.bookmarks > 0,
    shortcuts: what.shortcuts && p.shortcuts > 0,
    history: what.history && p.history
  }

  const run = async (): Promise<void> => {
    setBusy(true)
    setDone(null)
    setError(null)
    const r = await window.masaki.chrome.import(p.dir, pick)
    const st = useStore.getState()
    const fav = mergeSites(st.settings.favorites, r.bookmarks)
    const sc = mergeSites(st.settings.shortcuts, r.shortcuts)
    st.setSettings({ favorites: fav.list, shortcuts: sc.list })
    if (r.history) useStore.setState({ history: await window.masaki.history.list() })
    const parts: string[] = []
    if (pick.bookmarks) parts.push(`в избранное — ${fav.added}`)
    if (pick.shortcuts) parts.push(`ярлыков — ${sc.added}`)
    if (pick.history && !r.error) parts.push(`страниц истории — ${r.history}`)
    if (parts.length) setDone('Перенесено: ' + parts.join(', ') + '. Повторы пропущены.')
    setError(r.error ?? null)
    setBusy(false)
  }
  const toggle =
    (k: keyof typeof what) =>
    (v: boolean): void =>
      setWhat({ ...what, [k]: v })

  return (
    <>
      {profiles.length > 1 && (
        <div className="set-row">
          <span>Профиль Chrome</span>
          <Seg label="Профиль Chrome" value={p.dir} options={profiles.map((x) => [x.dir, x.name] as [string, string])} onChange={setDir} />
        </div>
      )}
      <div className="set-row">
        <span>
          Закладки
          <small>{p.bookmarks ? `${p.bookmarks} — станут избранным в боковой панели` : 'В этом профиле закладок нет'}</small>
        </span>
        <Switch label="Перенести закладки" on={pick.bookmarks} onChange={toggle('bookmarks')} />
      </div>
      <div className="set-row">
        <span>
          Ярлыки новой вкладки
          <small>{p.shortcuts ? `${p.shortcuts} — встанут рядом с ярлыками Masaki` : 'Своих ярлыков в Chrome нет'}</small>
        </span>
        <Switch label="Перенести ярлыки" on={pick.shortcuts} onChange={toggle('shortcuts')} />
      </div>
      <div className="set-row">
        <span>
          История
          <small>{p.history ? 'Палитра будет подсказывать сайты, где вы бывали в Chrome' : 'Истории в этом профиле нет'}</small>
        </span>
        <Switch label="Перенести историю" on={pick.history} onChange={toggle('history')} />
      </div>
      <div className="set-row">
        <span>
          <small>
            Пароли и входы на сайты Chrome хранит зашифрованными только для себя — на сайты нужно войти заново. Вход в
            Google достаточно сделать один раз: он сработает на YouTube, в Gmail и других сервисах Google.
          </small>
        </span>
        <button className="tonal" disabled={busy || !(pick.bookmarks || pick.shortcuts || pick.history)} onClick={() => void run()}>
          <Icon name="download" />
          {busy ? 'Переношу…' : 'Перенести'}
        </button>
      </div>
      {done && <p className="hint ci-done">{done}</p>}
      {error && <p className="err-text">{error}</p>}
    </>
  )
})

/** Своя картинка фона: выбрать файл и сразу включить её фоном. */
async function pickWallpaper(): Promise<void> {
  const img = await window.masaki.pickWallpaper()
  if (!img) return
  const st = useStore.getState()
  st.setSettings({ background: 'custom' })
  useStore.setState({ wallpaperRev: st.wallpaperRev + 1 })
}

/** «Свой цвет»: ползунок оттенка по радуге и поле для точного HEX. */
const CustomColor = memo(function CustomColor({ value, onChange }: { value: string; onChange: (hex: string) => void }): React.JSX.Element {
  const [text, setText] = useState(value)
  return (
    <div className="own-color">
      <input
        type="range"
        className="hue"
        min={0}
        max={359}
        value={hueOf(value)}
        aria-label="Оттенок"
        onChange={(e) => {
          const hex = seedFromHue(Number(e.target.value))
          setText(hex)
          onChange(hex)
        }}
      />
      <span className="own-preview" style={{ background: value }} />
      <input
        className="own-hex"
        value={text}
        spellCheck={false}
        aria-label="Цвет в формате HEX"
        onChange={(e) => {
          const v = e.target.value.trim()
          setText(v)
          const hex = v.startsWith('#') ? v : '#' + v
          if (/^#[0-9a-f]{6}$/i.test(hex)) onChange(hex.toUpperCase())
        }}
      />
    </div>
  )
})

// ---------- Изолированные разделы настроек (каждый подписан строго на свой срез состояния) ----------

const SyncSettingsSection = memo(function SyncSettingsSection(): React.JSX.Element {
  return (
    <section className="sy-section">
      <h2>Синхронизация</h2>
      {window.masaki.incognito ? (
        <p className="hint">В окне инкогнито синхронизации нет: ничего отсюда не уходит на Диск. Настройки, изменённые здесь, действуют, пока окно открыто.</p>
      ) : (
        <SyncSection />
      )}
    </section>
  )
})

const PasswordsSettingsSection = memo(function PasswordsSettingsSection(): React.JSX.Element {
  return (
    <section>
      <h2>Пароли</h2>
      <PasswordsSummary />
    </section>
  )
})

const ClockSection = memo(function ClockSection({
  scrollRef
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const clock = useStore((s) => s.settings.clock)
  const setClock = (patch: Partial<ClockSettings>): void => {
    const cur = useStore.getState().settings.clock
    useStore.getState().setSettings({ clock: { ...cur, ...patch } })
  }

  // Когда раздел часов прокручен за пределы экрана, ставим стрелочные превью на паузу (0 тиков в фоне).
  const gridRef = useRef<HTMLDivElement>(null)
  const [visible, setVisible] = useState(true)
  useEffect(() => {
    const el = gridRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setVisible(entry.isIntersecting)
      },
      { root: scrollRef.current, rootMargin: '120px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [scrollRef])

  return (
    <section>
      <h2>Часы на новой вкладке</h2>
      <p className="hint">Стили по мотивам экрана блокировки Pixel. Нажмите на часы на новой вкладке, чтобы цифры «станцевали».</p>
      <div ref={gridRef} className="clock-grid">
        {clockStyles.map((st) => (
          <button
            key={st.id}
            className={'clock-card' + (clock.style === st.id ? ' on' : '')}
            aria-pressed={clock.style === st.id}
            onClick={() => setClock({ style: st.id })}
          >
            <span className="clock-prev">
              <Clock cfg={{ ...clock, style: st.id, size: 'dynamic' }} preview paused={!visible} />
            </span>
            <span className="clock-name">{st.name}</span>
            <span className="clock-hint">{st.hint}</span>
          </button>
        ))}
      </div>
      <div className="set-row">
        <span>Цвет</span>
        <Seg<ClockColor>
          label="Цвет часов"
          value={clock.color}
          onChange={(c) => setClock({ color: c })}
          options={[
            ['auto', 'Двухцветные'],
            ['primary', 'Основной'],
            ['tertiary', 'Дополнительный'],
            ['neutral', 'Нейтральный']
          ]}
        />
      </div>
      <div className="set-row">
        <span>Размер</span>
        <Seg
          label="Размер часов"
          value={clock.size}
          onChange={(size) => setClock({ size })}
          options={[
            ['dynamic', 'Крупные'],
            ['small', 'Компактные']
          ]}
        />
      </div>
      {clock.style === 'flex' && (
        <>
          <div className="set-row">
            <span>Форма цифр</span>
            <Seg
              label="Форма цифр"
              value={clock.rounded ? 'r' : 's'}
              onChange={(x) => setClock({ rounded: x === 'r' })}
              options={[
                ['r', 'Скруглённые'],
                ['s', 'Острые']
              ]}
            />
          </div>
          <div className="set-row">
            <span>Толщина</span>
            <input
              type="range"
              min={0}
              max={100}
              value={clock.thickness}
              aria-label="Толщина цифр"
              onChange={(e) => setClock({ thickness: Number(e.target.value) })}
            />
          </div>
        </>
      )}
    </section>
  )
})

const AppearanceSection = memo(function AppearanceSection(): React.JSX.Element {
  const scheme = useStore((s) => s.settings.scheme)
  const palette = useStore((s) => s.settings.palette)
  const customColor = useStore((s) => s.settings.customColor)
  const glass = useStore((s) => s.settings.glass)
  const background = useStore((s) => s.settings.background)
  const set = useStore.getState().setSettings

  return (
    <section>
      <h2>Оформление</h2>
      <div className="set-row">
        <span>Тема</span>
        <Seg<Scheme>
          label="Тема"
          value={scheme}
          onChange={(next) => set({ scheme: next })}
          options={[
            ['system', 'Как в Windows'],
            ['light', 'Светлая'],
            ['dark', 'Тёмная']
          ]}
        />
      </div>
      <div className="set-col">
        <span className="set-l">Цвета</span>
        <div className="swatches" role="radiogroup" aria-label="Палитра">
          {SWATCH_LIST.map((sw) => (
            <button
              key={sw.id}
              role="radio"
              aria-checked={palette === sw.id}
              className={'swatch' + (palette === sw.id ? ' on' : '')}
              title={sw.name}
              onClick={() => set({ palette: sw.id })}
            >
              <span style={{ background: sw.colors[0] }} />
              <span style={{ background: sw.colors[1] }} />
              <span style={{ background: sw.colors[2] }} />
            </button>
          ))}
          <button
            role="radio"
            aria-checked={palette === 'wallpaper'}
            className={'swatch wp' + (palette === 'wallpaper' ? ' on' : '')}
            title="Из обоев: главный цвет фоновой картинки, как Material You на Pixel"
            onClick={() => set({ palette: 'wallpaper' })}
          >
            <Icon name="image" />
          </button>
          <button
            role="radio"
            aria-checked={palette === 'custom'}
            className={'swatch own' + (palette === 'custom' ? ' on' : '')}
            title="Свой цвет"
            style={{ background: customColor }}
            onClick={() => set({ palette: 'custom' })}
          >
            <Icon name="add" />
          </button>
        </div>
        <span className="swatch-name">
          {palette === 'wallpaper'
            ? 'Из обоев'
            : palette === 'custom'
              ? 'Свой цвет'
              : (handmadeNames[palette as keyof typeof handmadeNames] ?? seedPresets[palette]?.name ?? '')}
        </span>
        {palette === 'custom' && <CustomColor value={customColor} onChange={(next) => set({ customColor: next })} />}
      </div>
      <div className="set-row">
        <span>Стекло</span>
        <Seg<GlassLevel>
          label="Сила размытия"
          value={glass}
          onChange={(next) => set({ glass: next })}
          options={[
            ['s', 'Лёгкое'],
            ['m', 'Среднее'],
            ['l', 'Сильное']
          ]}
        />
      </div>
      <div className="set-row">
        <span>Фон окна</span>
        <Seg
          label="Фон окна"
          value={background}
          onChange={(next) => {
            if (next === 'custom') void pickWallpaper()
            else set({ background: next })
          }}
          options={[
            ['shapes', 'Фигуры'],
            // Обои системы Masaki берёт только у Windows.
            ...(window.masaki.platform === 'win32' ? [['wallpaper', 'Обои Windows'] as [BackgroundMode, string]] : []),
            ['custom', 'Своя картинка']
          ]}
        />
        {background === 'custom' && (
          <button className="tonal" onClick={() => void pickWallpaper()}>
            <Icon name="image" />
            Другая картинка…
          </button>
        )}
      </div>
    </section>
  )
})

const TabsSection = memo(function TabsSection(): React.JSX.Element {
  const sleepAfter = useStore((s) => s.settings.sleepAfter)
  const archiveAfter = useStore((s) => s.settings.archiveAfter)
  const set = useStore.getState().setSettings
  return (
    <section>
      <h2>Вкладки</h2>
      <p className="hint">При запуске и открытии ссылки в фоне страница загружается только после выбора вкладки.</p>
      <div className="set-row">
        <span>
          Выгружать неактивные вкладки из памяти
          <small>Вкладка остаётся в списке и загружается при выборе. Музыка, звонки и страницы с несохранённым вводом продолжают работать.</small>
        </span>
        <Seg
          label="Выгружать неактивные вкладки из памяти"
          value={String(sleepAfter)}
          onChange={(v) => set({ sleepAfter: Number(v) })}
          options={[
            ['0', 'Никогда'],
            ['5', '5 мин'],
            ['15', '15 мин'],
            ['30', '30 мин'],
            ['60', '1 ч']
          ]}
        />
      </div>
      <div className="set-row">
        <span>
          Убирать в архив неактивные вкладки
          <small>Незакреплённые вкладки, которые давно не открывали, уходят в архив и ищутся в палитре (Ctrl+Shift+A). Группы и играющие вкладки не трогаются.</small>
        </span>
        <Seg
          label="Убирать в архив"
          value={String(archiveAfter)}
          onChange={(v) => set({ archiveAfter: Number(v) })}
          options={[
            ['0', 'Никогда'],
            ['12', 'Через 12 ч'],
            ['24', 'Через сутки'],
            ['168', 'Через неделю']
          ]}
        />
      </div>
    </section>
  )
})

const SearchAiSection = memo(function SearchAiSection(): React.JSX.Element {
  const aiDefault = useStore((s) => s.settings.aiDefault)
  const set = useStore.getState().setSettings
  return (
    <section>
      <h2>Поиск и AI Mode</h2>
      <div className="set-row">
        <span>
          AI Mode включён при запуске
          <small>Запросы из палитры сразу уходят в AI Mode Google</small>
        </span>
        <Switch label="AI Mode при запуске" on={aiDefault} onChange={(next) => set({ aiDefault: next })} />
      </div>
    </section>
  )
})

const ChromeImportSection = memo(function ChromeImportSection({ tabId }: { tabId: string }): React.JSX.Element {
  return (
    <section>
      <h2>Перенос из Chrome</h2>
      <ChromeImport tabId={tabId} />
    </section>
  )
})

const ShortcutsSection = memo(function ShortcutsSection({
  scrollRef,
  tabId
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  tabId: string
}): React.JSX.Element {
  const scThemed = useStore((s) => s.settings.scThemed)
  const shortcuts = useStore((s) => s.settings.shortcuts)
  const onChange = useCallback((next: Shortcut[]) => useStore.getState().setSettings({ shortcuts: next }), [])
  return (
    <section>
      <h2>Ярлыки новой вкладки</h2>
      <p className="hint">Порядок меняется перетаскиванием — здесь или прямо на новой вкладке.</p>
      <div className="set-row">
        <span>
          Плитки в цвете темы
          <small>Все ярлыки — в цвете палитры Masaki, а не в цветах значков сайтов. Цвет, выбранный для плитки вручную, остаётся.</small>
        </span>
        <Switch label="Ярлыки в цвете темы" on={scThemed} onChange={(next) => useStore.getState().setSettings({ scThemed: next })} />
      </div>
      <ShortcutEditor scrollRef={scrollRef} tabId={tabId} draftKey="shortcutsDraft" items={shortcuts} onChange={onChange} addLabel="Добавить" />
    </section>
  )
})

const FavoritesSection = memo(function FavoritesSection({
  scrollRef,
  tabId
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  tabId: string
}): React.JSX.Element {
  const favThemed = useStore((s) => s.settings.favThemed)
  const favorites = useStore((s) => s.settings.favorites)
  const onChange = useCallback((next: Shortcut[]) => useStore.getState().setSettings({ favorites: next }), [])
  return (
    <section>
      <h2>Избранное в боковой панели</h2>
      <p className="hint">
        Звёздочка рядом с кнопками навигации добавляет текущую страницу. Если избранного много, в панели оно
        раскрывается плиткой «+N», а в палитре ищется по названию. Порядок меняется перетаскиванием — здесь или
        прямо в панели.
      </p>
      <div className="set-row">
        <span>
          Плитки в цвете темы
          <small>Все плитки избранного — в цвете палитры Masaki, а не в цветах значков сайтов. Цвет, выбранный для плитки вручную, остаётся.</small>
        </span>
        <Switch label="Плитки в цвете темы" on={favThemed} onChange={(next) => useStore.getState().setSettings({ favThemed: next })} />
      </div>
      <ShortcutEditor scrollRef={scrollRef} tabId={tabId} draftKey="favoritesDraft" items={favorites} onChange={onChange} addLabel="Добавить" />
    </section>
  )
})

const PermissionsSection = memo(function PermissionsSection({
  scrollRef
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  return (
    <section>
      <h2>Разрешения сайтов</h2>
      <p className="hint">Что вы разрешили или запретили сайтам. Сбросьте решение — сайт спросит снова.</p>
      <PermissionList scrollRef={scrollRef} />
    </section>
  )
})

const HistoryClearSection = memo(function HistoryClearSection(): React.JSX.Element {
  return (
    <section>
      <h2>История</h2>
      <div className="set-row">
        <span>
          Очистить историю посещений
          <small>Подсказки палитры перестанут предлагать посещённые страницы</small>
        </span>
        <button
          className="tonal"
          onClick={() => {
            window.masaki.history.clear()
            useStore.setState({ history: [] })
          }}
        >
          <Icon name="delete" />
          Очистить
        </button>
      </div>
    </section>
  )
})

/**
 * Плавное появление разделов настроек при прокрутке (как в истории и загрузках):
 * работает напрямую через DOM-классы без лишних перерисовок React; при первом открытии
 * и мгновенном восстановлении позиции вкладки анимация не срабатывает.
 */
function useSectionReveal(scrollRef: React.RefObject<HTMLDivElement | null>, tabId: string): void {
  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    if (!scrollEl || window.matchMedia('(prefers-reduced-motion: reduce)').matches) return

    let prevTop = scrollEl.scrollTop
    let scrolling = false
    let dir: 'down' | 'up' = 'down'
    let raf = 0
    let idle = 0
    const visible = new WeakSet<Element>()

    const update = (animate: boolean): void => {
      const inner = scrollEl.firstElementChild
      if (!inner) return
      const visTop = scrollEl.scrollTop
      const visBottom = visTop + scrollEl.clientHeight
      const sections = inner.children
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i] as HTMLElement
        if (sec.tagName !== 'SECTION') continue
        // Высокие разделы с виртуализованными списками анимируют сами строки — не поднимаем весь раздел в GPU-слой.
        if (sec.offsetHeight > 1200) {
          visible.add(sec)
          sec.classList.remove('dlp-off', 'dlp-off-top', 'dlp-off-bot', 'dlp-enter-down', 'dlp-enter-up')
          continue
        }
        const top = sec.offsetTop
        const bottom = top + sec.offsetHeight
        const inView = bottom > visTop && top < visBottom
        if (!inView) {
          visible.delete(sec)
          sec.classList.remove('dlp-enter-down', 'dlp-enter-up')
          sec.classList.add('dlp-off', bottom <= visTop ? 'dlp-off-top' : 'dlp-off-bot')
          sec.classList.remove(bottom <= visTop ? 'dlp-off-bot' : 'dlp-off-top')
        } else if (!visible.has(sec)) {
          visible.add(sec)
          sec.classList.remove('dlp-off', 'dlp-off-top', 'dlp-off-bot')
          if (animate && scrolling && scrollEl.dataset.restoring !== '1') {
            sec.classList.remove('dlp-enter-down', 'dlp-enter-up')
            sec.classList.add(dir === 'down' ? 'dlp-enter-down' : 'dlp-enter-up')
          } else {
            sec.classList.remove('dlp-enter-down', 'dlp-enter-up')
          }
        }
      }
    }

    update(false)

    const onScroll = (): void => {
      const nowTop = scrollEl.scrollTop
      if (scrollEl.dataset.restoring === '1') {
        scrolling = false
        prevTop = nowTop
      } else {
        const delta = nowTop - prevTop
        if (Math.abs(delta) >= 0.5) {
          scrolling = true
          dir = delta > 0 ? 'down' : 'up'
          prevTop = nowTop
          window.clearTimeout(idle)
          idle = window.setTimeout(() => {
            scrolling = false
          }, 160)
        }
      }
      if (raf) return
      raf = window.requestAnimationFrame(() => {
        raf = 0
        update(true)
      })
    }

    const onAnimEnd = (e: AnimationEvent): void => {
      const target = e.target
      if (target instanceof HTMLElement && target.tagName === 'SECTION') {
        target.classList.remove('dlp-enter-down', 'dlp-enter-up')
      }
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    scrollEl.addEventListener('animationend', onAnimEnd)
    const ro = new ResizeObserver(() => update(false))
    ro.observe(scrollEl)
    if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild)

    return () => {
      scrollEl.removeEventListener('scroll', onScroll)
      scrollEl.removeEventListener('animationend', onAnimEnd)
      ro.disconnect()
      if (raf) window.cancelAnimationFrame(raf)
      window.clearTimeout(idle)
    }
  }, [scrollRef, tabId])
}

export function SettingsPage(): React.JSX.Element {
  const tabId = useStore((s) => s.activeId)
  const scrollRef = useRef<HTMLDivElement>(null)
  const v = window.masaki.versions

  // Сохранение и мгновенное (до первого кадра) восстановление позиции прокрутки при возврате на вкладку.
  useLayoutEffect(() => {
    const el = scrollRef.current
    if (!el) return
    pruneSettingsProgress(new Set(useStore.getState().tabs.map((t) => t.id)))

    const savedTop = getSettingsProgress(tabId).scrollTop
    let userScrolled = false
    let settleTimer = 0
    let restoreRaf = 0

    if (savedTop > 0) {
      el.dataset.restoring = '1'
      el.scrollTop = savedTop
      el.dispatchEvent(new Event('masaki:scroll-restore'))
      restoreRaf = window.requestAnimationFrame(() => {
        restoreRaf = 0
        delete el.dataset.restoring
      })
    }

    const onScroll = (): void => {
      if (el.dataset.restoring === '1') return
      userScrolled = true
      patchSettingsProgress(tabId, { scrollTop: el.scrollTop })
    }

    // Если при возврате какой-то фоновый раздел успел дорасти в первые 300 мс, удерживаем сохранённую позицию.
    let ro: ResizeObserver | null = null
    if (savedTop > 0 && el.firstElementChild) {
      ro = new ResizeObserver(() => {
        if (userScrolled) return
        if (Math.abs(el.scrollTop - savedTop) > 2 && el.scrollHeight >= savedTop + el.clientHeight * 0.25) {
          el.dataset.restoring = '1'
          el.scrollTop = savedTop
          el.dispatchEvent(new Event('masaki:scroll-restore'))
          window.requestAnimationFrame(() => {
            delete el.dataset.restoring
          })
        }
      })
      ro.observe(el.firstElementChild)
      settleTimer = window.setTimeout(() => {
        ro?.disconnect()
        ro = null
      }, 320)
    }

    el.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      el.removeEventListener('scroll', onScroll)
      ro?.disconnect()
      if (restoreRaf) window.cancelAnimationFrame(restoreRaf)
      window.clearTimeout(settleTimer)
      delete el.dataset.restoring
      if (userScrolled || el.scrollTop > 0) {
        patchSettingsProgress(tabId, { scrollTop: el.scrollTop })
      }
      pruneSettingsProgress(new Set(useStore.getState().tabs.map((t) => t.id)))
    }
  }, [tabId])

  useSectionReveal(scrollRef, tabId)

  return (
    <div className="settings" ref={scrollRef}>
      <div className="set-inner">
        <h1>Настройки</h1>

        <SyncSettingsSection />
        <PasswordsSettingsSection />
        <ClockSection scrollRef={scrollRef} />
        <AppearanceSection />
        <TabsSection />
        <SearchAiSection />
        <ChromeImportSection tabId={tabId} />
        <ShortcutsSection scrollRef={scrollRef} tabId={tabId} />
        <FavoritesSection scrollRef={scrollRef} tabId={tabId} />
        <PermissionsSection scrollRef={scrollRef} />
        <AppsSection scrollRef={scrollRef} />
        <HandlersSection scrollRef={scrollRef} />
        <HistoryClearSection />
        <DefaultBrowser />
        <AiControlSection />
        <About versions={v} />
      </div>
    </div>
  )
}

/** Что сказать об обновлениях одной строкой. */
export function updateText(u: UpdateState | null): string {
  if (!u) return ''
  switch (u.status) {
    case 'checking':
      return 'Проверяю обновления…'
    case 'latest':
      return `Это последняя версия · проверено в ${new Date(u.checkedAt ?? Date.now()).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`
    case 'downloading':
      return `Скачивается версия ${u.version} — ${u.percent ?? 0} %`
    case 'ready':
      return `Версия ${u.version} скачана и поставится при выходе — или перезапустите сейчас, вкладки вернутся`
    case 'available':
      return `Доступна версия ${u.version}. ${u.note ?? ''}`.trim()
    case 'error':
      return `Не удалось проверить обновления: ${u.error}`
    default:
      return u.note ?? 'Masaki сам проверяет обновления и ставит их при выходе'
  }
}

/** Версия Masaki и его обновления: проверить, скачанное — поставить, что нового — на странице выпуска. */
const About = memo(function About({ versions: v }: { versions: { chrome: string; electron: string; node: string } }): React.JSX.Element {
  const u = useStore((s) => s.update)
  const busy = u?.status === 'checking' || u?.status === 'downloading'
  return (
    <section>
      <h2>О Masaki</h2>
      <div className="set-row">
        <span>
          Masaki {u?.current}
          <small>{updateText(u)}</small>
        </span>
        {u?.status === 'ready' ? (
          <button className="tonal upd-go" onClick={() => window.masaki.update.install()}>
            <Icon name="update" />
            Перезапустить
          </button>
        ) : u?.status === 'available' ? (
          <button className="tonal" onClick={() => window.masaki.update.install()}>
            <Icon name="openInNew" />
            Скачать
          </button>
        ) : u && u.mode !== 'off' ? (
          <button className="tonal" disabled={busy} onClick={() => window.masaki.update.check()}>
            <Icon name="sync" />
            Проверить
          </button>
        ) : null}
      </div>
      {u?.status === 'downloading' && (
        <div className="upd-bar">
          <span style={{ transform: `scaleX(${(u.percent ?? 0) / 100})` }} />
        </div>
      )}
      <p className="hint">
        Chromium {v.chrome} · Electron {v.electron} · Node {v.node}
        {u?.version && (u.status === 'ready' || u.status === 'available') && (
          <>
            {' · '}
            <a className="upd-notes" href="#" onClick={(e) => (e.preventDefault(), useStore.getState().newTab(`https://github.com/GXUser7/Masaki/releases/tag/v${u.version}`))}>
              Что нового в {u.version}
            </a>
          </>
        )}
      </p>
    </section>
  )
})

/** Masaki среди браузеров Windows. Последний шаг — «Установить по умолчанию» в Параметрах: его Windows оставляет пользователю. */
const DefaultBrowser = memo(function DefaultBrowser(): React.JSX.Element | null {
  const [st, setSt] = useState<DefaultBrowserState | null>(() => settingsDataCache.defaultBrowser)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    const check = (): void => {
      void window.masaki.system.defaultBrowser().then((next) => {
        settingsDataCache.defaultBrowser = next
        setSt(next)
      })
    }
    check()
    // Выбирают в Параметрах Windows: вернулись в окно — смотрим снова.
    window.addEventListener('focus', check)
    return () => window.removeEventListener('focus', check)
  }, [])
  if (!st?.supported) return null
  return (
    <section>
      <h2>Браузер по умолчанию</h2>
      <div className="set-row">
        <span>
          {st.isDefault ? 'Masaki — браузер по умолчанию' : 'Сделать Masaki браузером по умолчанию'}
          <small>
            {st.isDefault
              ? 'Ссылки из других программ открываются в Masaki'
              : 'Windows даёт выбрать браузер только в Параметрах: кнопка откроет страницу Masaki, там нажмите «Установить по умолчанию».'}
          </small>
        </span>
        {st.isDefault ? (
          <Icon name="check" className="db-ok" />
        ) : (
          <button
            className="tonal"
            onClick={() => void window.masaki.system.makeDefault().then((r) => setErr(r.ok ? null : (r.error ?? 'Не получилось')))}
          >
            <Icon name="openInNew" />
            Сделать основным
          </button>
        )}
      </div>
      {err && <p className="err-text">{err}</p>}
    </section>
  )
})

/** Порт отладки для ИИ-агентов: ключ Chromium, поэтому включается и выключается с перезапуска. */
const AiControlSection = memo(function AiControlSection(): React.JSX.Element {
  const on = useStore((s) => s.settings.aiControl)
  const [st, setSt] = useState<AiControlState | null>(() => settingsDataCache.aiControl)
  useEffect(() => {
    void window.masaki.system.aiControl().then((next) => {
      settingsDataCache.aiControl = next
      setSt(next)
    })
  }, [])
  const active = !!st?.port
  return (
    <section>
      <h2>Управление для ИИ</h2>
      <div className="set-row">
        <span>
          Разрешить ИИ-агентам управлять Masaki
          <small>
            Claude Code и другие агенты подключаются через порт отладки {AI_PORT} (протокол Chrome DevTools): видят вкладки, нажимают,
            печатают, делают снимки — с вашими входами на сайты. Пока включено, это может любая программа на этом
            компьютере, поэтому включайте, когда нужно.
          </small>
        </span>
        <Switch label="Управление для ИИ" on={on} onChange={(next) => useStore.getState().setSettings({ aiControl: next })} />
      </div>
      {st && on !== active && (
        <div className="sy-warn">
          <span>{on ? 'Порт откроется после перезапуска Masaki' : 'Порт закроется после перезапуска Masaki'}</span>
          <button className="perm-btn primary" onClick={() => window.masaki.system.relaunch()}>
            Перезапустить
          </button>
        </div>
      )}
      {st && on && active && !st.listening && (
        <p className="err-text">Порт {st.port} занят другой программой — Masaki не смог его открыть.</p>
      )}
      {st && on && active && st.listening && <p className="hint">Агент подключается к http://127.0.0.1:{st.port}</p>}
    </section>
  )
})
