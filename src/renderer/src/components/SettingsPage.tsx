import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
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
  type MemorySaverMode,
  type MemorySummary,
  type Scheme,
  type Shortcut,
  type UpdateState,
  type WebHandler
} from '../../../shared/types'
import { applyTokens, customPairFromSeed, handmadeIds, handmadeNames, seedPresets, swatchOf } from '../lib/theme'
import { assignFavoriteFolder, deleteFavoriteFolder, folderNames, renameFavoriteFolder, ungroupFavoriteFolder } from '../lib/favoriteFolders'
import { moveTiles, tileKeys } from '../lib/reorder'
import { getSettingsProgress, patchSettingsProgress, pruneSettingsProgress, settingsDataCache } from '../lib/settingsCache'
import { useStore } from '../store'
import { Clock, clockStyles } from './Clock'
import { VirtualList, type RowAnim } from './FeedList'
import { Icon } from './Icon'
import type { MenuEntry } from './Menu'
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
  onOpen,
  onShortcut,
  onRemove,
  animCls,
  animDelay,
  top
}: {
  app: AppInfo
  onOpen: (id: string) => void
  onShortcut: (a: AppInfo) => void
  onRemove: (id: string) => void
  animCls: string
  animDelay: number
  top: number
}): React.JSX.Element {
  return (
    <div
      className={'sc-item app-row' + (animCls ? ' ' + animCls : '')}
      style={{ top, ...(animDelay ? { animationDelay: `${animDelay}ms` } : undefined) }}
    >
      {a.icon ? <img className="sc-ic" src={a.icon} alt="" draggable={false} /> : <Icon name="globe" />}
      <span className="sc-item-t">
        <b>{a.name}</b>
        <small>{a.url}</small>
      </span>
      <button
        className="app-btn"
        aria-label={`Открыть «${a.name}»`}
        title="Открыть в отдельном окне"
        onClick={() => onOpen(a.id)}
      >
        <Icon name="openInNew" />
        <span>Открыть</span>
      </button>
      <button
        className={'app-btn' + (a.hasShortcut ? ' on' : '')}
        aria-label={`Ярлык «${a.name}» на рабочем столе`}
        title={a.hasShortcut ? 'Ярлык есть на рабочем столе — нажмите, чтобы обновить' : 'Создать ярлык на рабочем столе'}
        onClick={() => onShortcut(a)}
      >
        <Icon name={a.hasShortcut ? 'check' : 'computer'} />
        <span>{a.hasShortcut ? 'На рабочем столе' : 'На рабочий стол'}</span>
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
  const [err, setErr] = useState<string | null>(null)
  const reload = useCallback((): void => {
    void window.masaki.apps.list().then((next) => {
      settingsDataCache.apps = next
      setApps(next)
    })
  }, [])
  useEffect(reload, [reload])

  const openApp = useCallback((id: string): void => {
    setErr(null)
    void window.masaki.apps.open(id).then((r) => {
      if (!r.ok && r.error) setErr(r.error)
    })
  }, [])

  const makeShortcut = useCallback(
    (a: AppInfo): void => {
      setErr(null)
      void window.masaki.apps.shortcut(a.id).then((r) => {
        if (r.ok) {
          useStore.getState().showCopied({ title: 'Ярлык создан на рабочем столе', text: `${a.name} (Masaki)` })
          reload()
        } else {
          setErr(r.error ?? 'Не удалось создать ярлык')
        }
      })
    },
    [reload]
  )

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
      <AppRow
        key={a.id}
        app={a}
        onOpen={openApp}
        onShortcut={makeShortcut}
        onRemove={removeApp}
        animCls={anim.cls}
        animDelay={anim.delay}
        top={top}
      />
    ),
    [openApp, makeShortcut, removeApp]
  )

  return (
    <section>
      <h2>Приложения</h2>
      <p className="hint">
        Сайты в собственных окнах — без панели и вкладок, но с общими куками и входами. Ставятся из меню страницы
        (правый клик → «Установить как приложение…») и сразу получают ярлык на рабочем столе.
      </p>
      {err && <p className="err-text">{err}</p>}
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

type FolderPrompt =
  | { mode: 'assign'; index: number; label: string }
  | { mode: 'rename'; oldName: string }
  | { mode: 'draft' }

const FILTER_ALL = '__all__'
const FILTER_NONE = '__none__'

const ShortcutRow = memo(function ShortcutRow({
  item,
  index,
  rowKey,
  top,
  animCls,
  animDelay,
  canDrag,
  dragging,
  dragShift,
  allowFolders,
  onDragStart,
  onDragEnd,
  onFolderMenu,
  onRemove
}: {
  item: Shortcut
  index: number
  rowKey: string
  top: number
  animCls: string
  animDelay: number
  canDrag: boolean
  dragging: boolean
  dragShift: number | null
  allowFolders: boolean
  onDragStart: (e: React.DragEvent<HTMLDivElement>, index: number, url: string) => void
  onDragEnd: () => void
  onFolderMenu: (e: React.MouseEvent<HTMLButtonElement>, index: number) => void
  onRemove: (index: number) => void
}): React.JSX.Element {
  const style: React.CSSProperties = {
    top,
    ...(animDelay && dragShift === null ? { animationDelay: `${animDelay}ms` } : undefined),
    ...(dragShift !== null ? { transform: dragShift ? `translate3d(0, ${dragShift}px, 0)` : '' } : undefined)
  }
  return (
    <div
      draggable={canDrag}
      data-rk={rowKey}
      className={
        'sc-item' +
        (canDrag ? '' : ' no-drag') +
        (dragging ? ' rd-drag' : '') +
        (dragShift === null && animCls ? ' ' + animCls : '')
      }
      style={style}
      title={canDrag ? 'Тяните, чтобы переставить' : undefined}
      onDragStart={canDrag ? (e) => onDragStart(e, index, item.url) : undefined}
      onDragEnd={canDrag ? onDragEnd : undefined}
    >
      {canDrag && <Icon name="drag" />}
      <span className="sc-item-t">
        <b>{item.title}</b>
        <small>{item.url}</small>
      </span>
      {allowFolders &&
        (item.folder?.trim() ? (
          <button
            className="sc-folder-pick"
            aria-label={`Папка закладки «${item.title}»: ${item.folder.trim()}`}
            title="Сменить или убрать папку"
            onClick={(e) => onFolderMenu(e, index)}
          >
            <Icon name="folderOpen" />
            <span>{item.folder.trim()}</span>
            <Icon name="down" />
          </button>
        ) : (
          <button
            className="ib sc-folder-add"
            aria-label={`Поместить «${item.title}» в папку`}
            title="Поместить в папку"
            onClick={(e) => onFolderMenu(e, index)}
          >
            <Icon name="folder" />
          </button>
        ))}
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
  addLabel,
  allowFolders = false
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  tabId: string
  draftKey: 'shortcutsDraft' | 'favoritesDraft'
  items: Shortcut[]
  onChange: (v: Shortcut[]) => void
  addLabel: string
  allowFolders?: boolean
}): React.JSX.Element {
  const saved = getSettingsProgress(tabId)
  const initialDraft = saved[draftKey]
  const [title, setTitle] = useState(() => initialDraft?.title ?? '')
  const [url, setUrl] = useState(() => initialDraft?.url ?? '')
  const [draftFolder, setDraftFolder] = useState(() => (draftKey === 'favoritesDraft' ? (saved.favoritesDraft?.folder ?? '') : ''))
  const [filter, setFilterState] = useState(() => (allowFolders ? (saved.favoritesFilter ?? FILTER_ALL) : FILTER_ALL))
  const [prompt, setPrompt] = useState<FolderPrompt | null>(null)
  const [promptVal, setPromptVal] = useState('')
  const promptInputRef = useRef<HTMLInputElement>(null)
  const boxRef = useRef<HTMLDivElement>(null)
  const [drag, setDragState] = useState<Drag | null>(null)
  const live = useRef<Drag | null>(null)
  const itemsRef = useRef(items)
  itemsRef.current = items
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  const folders = useMemo(() => (allowFolders ? folderNames(items) : []), [allowFolders, items])
  const folderCounts = useMemo(() => {
    const map = new Map<string, number>()
    let none = 0
    for (const it of items) {
      const f = it.folder?.trim()
      if (f) map.set(f, (map.get(f) ?? 0) + 1)
      else none++
    }
    return { map, none }
  }, [items])

  const setFilter = useCallback(
    (next: string): void => {
      setFilterState(next)
      if (allowFolders) patchSettingsProgress(tabId, { favoritesFilter: next })
    },
    [allowFolders, tabId]
  )

  // Если выбранная папка-фильтр исчезла после удаления/расформирования — возвращаемся ко всем.
  const activeFilter =
    !allowFolders || filter === FILTER_ALL || (filter === FILTER_NONE && folderCounts.none > 0) || folders.includes(filter)
      ? filter
      : FILTER_ALL

  useEffect(() => {
    if (activeFilter !== filter) setFilter(activeFilter)
  }, [activeFilter, filter, setFilter])

  useEffect(() => {
    if (prompt) promptInputRef.current?.focus({ preventScroll: true })
  }, [prompt])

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

  const allKeys = useMemo(() => tileKeys(items), [items])
  const visible = useMemo(() => {
    const out: { item: Shortcut; realIndex: number; key: string }[] = []
    for (let i = 0; i < items.length; i++) {
      const it = items[i]
      const folder = it.folder?.trim()
      if (activeFilter === FILTER_NONE) {
        if (folder) continue
      } else if (activeFilter !== FILTER_ALL) {
        if (folder !== activeFilter) continue
      }
      out.push({ item: it, realIndex: i, key: allKeys[i] })
    }
    return out
  }, [items, allKeys, activeFilter])

  const canDrag = activeFilter === FILTER_ALL
  const itemKey = useCallback((entry: { key: string }) => entry.key, [])

  const updateDraft = (nextTitle: string, nextUrl: string, nextFolder = draftFolder): void => {
    setTitle(nextTitle)
    setUrl(nextUrl)
    setDraftFolder(nextFolder)
    if (draftKey === 'favoritesDraft') {
      patchSettingsProgress(tabId, { favoritesDraft: { title: nextTitle, url: nextUrl, folder: nextFolder } })
    } else {
      patchSettingsProgress(tabId, { shortcutsDraft: { title: nextTitle, url: nextUrl } })
    }
  }

  const effectiveDraftFolder =
    allowFolders ? (draftFolder || (activeFilter !== FILTER_ALL && activeFilter !== FILTER_NONE ? activeFilter : '')) : ''

  const add = (): void => {
    const u = url.trim()
    if (!u) return
    const full = /^[a-z]+:/i.test(u) ? u : 'https://' + u
    const nextItem: Shortcut = effectiveDraftFolder
      ? { title: title.trim() || u, url: full, folder: effectiveDraftFolder }
      : { title: title.trim() || u, url: full }
    onChangeRef.current([...itemsRef.current, nextItem])
    updateDraft('', '', draftFolder)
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

  const openFolderMenuForItem = useCallback((e: React.MouseEvent<HTMLButtonElement>, realIndex: number): void => {
    e.stopPropagation()
    const cur = itemsRef.current
    const it = cur[realIndex]
    if (!it) return
    const r = e.currentTarget.getBoundingClientRect()
    const names = folderNames(cur)
    const currentFolder = it.folder?.trim()
    const entries: MenuEntry[] = [
      { kind: 'header', label: it.title, sub: 'Папка избранного' },
      ...names.map(
        (name): MenuEntry => ({
          kind: 'item',
          icon: currentFolder === name ? 'check' : 'folderOpen',
          label: name,
          run: () => onChangeRef.current(assignFavoriteFolder(itemsRef.current, realIndex, name))
        })
      ),
      ...(currentFolder
        ? [
            {
              kind: 'item' as const,
              icon: 'close' as const,
              label: 'Убрать из папки',
              run: () => onChangeRef.current(assignFavoriteFolder(itemsRef.current, realIndex, undefined))
            }
          ]
        : []),
      ...(names.length > 0 || currentFolder ? [{ kind: 'sep' as const }] : []),
      {
        kind: 'item',
        icon: 'add',
        label: 'Новая папка…',
        run: () => {
          setPromptVal('')
          setPrompt({ mode: 'assign', index: realIndex, label: it.title })
        }
      }
    ]
    useStore.getState().openMenu(Math.max(12, r.right - 224), r.bottom + 6, entries)
  }, [])

  const openDraftFolderMenu = (e: React.MouseEvent<HTMLButtonElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    const names = folderNames(itemsRef.current)
    const current = effectiveDraftFolder
    const entries: MenuEntry[] = [
      { kind: 'header', label: 'Папка для новой закладки' },
      {
        kind: 'item',
        icon: !current ? 'check' : 'close',
        label: 'Без папки',
        run: () => {
          setDraftFolder('')
          patchSettingsProgress(tabId, { favoritesDraft: { title, url, folder: '' } })
          if (activeFilter !== FILTER_ALL && activeFilter !== FILTER_NONE) setFilter(FILTER_ALL)
        }
      },
      ...(names.length ? [{ kind: 'sep' as const }] : []),
      ...names.map(
        (name): MenuEntry => ({
          kind: 'item',
          icon: current === name ? 'check' : 'folderOpen',
          label: name,
          run: () => updateDraft(title, url, name)
        })
      ),
      { kind: 'sep' },
      {
        kind: 'item',
        icon: 'add',
        label: 'Новая папка…',
        run: () => {
          setPromptVal('')
          setPrompt({ mode: 'draft' })
        }
      }
    ]
    useStore.getState().openMenu(Math.max(12, r.left), r.bottom + 6, entries)
  }

  const openChipMenu = (e: React.MouseEvent<HTMLButtonElement>, name: string): void => {
    e.preventDefault()
    const count = folderCounts.map.get(name) ?? 0
    const entries: MenuEntry[] = [
      { kind: 'header', label: name, sub: `Папка · ${count}` },
      {
        kind: 'item',
        icon: 'edit',
        label: 'Переименовать…',
        run: () => {
          setPromptVal(name)
          setPrompt({ mode: 'rename', oldName: name })
        }
      },
      { kind: 'sep' },
      {
        kind: 'item',
        icon: 'tab',
        label: 'Расформировать папку',
        run: () => {
          onChangeRef.current(ungroupFavoriteFolder(itemsRef.current, name))
          if (activeFilter === name) setFilter(FILTER_ALL)
        }
      },
      {
        kind: 'item',
        icon: 'delete',
        danger: true,
        label: 'Удалить папку с закладками',
        run: () => {
          onChangeRef.current(deleteFavoriteFolder(itemsRef.current, name))
          if (activeFilter === name) setFilter(FILTER_ALL)
        }
      }
    ]
    useStore.getState().openMenu(e.clientX, e.clientY, entries)
  }

  const submitPrompt = (): void => {
    const clean = promptVal.trim()
    if (!clean || !prompt) {
      setPrompt(null)
      return
    }
    if (prompt.mode === 'assign') {
      onChangeRef.current(assignFavoriteFolder(itemsRef.current, prompt.index, clean))
    } else if (prompt.mode === 'rename') {
      onChangeRef.current(renameFavoriteFolder(itemsRef.current, prompt.oldName, clean))
      if (activeFilter === prompt.oldName) setFilter(clean)
      if (draftFolder === prompt.oldName) updateDraft(title, url, clean)
    } else {
      updateDraft(title, url, clean)
    }
    setPrompt(null)
    setPromptVal('')
  }

  const handleRemove = useCallback((realIndex: number): void => {
    onChangeRef.current(itemsRef.current.filter((_, j) => j !== realIndex))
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
    (entry: { item: Shortcut; realIndex: number; key: string }, i: number, anim: RowAnim, top: number) => {
      const shift = canDrag && drag ? (slotOf(i, drag) - i) * SC_ROW_STEP : null
      return (
        <ShortcutRow
          key={entry.key}
          item={entry.item}
          index={entry.realIndex}
          rowKey={entry.key}
          top={top}
          animCls={anim.cls}
          animDelay={anim.delay}
          canDrag={canDrag}
          dragging={canDrag && drag?.from === i}
          dragShift={shift}
          allowFolders={allowFolders}
          onDragStart={handleDragStart}
          onDragEnd={handleDragEnd}
          onFolderMenu={openFolderMenuForItem}
          onRemove={handleRemove}
        />
      )
    },
    [canDrag, drag, allowFolders, handleDragStart, handleDragEnd, openFolderMenuForItem, handleRemove]
  )

  return (
    <div className="sc-edit">
      {allowFolders && folders.length > 0 && (
        <div className="sc-fchips" role="toolbar" aria-label="Фильтр по папкам">
          <button
            className={'sc-fchip' + (activeFilter === FILTER_ALL ? ' on' : '')}
            aria-pressed={activeFilter === FILTER_ALL}
            onClick={() => setFilter(FILTER_ALL)}
          >
            {activeFilter === FILTER_ALL && <Icon name="check" />}
            Все <i>{items.length}</i>
          </button>
          {folders.map((name) => (
            <button
              key={name}
              className={'sc-fchip' + (activeFilter === name ? ' on' : '')}
              aria-pressed={activeFilter === name}
              title="Клик — показать папку · правый клик — переименовать или убрать"
              onClick={() => setFilter(activeFilter === name ? FILTER_ALL : name)}
              onContextMenu={(e) => openChipMenu(e, name)}
            >
              <Icon name={activeFilter === name ? 'check' : 'folderOpen'} />
              <span>{name}</span> <i>{folderCounts.map.get(name) ?? 0}</i>
            </button>
          ))}
          {folderCounts.none > 0 && (
            <button
              className={'sc-fchip' + (activeFilter === FILTER_NONE ? ' on' : '')}
              aria-pressed={activeFilter === FILTER_NONE}
              onClick={() => setFilter(activeFilter === FILTER_NONE ? FILTER_ALL : FILTER_NONE)}
            >
              {activeFilter === FILTER_NONE && <Icon name="check" />}
              Без папки <i>{folderCounts.none}</i>
            </button>
          )}
        </div>
      )}
      {prompt &&
        createPortal(
          <>
            <div className="sc-folder-scrim" onClick={() => setPrompt(null)} />
            <div
              className="sc-folder-pop"
              role="dialog"
              aria-modal="true"
              aria-label={prompt.mode === 'rename' ? 'Переименовать папку' : 'Новая папка'}
            >
              <div className="sc-folder-pop-h">
                <Icon name="folderOpen" />
                <div>
                  <b>{prompt.mode === 'rename' ? 'Переименовать папку' : 'Новая папка'}</b>
                  {prompt.mode === 'assign' && <small>{prompt.label}</small>}
                </div>
              </div>
              <input
                ref={promptInputRef}
                value={promptVal}
                placeholder="Название папки"
                aria-label="Название папки"
                onChange={(e) => setPromptVal(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    submitPrompt()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    setPrompt(null)
                  }
                }}
              />
              <div className="sc-folder-pop-acts">
                <button className="sc-folder-cancel" onClick={() => setPrompt(null)}>
                  Отмена
                </button>
                <button className="app-btn on" disabled={!promptVal.trim()} onClick={submitPrompt}>
                  {prompt.mode === 'rename' ? 'Сохранить' : 'Создать'}
                </button>
              </div>
            </div>
          </>,
          document.querySelector('.app') ?? document.body
        )}
      <VirtualList
        scrollRef={scrollRef}
        items={visible}
        rowHeight={SC_ROW_H}
        rowGap={SC_ROW_GAP}
        itemKey={itemKey}
        renderRow={renderRow}
        className={'sc-list' + (drag !== null ? ' rd-on' : '')}
        alwaysRenderIndex={canDrag ? (drag?.from ?? null) : null}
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
        {allowFolders && (
          <button
            className={'sc-add-folder' + (effectiveDraftFolder ? ' on' : '')}
            title="Выбрать папку для новой закладки"
            aria-label={effectiveDraftFolder ? `Папка: ${effectiveDraftFolder}` : 'Выбрать папку'}
            onClick={openDraftFolderMenu}
          >
            <Icon name={effectiveDraftFolder ? 'folderOpen' : 'folder'} />
            <span>{effectiveDraftFolder || 'Без папки'}</span>
            <Icon name="down" />
          </button>
        )}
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
    try {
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
    } catch {
      setError('Не удалось перенести данные из Chrome.')
    } finally {
      setBusy(false)
    }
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

// ---------- Полноценный 2D-пикер цвета (HSV: поле насыщенности/яркости + оттенок + тоны M3 + HEX + пипетка) ----------

interface Hsv {
  h: number
  s: number
  v: number
}

function normalizeHex(raw: string): string | null {
  const s = raw.trim().replace(/^#/, '')
  if (/^[0-9a-f]{3}$/i.test(s)) {
    return (
      '#' +
      s
        .split('')
        .map((c) => c + c)
        .join('')
        .toUpperCase()
    )
  }
  if (/^[0-9a-f]{6}$/i.test(s)) return '#' + s.toUpperCase()
  return null
}

function isLightHex(hex: string): boolean {
  const norm = normalizeHex(hex)
  if (!norm) return false
  const r = parseInt(norm.slice(1, 3), 16)
  const g = parseInt(norm.slice(3, 5), 16)
  const b = parseInt(norm.slice(5, 7), 16)
  return 0.299 * r + 0.587 * g + 0.114 * b > 168
}

function hexToHsv(hex: string, fallbackHue = 265): Hsv {
  const norm = normalizeHex(hex) ?? '#7E57C2'
  const r = parseInt(norm.slice(1, 3), 16) / 255
  const g = parseInt(norm.slice(3, 5), 16) / 255
  const b = parseInt(norm.slice(5, 7), 16) / 255
  const max = Math.max(r, g, b)
  const min = Math.min(r, g, b)
  const d = max - min
  let h = fallbackHue
  if (d > 1e-6) {
    if (max === r) h = 60 * (((g - b) / d) % 6)
    else if (max === g) h = 60 * ((b - r) / d + 2)
    else h = 60 * ((r - g) / d + 4)
    if (h < 0) h += 360
  }
  const s = max === 0 ? 0 : d / max
  return { h, s, v: max }
}

function hsvToHex(h: number, s: number, v: number): string {
  const hh = ((h % 360) + 360) % 360
  const c = v * s
  const x = c * (1 - Math.abs(((hh / 60) % 2) - 1))
  const m = v - c
  let r = 0
  let g = 0
  let b = 0
  if (hh < 60) [r, g, b] = [c, x, 0]
  else if (hh < 120) [r, g, b] = [x, c, 0]
  else if (hh < 180) [r, g, b] = [0, c, x]
  else if (hh < 240) [r, g, b] = [0, x, c]
  else if (hh < 300) [r, g, b] = [x, 0, c]
  else [r, g, b] = [c, 0, x]
  const byte = (n: number): string =>
    Math.round(Math.max(0, Math.min(1, n + m)) * 255)
      .toString(16)
      .padStart(2, '0')
  return `#${byte(r)}${byte(g)}${byte(b)}`.toUpperCase()
}

interface EyeDropperApi {
  open(): Promise<{ sRGBHex: string }>
}

/** «Свой цвет»: 2D-поле насыщенности и яркости, шкала оттенка, предпросмотр тонов Material You, HEX и пипетка. */
const CustomColor = memo(function CustomColor({
  value,
  dark,
  onChange
}: {
  value: string
  dark: boolean
  onChange: (hex: string) => void
}): React.JSX.Element {
  const normProp = normalizeHex(value) ?? '#7E57C2'
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(normProp))
  const [text, setText] = useState(normProp)
  const hsvRef = useRef(hsv)
  hsvRef.current = hsv
  const svRef = useRef<HTMLDivElement>(null)
  const hueRef = useRef<HTMLDivElement>(null)
  const rafRef = useRef(0)
  const pendingPreviewRef = useRef<string | null>(null)
  const uncommittedRef = useRef<string | null>(null)
  const cancelDragRef = useRef<(() => void) | null>(null)
  const darkRef = useRef(dark)
  darkRef.current = dark
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    if (uncommittedRef.current) return
    const curHex = hsvToHex(hsvRef.current.h, hsvRef.current.s, hsvRef.current.v)
    if (normProp !== curHex) {
      setHsv((prev) => hexToHsv(normProp, prev.h))
      setText(normProp)
    }
  }, [normProp])

  useEffect(
    () => () => {
      cancelDragRef.current?.()
      if (rafRef.current) window.cancelAnimationFrame(rafRef.current)
      if (uncommittedRef.current) {
        const finalHex = uncommittedRef.current
        uncommittedRef.current = null
        onChangeRef.current(finalHex)
      }
    },
    []
  )

  // Во время перетаскивания обновляем только CSS-переменные превью (0 записей на диск и 0 syncGlassAll);
  // сохранение в настройки уходит один раз при pointerup / вводе HEX / стрелках / пипетке.
  const applyLiveCss = useCallback((hex: string): void => {
    const pair = customPairFromSeed(hex)
    applyTokens(document.documentElement, darkRef.current ? pair.dark : pair.light)
  }, [])

  const scheduleEmit = useCallback(
    (hex: string, immediate = false): void => {
      if (immediate) {
        if (rafRef.current) {
          window.cancelAnimationFrame(rafRef.current)
          rafRef.current = 0
        }
        pendingPreviewRef.current = null
        uncommittedRef.current = null
        applyLiveCss(hex)
        onChangeRef.current(hex)
        return
      }
      uncommittedRef.current = hex
      pendingPreviewRef.current = hex
      if (rafRef.current) return
      rafRef.current = window.requestAnimationFrame(() => {
        rafRef.current = 0
        if (pendingPreviewRef.current) {
          const next = pendingPreviewRef.current
          pendingPreviewRef.current = null
          applyLiveCss(next)
        }
      })
    },
    [applyLiveCss]
  )

  const commitDrag = useCallback((): void => {
    const finalHex = uncommittedRef.current
    if (!finalHex) return
    scheduleEmit(finalHex, true)
  }, [scheduleEmit])

  const applyHsv = useCallback(
    (next: Hsv, immediate = false): void => {
      const clamped: Hsv = {
        h: ((next.h % 360) + 360) % 360,
        s: Math.max(0, Math.min(1, next.s)),
        v: Math.max(0, Math.min(1, next.v))
      }
      hsvRef.current = clamped
      setHsv(clamped)
      const hex = hsvToHex(clamped.h, clamped.s, clamped.v)
      setText(hex)
      scheduleEmit(hex, immediate)
    },
    [scheduleEmit]
  )

  const pickSv = useCallback(
    (clientX: number, clientY: number, immediate = false): void => {
      const el = svRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      if (!r.width || !r.height) return
      const s = Math.max(0, Math.min(1, (clientX - r.left) / r.width))
      const v = Math.max(0, Math.min(1, 1 - (clientY - r.top) / r.height))
      applyHsv({ h: hsvRef.current.h, s, v }, immediate)
    },
    [applyHsv]
  )

  const pickHue = useCallback(
    (clientX: number, immediate = false): void => {
      const el = hueRef.current
      if (!el) return
      const r = el.getBoundingClientRect()
      if (!r.width) return
      const ratio = Math.max(0, Math.min(1, (clientX - r.left) / r.width))
      applyHsv({ h: ratio * 360, s: hsvRef.current.s, v: hsvRef.current.v }, immediate)
    },
    [applyHsv]
  )

  // Перетаскивание вешаем на window по pointerId (с e.preventDefault), чтобы выделение текста
  // или слетевший pointerCapture в Chromium не обрывали движение курсора по палитре.
  const startDrag = useCallback(
    (kind: 'sv' | 'hue', e: React.PointerEvent<HTMLDivElement>): void => {
      if (e.button !== 0) return
      e.preventDefault()
      cancelDragRef.current?.()
      const el = e.currentTarget
      const pointerId = e.pointerId
      try {
        el.setPointerCapture(pointerId)
      } catch {
        // синтетическое событие без активного pointerId — window-слушатели всё равно доведут жест
      }
      const update = (cx: number, cy: number, immediate: boolean): void => {
        if (kind === 'sv') pickSv(cx, cy, immediate)
        else pickHue(cx, immediate)
      }
      update(e.clientX, e.clientY, false)
      let done = false
      const cleanup = (commit: boolean, cx?: number, cy?: number): void => {
        if (done) return
        done = true
        if (cancelDragRef.current === abort) cancelDragRef.current = null
        window.removeEventListener('pointermove', onMove, true)
        window.removeEventListener('pointerup', onUp, true)
        window.removeEventListener('pointercancel', onCancel, true)
        window.removeEventListener('blur', onBlur)
        try {
          if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId)
        } catch {
          // захват уже снят
        }
        if (commit && cx !== undefined && cy !== undefined) update(cx, cy, true)
        else if (commit) commitDrag()
      }
      const onMove = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId) return
        if (ev.pointerType === 'mouse' && (ev.buttons & 1) === 0) {
          cleanup(true, ev.clientX, ev.clientY)
          return
        }
        update(ev.clientX, ev.clientY, false)
      }
      const onUp = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId) return
        cleanup(true, ev.clientX, ev.clientY)
      }
      const onCancel = (ev: PointerEvent): void => {
        if (ev.pointerId !== pointerId) return
        cleanup(true)
      }
      const onBlur = (): void => cleanup(true)
      const abort = (): void => cleanup(false)
      cancelDragRef.current = abort
      window.addEventListener('pointermove', onMove, true)
      window.addEventListener('pointerup', onUp, true)
      window.addEventListener('pointercancel', onCancel, true)
      window.addEventListener('blur', onBlur)
    },
    [commitDrag, pickHue, pickSv]
  )

  const currentHex = hsvToHex(hsv.h, hsv.s, hsv.v)
  const hueHex = hsvToHex(hsv.h, 1, 1)
  const previewTokens = useMemo(() => {
    const pair = customPairFromSeed(currentHex)
    return dark ? pair.dark : pair.light
  }, [currentHex, dark])

  const EyeDropperCtor = (window as unknown as { EyeDropper?: new () => EyeDropperApi }).EyeDropper
  const runPipette = async (): Promise<void> => {
    if (!EyeDropperCtor) return
    try {
      const res = await new EyeDropperCtor().open()
      const picked = normalizeHex(res.sRGBHex)
      if (picked) {
        const nextHsv = hexToHsv(picked, hsvRef.current.h)
        hsvRef.current = nextHsv
        setHsv(nextHsv)
        setText(picked)
        scheduleEmit(picked, true)
      }
    } catch {
      // Пользователь отменил пипетку по Esc.
    }
  }

  return (
    <div className="own-picker">
      <div
        ref={svRef}
        className="own-sv"
        role="slider"
        tabIndex={0}
        aria-label="Насыщенность и яркость"
        aria-valuetext={`${currentHex}, насыщенность ${Math.round(hsv.s * 100)}%, яркость ${Math.round(hsv.v * 100)}%`}
        style={{ backgroundColor: hueHex }}
        onDragStart={(e) => e.preventDefault()}
        onPointerDown={(e) => startDrag('sv', e)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 0.1 : 0.02
          if (e.key === 'ArrowRight') {
            e.preventDefault()
            applyHsv({ ...hsvRef.current, s: hsvRef.current.s + step }, true)
          } else if (e.key === 'ArrowLeft') {
            e.preventDefault()
            applyHsv({ ...hsvRef.current, s: hsvRef.current.s - step }, true)
          } else if (e.key === 'ArrowUp') {
            e.preventDefault()
            applyHsv({ ...hsvRef.current, v: hsvRef.current.v + step }, true)
          } else if (e.key === 'ArrowDown') {
            e.preventDefault()
            applyHsv({ ...hsvRef.current, v: hsvRef.current.v - step }, true)
          }
        }}
      >
        <span
          className="own-cursor"
          style={{
            left: `${hsv.s * 100}%`,
            top: `${(1 - hsv.v) * 100}%`,
            backgroundColor: currentHex
          }}
        />
      </div>

      <div
        ref={hueRef}
        className="own-hue"
        role="slider"
        tabIndex={0}
        aria-label="Оттенок"
        aria-valuemin={0}
        aria-valuemax={360}
        aria-valuenow={Math.round(hsv.h)}
        onDragStart={(e) => e.preventDefault()}
        onPointerDown={(e) => startDrag('hue', e)}
        onKeyDown={(e) => {
          const step = e.shiftKey ? 15 : 3
          if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
            e.preventDefault()
            applyHsv({ ...hsvRef.current, h: hsvRef.current.h + step }, true)
          } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
            e.preventDefault()
            applyHsv({ ...hsvRef.current, h: hsvRef.current.h - step }, true)
          }
        }}
      >
        <span className="own-hue-thumb" style={{ left: `${(hsv.h / 360) * 100}%`, backgroundColor: hueHex }} />
      </div>

      <div className="own-bar">
        <div className="own-tones" title="Базовый цвет и оттенки палитры Material You">
          <span className="own-tone main" style={{ background: currentHex }} />
          <span className="own-tone" style={{ background: previewTokens.primary }} />
          <span className="own-tone" style={{ background: previewTokens.pc }} />
          <span className="own-tone" style={{ background: previewTokens.tc }} />
        </div>
        <input
          className="own-hex"
          value={text}
          spellCheck={false}
          maxLength={7}
          aria-label="Цвет в формате HEX"
          onChange={(e) => {
            const v = e.target.value.trim()
            setText(v)
            const norm = normalizeHex(v)
            if (norm) {
              const nextHsv = hexToHsv(norm, hsvRef.current.h)
              hsvRef.current = nextHsv
              setHsv(nextHsv)
              scheduleEmit(norm, true)
            }
          }}
          onBlur={() => setText(currentHex)}
        />
        {EyeDropperCtor && (
          <button
            type="button"
            className="own-pipette"
            aria-label="Выбрать цвет с экрана"
            title="Пипетка — взять цвет с экрана"
            onClick={() => void runPipette()}
          >
            <Icon name="colorize" />
          </button>
        )}
      </div>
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
            className={'swatch own' + (palette === 'custom' ? ' on' : '') + (isLightHex(customColor) ? ' light-ink' : '')}
            title="Свой цвет"
            style={{ background: customColor, color: isLightHex(customColor) ? '#1d1b20' : '#ffffff' }}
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
        {palette === 'custom' && (
          <CustomColor
            value={customColor}
            dark={scheme === 'dark' || (scheme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches)}
            onChange={(next) => set({ customColor: next })}
          />
        )}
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

const TabsSection = memo(function TabsSection({
  scrollRef
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
}): React.JSX.Element {
  const sleepAfter = useStore((s) => s.settings.sleepAfter)
  const archiveAfter = useStore((s) => s.settings.archiveAfter)
  const memorySaver = useStore((s) => s.settings.memorySaver)
  const powerMode = useStore((s) => s.powerMode)
  const set = useStore.getState().setSettings
  const secRef = useRef<HTMLElement>(null)
  const [visible, setVisible] = useState(false)
  const [docHidden, setDocHidden] = useState(() => document.hidden)
  const [mem, setMem] = useState<MemorySummary | null>(null)
  const [purging, setPurging] = useState(false)
  const [purgeNote, setPurgeNote] = useState<string | null>(null)

  useEffect(() => {
    const onVis = (): void => setDocHidden(document.hidden)
    document.addEventListener('visibilitychange', onVis)
    return () => document.removeEventListener('visibilitychange', onVis)
  }, [])

  useEffect(() => {
    const el = secRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (entry) setVisible(entry.isIntersecting)
      },
      { root: scrollRef.current, rootMargin: '140px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [scrollRef])

  const loadMem = useCallback((): void => {
    void window.masaki.memory.stats().then((next) => {
      if (next) setMem(next)
    })
  }, [])

  useEffect(() => {
    if (!visible || powerMode !== 'active' || docHidden) return
    loadMem()
    const t = window.setInterval(loadMem, 4000)
    return () => window.clearInterval(t)
  }, [visible, powerMode, docHidden, loadMem])

  const purgeNow = async (): Promise<void> => {
    setPurging(true)
    setPurgeNote(null)
    try {
      const res = await window.masaki.memory.purge()
      const saved = Math.max(0, res.beforeMb - res.afterMb)
      if (res.unloaded > 0 && saved >= 8) setPurgeNote(`Выгружено вкладок: ${res.unloaded} · освобождено ${saved} МБ`)
      else if (res.unloaded > 0) setPurgeNote(`Выгружено вкладок: ${res.unloaded}`)
      else if (saved >= 8) setPurgeNote(`Освобождено ${saved} МБ`)
      else if (res.liveAfter > 0) setPurgeNote('Кэш очищен · открытые страницы защищены (активная, звук или ввод)')
      else setPurgeNote('Фоновая память очищена')
      loadMem()
    } finally {
      setPurging(false)
    }
  }

  return (
    <section ref={secRef}>
      <h2>Вкладки и память</h2>
      <p className="hint">При запуске и открытии ссылки в фоне страница загружается только после выбора вкладки.</p>
      <div className="mem-box">
        <div className="mem-info">
          <div className="mem-main">
            <span className="mem-total">{mem ? `${mem.privateMb} МБ` : '—'}</span>
            {mem && <span className="mem-priv">рабочий набор: {mem.totalMb} МБ</span>}
          </div>
          <div className="mem-meta">
            {mem
              ? `Ядро ${mem.browserMb} МБ · GPU ${mem.gpuMb} МБ · Интерфейс ${mem.uiMb} МБ · Вкладки ${mem.tabsMb} МБ · живых страниц: ${mem.liveWebviews}`
              : 'Измеряю процессы Masaki…'}
          </div>
          {purgeNote && <span className="mem-note">{purgeNote}</span>}
        </div>
        <div className="mem-acts">
          <button className="tonal" disabled={purging} onClick={() => void purgeNow()}>
            <Icon name="memory" />
            {purging ? 'Очищаю…' : 'Освободить память'}
          </button>
        </div>
      </div>
      <div className="set-row">
        <span>
          Экономия памяти и видеопамяти
          <small>
            Сбалансированная держит в RAM до 6 живых фоновых вкладок, максимальная — до 3 и выгружает неактивные не
            позже чем через 3 минуты.
          </small>
        </span>
        <Seg<MemorySaverMode>
          label="Экономия памяти и видеопамяти"
          value={memorySaver}
          onChange={(v) => set({ memorySaver: v })}
          options={[
            ['balanced', 'Сбалансированная'],
            ['aggressive', 'Максимальная'],
            ['off', 'Выкл']
          ]}
        />
      </div>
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
            ['2', '2 мин'],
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

const TraySection = memo(function TraySection(): React.JSX.Element | null {
  const trayEnabled = useStore((s) => s.settings.trayEnabled)
  const trayOnClose = useStore((s) => s.settings.trayOnClose)
  const trayDeepSleep = useStore((s) => s.settings.trayDeepSleep)
  const set = useStore.getState().setSettings
  if (window.masaki.incognito) return null

  return (
    <section>
      <h2>Системный трей</h2>
      <p className="hint">
        В трее Masaki держит минимальный расход оперативной и видеопамяти, но мгновенно открывается по клику на значок.
      </p>
      <div className="set-row">
        <span>
          Значок Masaki в системном трее
          <small>Показывает значок рядом с часами Windows для быстрого возврата и фоновой работы</small>
        </span>
        <Switch
          label="Значок в системном трее"
          on={trayEnabled}
          onChange={(v) => set(v ? { trayEnabled: true } : { trayEnabled: false, trayOnClose: false })}
        />
      </div>
      <div className="set-row">
        <span>
          Сворачивать в трей при закрытии окна
          <small>Нажатие на крестик прячет окно в трей вместо полного выхода (выход — через правый клик по значку)</small>
        </span>
        <Switch
          label="Сворачивать в трей при закрытии"
          on={trayEnabled && trayOnClose}
          onChange={(v) => set({ trayOnClose: v, ...(v && !trayEnabled ? { trayEnabled: true } : {}) })}
        />
      </div>
      <div className="set-row">
        <span>
          Глубокий сон в трее
          <small>
            Через 3 секунды в трее выгружает обычные вкладки, обои и кэши, а если ничего не играет и не скачивается —
            усыпляет само окно (минимум RAM и GPU). Музыка, звонки, загрузки и введённые формы продолжают работать.
          </small>
        </span>
        <Switch label="Глубокий сон в трее" on={trayDeepSleep} onChange={(v) => set({ trayDeepSleep: v })} />
      </div>
      <div className="set-row">
        <span>
          Скрыть окно сейчас
          <small>Перевести Masaki в режим трея и освободить память</small>
        </span>
        <button className="tonal" onClick={() => window.masaki.tray.hide()}>
          <Icon name="tray" />
          Свернуть в трей
        </button>
      </div>
    </section>
  )
})

const DownloadsSettingsSection = memo(function DownloadsSettingsSection(): React.JSX.Element {
  const downloadDir = useStore((s) => s.settings.downloadDir)
  const downloadAskPath = useStore((s) => s.settings.downloadAskPath)
  const [defaultDir, setDefaultDir] = useState('')
  const set = useStore.getState().setSettings

  useEffect(() => {
    let alive = true
    void window.masaki.downloads.defaultDir().then((dir) => {
      if (alive) setDefaultDir(dir)
    })
    return () => {
      alive = false
    }
  }, [])

  const pickFolder = async (): Promise<void> => {
    const dir = await window.masaki.downloads.pickFolder()
    if (dir) set({ downloadDir: dir })
  }

  return (
    <section>
      <h2>Загрузки</h2>
      <div className="set-row">
        <span>
          Папка для скачивания
          <small className="set-path">{downloadDir || defaultDir || 'Системная папка «Загрузки»'}</small>
        </span>
        <div className="set-acts">
          <button className="app-btn on" onClick={() => void pickFolder()}>
            <Icon name="folderOpen" />
            <span>Выбрать папку…</span>
          </button>
          <button className="app-btn" onClick={() => window.masaki.downloads.openFolder()}>
            <Icon name="openInNew" />
            <span>Открыть</span>
          </button>
          {downloadDir && (
            <button
              className="ib"
              aria-label="Сбросить папку загрузок на стандартную"
              title="Вернуть системную папку «Загрузки»"
              onClick={() => set({ downloadDir: '' })}
            >
              <Icon name="close" />
            </button>
          )}
        </div>
      </div>
      <div className="set-row">
        <span>
          Всегда спрашивать, куда сохранять файлы
          <small>Перед каждой загрузкой откроется выбор папки и имени файла. Пункты «Сохранить как…» спрашивают всегда.</small>
        </span>
        <Switch label="Спрашивать, куда сохранять файлы" on={downloadAskPath} onChange={(next) => set({ downloadAskPath: next })} />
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
      <ShortcutEditor
        scrollRef={scrollRef}
        tabId={tabId}
        draftKey="favoritesDraft"
        items={favorites}
        onChange={onChange}
        addLabel="Добавить"
        allowFolders
      />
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
      // Фаза 1: пакетно считываем все геометрические свойства до любых мутаций classList (0 layout thrashing).
      const visTop = scrollEl.scrollTop
      const visBottom = visTop + scrollEl.clientHeight
      const restoring = scrollEl.dataset.restoring === '1'
      const sections = inner.children
      const metrics: { sec: HTMLElement; top: number; height: number }[] = []
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i] as HTMLElement
        if (sec.tagName !== 'SECTION') continue
        metrics.push({ sec, top: sec.offsetTop, height: sec.offsetHeight })
      }
      // Фаза 2: применяем классы без повторных чтений геометрии.
      for (let i = 0; i < metrics.length; i++) {
        const { sec, top, height } = metrics[i]
        // Высокие разделы с виртуализованными списками анимируют сами строки — не поднимаем весь раздел в GPU-слой.
        if (height > 1200) {
          visible.add(sec)
          sec.classList.remove('dlp-off', 'dlp-off-top', 'dlp-off-bot', 'dlp-enter-down', 'dlp-enter-up')
          continue
        }
        const bottom = top + height
        const inView = bottom > visTop && top < visBottom
        if (!inView) {
          visible.delete(sec)
          sec.classList.remove('dlp-enter-down', 'dlp-enter-up')
          sec.classList.add('dlp-off', bottom <= visTop ? 'dlp-off-top' : 'dlp-off-bot')
          sec.classList.remove(bottom <= visTop ? 'dlp-off-bot' : 'dlp-off-top')
        } else if (!visible.has(sec)) {
          visible.add(sec)
          sec.classList.remove('dlp-off', 'dlp-off-top', 'dlp-off-bot')
          if (animate && scrolling && !restoring) {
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
        <TabsSection scrollRef={scrollRef} />
        <TraySection />
        <DownloadsSettingsSection />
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
