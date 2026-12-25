import type { ExtensionInfo, ExtMenuItem, PageMenuParams, Shortcut } from '../../shared/types'
import { isSaved, toggleMute, toggleSaved } from './actions'
import type { MenuEntry } from './components/Menu'
import { isTileColor, siteIconColors } from './lib/iconColor'
import { isShape, shapeCycle, type ShapeName } from './lib/shapes'
import { aiModeUrl, hostOf, searchUrl } from './lib/url'
import { toggleGlassForSite } from './lib/glass'
import { isYouCloud } from './lib/youcloud'
import { togglePin } from './lib/extensions'
import {
  assignFavoriteFolder,
  deleteFavoriteFolder,
  folderNames,
  nextFolderName,
  ungroupFavoriteFolder
} from './lib/favoriteFolders'
import { groupColors, useStore } from './store'

const S = useStore.getState

function short(text: string, n = 28): string {
  const t = text.trim().replace(/\s+/g, ' ')
  return t.length > n ? t.slice(0, n) + '…' : t
}

/** Адрес страницы у переводчика: хост кодируется в поддомен (example.com → example-com.translate.goog). */
export function translatePageUrl(pageUrl: string, tl = 'ru'): string | null {
  try {
    const u = new URL(pageUrl)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null
    const host = u.hostname.replace(/-/g, '--').replace(/\./g, '-')
    const params = new URLSearchParams({ _x_tr_sl: 'auto', _x_tr_tl: tl, _x_tr_hl: tl })
    return `https://${host}.translate.goog${u.pathname}${u.search ? '?' + params + '&' + u.search.slice(1) : '?' + params}`
  } catch {
    return null
  }
}

/**
 * Меню страницы. Electron отдаёт координаты клика уже в системе окна — по ним ставим меню,
 * а для «Просмотреть код» и «Копировать картинку» переводим их в координаты самой страницы.
 *
 * Меню — часть интерфейса Masaki, и пока оно открыто, фокус у интерфейса, а не у страницы. Команды правки
 * (копировать, вставить, отменить…) Chromium выполняет в сфокусированном фрейме окна: без фокуса страницы
 * «Копировать» уходило в само меню и ничего не копировало. Поэтому, закрываясь, меню возвращает фокус
 * вкладке (как Chrome после своего меню) — и только потом выполняется пункт.
 */
export function openPageMenu(p: PageMenuParams): void {
  let left = 0
  let top = 0
  let guest: Electron.WebviewTag | null = null
  for (const el of document.querySelectorAll<Electron.WebviewTag>('webview')) {
    try {
      if (el.getWebContentsId() !== p.wcId) continue
      const r = el.getBoundingClientRect()
      left = r.left
      top = r.top
      guest = el
      break
    } catch {
      // этот webview ещё не готов
    }
  }
  const copy = (text: string, title: string) => () => window.masaki.copyText(text, title)
  const act = (a: Parameters<typeof window.masaki.pageAction>[1]) => () => window.masaki.pageAction(p.wcId, a)
  const e: MenuEntry[] = []
  const sep = (): void => {
    if (e.length && e[e.length - 1].kind !== 'sep') e.push({ kind: 'sep' })
  }

  const gx = p.x - left
  const gy = p.y - top
  const videoHint = p.video
  const videoCoords = videoHint && (videoHint.cx > 0 || videoHint.cy > 0) ? { frameURL: videoHint.pageUrl, cx: videoHint.cx, cy: videoHint.cy } : {}
  const media = (op: 'pip' | 'loop' | 'controls' | 'mute' | 'play') => act({ type: 'media', op, x: gx, y: gy, ...videoCoords })
  const lens = (url: string) => () => S().newTab('https://lens.google.com/uploadbyurl?url=' + encodeURIComponent(url))

  if (p.linkURL) {
    e.push(
      { kind: 'item', icon: 'add', label: 'Открыть ссылку в новой вкладке', run: () => S().newTab(p.linkURL, { background: true }) },
      { kind: 'item', icon: 'openInNew', label: 'Открыть ссылку и перейти', run: () => S().newTab(p.linkURL) },
      {
        kind: 'item',
        icon: 'incognito',
        label: 'Открыть ссылку в окне инкогнито',
        disabled: !/^(https?|file):/i.test(p.linkURL),
        run: () => window.masaki.openIncognito(p.linkURL)
      },
      { kind: 'item', icon: 'download', label: 'Сохранить ссылку как…', run: act({ type: 'download', url: p.linkURL, saveAs: true }) },
      { kind: 'item', icon: 'link', label: 'Копировать адрес ссылки', run: copy(p.linkURL, 'Адрес ссылки скопирован') }
    )
    if (p.linkText.trim()) e.push({ kind: 'item', icon: 'copy', label: 'Копировать текст ссылки', run: copy(p.linkText.trim(), 'Текст ссылки скопирован') })
    sep()
  }
  // Видео и аудио: скачивание (прямое, HLS/DASH, Pinterest/YouTube/Reels через yt-dlp), картинка в картинке, кадр, повтор.
  // Показываем и когда <video> прикрыто прозрачным слоем или ссылкой карточки в ленте (p.video из guest.ts).
  const isVideo = p.mediaType === 'video' || !!videoHint
  const isAudio = p.mediaType === 'audio' && !isVideo
  if (isVideo || (isAudio && !p.linkURL)) {
    const f = p.mediaFlags
    const nativeMedia = p.mediaType === 'video' || p.mediaType === 'audio'
    const isPaused = nativeMedia ? f.isPaused : (videoHint?.paused ?? false)
    const isMuted = nativeMedia ? f.isMuted : (videoHint?.muted ?? false)
    const isLooping = nativeMedia ? f.isLooping : (videoHint?.loop ?? false)
    const isControls = nativeMedia ? f.isControlsVisible : (videoHint?.controls ?? false)
    const canToggleControls = nativeMedia ? f.canToggleControls : true
    const hasAudio = nativeMedia ? f.hasAudio : true
    const directSrc = (p.mediaType === 'video' || p.mediaType === 'audio' ? p.srcURL : '') || videoHint?.src || ''
    const directHttp = directSrc && !directSrc.startsWith('blob:') && /^(https?|file):/i.test(directSrc)

    if (isVideo && videoHint) {
      e.push({ kind: 'item', icon: 'download', label: 'Скачать видео', run: act({ type: 'download-video', video: videoHint }) })
      sep()
    }
    e.push({ kind: 'item', icon: isPaused ? 'play' : 'pause', label: isPaused ? 'Воспроизвести' : 'Пауза', run: media('play') })
    if (hasAudio) e.push({ kind: 'item', icon: isMuted ? 'volume' : 'volumeOff', label: isMuted ? 'Включить звук' : 'Выключить звук', run: media('mute') })
    e.push({ kind: 'item', icon: 'loop', label: isLooping ? 'Выключить повтор' : 'Повторять', run: media('loop') })
    if (canToggleControls) {
      e.push({ kind: 'item', icon: 'tune', label: isControls ? 'Скрыть элементы управления' : 'Показать элементы управления', run: media('controls') })
    }
    if (isVideo) {
      e.push(
        { kind: 'item', icon: 'pip', label: 'Картинка в картинке', disabled: nativeMedia ? !f.canShowPictureInPicture : false, run: media('pip') },
        { kind: 'item', icon: 'image', label: 'Скопировать кадр', run: act({ type: 'copy-frame', x: gx, y: gy, ...videoCoords }) }
      )
    }
    if (directHttp) {
      e.push(
        { kind: 'sep' },
        ...(isAudio ? [{ kind: 'item' as const, icon: 'download' as const, label: 'Сохранить аудио как…', run: act({ type: 'download', url: directSrc, saveAs: true }) }] : []),
        { kind: 'item', icon: 'openInNew', label: isVideo ? 'Открыть видео в новой вкладке' : 'Открыть аудио в новой вкладке', run: () => S().newTab(directSrc) },
        { kind: 'item', icon: 'link', label: isVideo ? 'Копировать адрес видео' : 'Копировать адрес аудио', run: copy(directSrc, isVideo ? 'Адрес видео скопирован' : 'Адрес аудио скопирован') }
      )
    }
    sep()
  }
  if (p.mediaType === 'image' && p.srcURL) {
    e.push(
      { kind: 'item', icon: 'image', label: 'Открыть картинку в новой вкладке', run: () => S().newTab(p.srcURL, { background: true }) },
      { kind: 'item', icon: 'download', label: 'Сохранить картинку как…', run: act({ type: 'download', url: p.srcURL, saveAs: true }) },
      // В Chromium RenderFrameHostImpl::CopyImageAt сам вычитает смещение <webview> (TransformRootPointToViewCoordSpace),
      // поэтому для запасного пути передаём сырые координаты окна p.x / p.y — без повторного вычитания ширины панели.
      { kind: 'item', icon: 'copy', label: 'Копировать картинку', run: act({ type: 'copy-image', x: Math.round(p.x), y: Math.round(p.y), srcURL: p.srcURL, frameURL: p.frameURL }) },
      { kind: 'item', icon: 'link', label: 'Копировать адрес картинки', run: copy(p.srcURL, 'Адрес картинки скопирован') },
      { kind: 'item', icon: 'lens', label: 'Найти картинку через Google Lens', disabled: p.srcURL.startsWith('data:') || p.srcURL.startsWith('blob:'), run: lens(p.srcURL) }
    )
    sep()
  }
  if (p.isEditable) {
    for (const w of p.dictionarySuggestions.slice(0, 4)) e.push({ kind: 'item', icon: 'check', label: w, run: act({ type: 'replace', word: w }) })
    if (p.misspelledWord) e.push({ kind: 'item', icon: 'add', label: 'Добавить в словарь', run: act({ type: 'add-word', word: p.misspelledWord }) })
    sep()
    const f = p.editFlags
    e.push(
      { kind: 'item', icon: 'undo', label: 'Отменить', kbd: 'Ctrl Z', disabled: !f.canUndo, run: act({ type: 'edit', cmd: 'undo' }) },
      { kind: 'item', icon: 'redo', label: 'Повторить', kbd: 'Ctrl Y', disabled: !f.canRedo, run: act({ type: 'edit', cmd: 'redo' }) },
      { kind: 'sep' },
      { kind: 'item', icon: 'cut', label: 'Вырезать', kbd: 'Ctrl X', disabled: !f.canCut, run: act({ type: 'edit', cmd: 'cut' }) },
      { kind: 'item', icon: 'copy', label: 'Копировать', kbd: 'Ctrl C', disabled: !f.canCopy, run: act({ type: 'edit', cmd: 'copy' }) },
      { kind: 'item', icon: 'paste', label: 'Вставить', kbd: 'Ctrl V', disabled: !f.canPaste, run: act({ type: 'edit', cmd: 'paste' }) },
      { kind: 'item', icon: 'paste', label: 'Вставить без форматирования', kbd: 'Ctrl Shift V', disabled: !f.canPaste, run: act({ type: 'paste-plain' }) },
      { kind: 'item', icon: 'selectAll', label: 'Выделить всё', kbd: 'Ctrl A', run: act({ type: 'edit', cmd: 'selectAll' }) }
    )
    sep()
  } else if (p.selectionText.trim()) {
    const text = p.selectionText.trim()
    const base = p.pageURL.split('#')[0]
    e.push(
      { kind: 'item', icon: 'copy', label: 'Копировать', kbd: 'Ctrl C', run: act({ type: 'edit', cmd: 'copy' }) },
      { kind: 'item', icon: 'link', label: 'Копировать ссылку на выделенное', run: copy(base + '#:~:text=' + encodeURIComponent(text.slice(0, 300)), 'Ссылка на выделенное скопирована') },
      { kind: 'item', icon: 'search', label: `Найти в Google «${short(text)}»`, run: () => S().newTab(searchUrl(text)) },
      { kind: 'item', icon: 'sparkle', label: `Спросить AI Mode о «${short(text)}»`, run: () => S().newTab(aiModeUrl(text)) },
      {
        kind: 'item',
        icon: 'translate',
        label: 'Перевести выделенное',
        run: () => S().newTab('https://translate.google.com/?sl=auto&tl=ru&op=translate&text=' + encodeURIComponent(text))
      }
    )
    sep()
  }
  if (!p.linkURL && !p.isEditable && !p.selectionText.trim() && p.mediaType === 'none' && !videoHint) {
    const web = /^https?:/i.test(p.pageURL)
    e.push(
      { kind: 'item', icon: 'back', label: 'Назад', kbd: 'Alt ←', disabled: !p.canGoBack, run: act({ type: 'back' }) },
      { kind: 'item', icon: 'forward', label: 'Вперёд', kbd: 'Alt →', disabled: !p.canGoForward, run: act({ type: 'forward' }) },
      { kind: 'item', icon: 'reload', label: 'Обновить', kbd: 'Ctrl R', run: act({ type: 'reload' }) },
      { kind: 'sep' },
      {
        kind: 'item',
        icon: 'translate',
        label: 'Перевести на русский',
        disabled: !web,
        // Формат «translate.google.com/translate?u=…» Google отключил; живой путь — домен *.translate.goog
        // прямо в целевой вкладке/половине Split/Glance: ссылки внутри тоже переводятся.
        run: () => {
          const url = translatePageUrl(p.pageURL)
          if (!url) return
          if (guest?.isConnected) void guest.loadURL(url).catch(() => undefined)
          else S().navigate(url, { raw: true })
        }
      },
      { kind: 'item', icon: 'qr', label: 'Создать QR-код страницы', run: () => S().showQr(p.pageURL) },
      {
        kind: 'item',
        icon: 'add',
        label: 'Установить как приложение…',
        disabled: !web,
        run: () => {
          const activeTab = S().active()
          const tabTitle = activeTab?.kind === 'web' && activeTab.url === p.pageURL ? activeTab.title?.trim() : ''
          const appName = tabTitle && !/^https?:\/\//i.test(tabTitle) ? tabTitle : hostOf(p.pageURL)
          void window.masaki.favicon(p.pageURL).then(async (icon) => {
            const r = await window.masaki.apps.install(p.pageURL, appName, icon ?? undefined)
            if (r.ok) {
              S().showCopied({
                title: `Приложение «${appName}»`,
                note: r.shortcut ? 'Ярлык добавлен на рабочий стол' : 'Открыто в отдельном окне'
              })
            }
          })
        }
      },
      { kind: 'item', icon: 'download', label: 'Сохранить страницу как…', kbd: 'Ctrl S', run: act({ type: 'save-page' }) },
      { kind: 'item', icon: 'pdf', label: 'Сохранить как PDF…', run: act({ type: 'pdf' }) },
      { kind: 'item', icon: 'print', label: 'Печать…', kbd: 'Ctrl P', run: act({ type: 'print' }) },
      {
        kind: 'item',
        icon: 'code',
        label: 'Просмотр кода страницы',
        kbd: 'Ctrl U',
        disabled: p.pageURL.startsWith('view-source:'),
        run: () => {
          if (!p.pageURL.startsWith('view-source:')) S().newTab('view-source:' + p.pageURL)
        }
      }
    )
    // Аддон «Прозрачные сайты»: быстро выключить или вернуть для этого сайта.
    const g = S().settings.addons.glass
    if ((g.enabled || isYouCloud(p.pageURL)) && web) {
      const off = g.exclude.includes(hostOf(p.pageURL))
      const label = isYouCloud(p.pageURL) ? off ? 'Прозрачный фон YouCloud' : 'Оригинальный фон YouCloud'
        : off ? 'Вернуть прозрачность на этом сайте' : 'Выключить прозрачность на этом сайте'
      e.push({ kind: 'item', icon: 'layers', label, run: () => toggleGlassForSite(p.pageURL) })
    }
    sep()
  }
  // Пункты расширений (chrome.contextMenus): у расширения с несколькими пунктами — его имя заголовком.
  if (p.extItems?.length) {
    const add = (items: ExtMenuItem[]): void => {
      for (const it of items) {
        if (it.type === 'separator') e.push({ kind: 'sep' })
        else if (it.children?.length) {
          e.push({ kind: 'header', label: it.label })
          add(it.children)
        } else
          e.push({
            kind: 'item',
            icon: it.type !== 'normal' && it.checked ? 'check' : 'extension',
            label: it.label,
            disabled: !it.enabled,
            run: () => window.masaki.extensions.menuClick(it.index)
          })
      }
    }
    add(p.extItems)
    sep()
  }
  e.push({ kind: 'item', icon: 'code', label: 'Просмотреть код элемента', kbd: 'F12', run: act({ type: 'inspect', x: p.x - left, y: p.y - top }) })
  S().openMenu(p.x, p.y, e, () => {
    if (guest?.isConnected) guest.focus()
  })
}

/** Меню кнопки расширения: закрепить, параметры, управление, удалить. */
export function openExtMenu(x: number, y: number, id: string, info?: ExtensionInfo): void {
  const pinned = S().settings.addons.pinnedExtensions.includes(id)
  S().openMenu(x, y, [
    { kind: 'header', label: info?.name ?? 'Расширение', sub: info?.store ? 'Chrome Web Store' : info ? 'распакованное' : undefined },
    { kind: 'item', icon: 'pin', label: pinned ? 'Открепить от адреса' : 'Закрепить у адреса', run: () => togglePin(id) },
    ...(info?.options ? [{ kind: 'item' as const, icon: 'settings' as const, label: 'Параметры', run: () => S().newTab(info.options) }] : []),
    { kind: 'item', icon: 'extension', label: 'Управление расширениями', run: () => S().openAddons() },
    { kind: 'sep' },
    {
      kind: 'item',
      icon: 'delete',
      danger: true,
      label: info?.store ? 'Удалить расширение' : 'Удалить из Masaki',
      run: () => void window.masaki.extensions.remove(id)
    }
  ])
}

/** Меню вкладки: в боковой панели и в капсуле. */
export function openTabMenu(x: number, y: number, id: string): void {
  const s = S()
  const t = s.tabs.find((x) => x.id === id)
  if (!t) return
  const i = s.tabs.indexOf(t)
  const active = s.active()
  const inSplit = !!s.split && (s.split.a === id || s.split.b === id)
  const groupItems: MenuEntry[] = [
    { kind: 'item', icon: 'add', label: 'В новую группу', run: () => S().addToGroup(id, 'new') },
    ...s.groups
      .filter((g) => g.id !== t.group)
      .map((g): MenuEntry => ({ kind: 'item', icon: 'tab', label: `В группу «${g.name}»`, run: () => S().addToGroup(id, g.id) })),
    ...(t.group ? [{ kind: 'item', icon: 'close', label: 'Убрать из группы', run: () => S().removeFromGroup(id) } as MenuEntry] : [])
  ]
  S().openMenu(x, y, [
    { kind: 'header', label: t.title || hostOf(t.url), sub: t.kind === 'web' ? hostOf(t.url) : undefined },
    { kind: 'item', icon: 'add', label: 'Новая вкладка', kbd: 'Ctrl T', run: () => S().newTab() },
    { kind: 'item', icon: 'copy', label: 'Дублировать', disabled: t.kind !== 'web', run: () => S().duplicateTab(id) },
    inSplit
      ? { kind: 'item', icon: 'close', label: 'Убрать разделение экрана', run: () => S().closeSplit() }
      : {
          kind: 'item',
          icon: 'tab',
          label: 'Открыть рядом с текущей',
          disabled: t.kind !== 'web' || active.kind !== 'web' || active.id === id,
          run: () => S().openSplit(id)
        },
    { kind: 'sep' },
    isSaved('favorites', t)
      ? { kind: 'item', icon: 'starFilled', label: 'Убрать из избранного', run: () => toggleSaved('favorites', t) }
      : { kind: 'item', icon: 'star', label: 'Добавить в избранное', disabled: t.kind !== 'web', run: () => toggleSaved('favorites', t) },
    isSaved('shortcuts', t)
      ? { kind: 'item', icon: 'sparkle', label: 'Убрать с новой вкладки', run: () => toggleSaved('shortcuts', t) }
      : { kind: 'item', icon: 'sparkle', label: 'Добавить на новую вкладку', disabled: t.kind !== 'web', run: () => toggleSaved('shortcuts', t) },
    { kind: 'sep' },
    ...groupItems,
    {
      kind: 'item',
      icon: t.muted ? 'volume' : 'volumeOff',
      label: t.muted ? 'Включить звук на сайте' : 'Выключить звук на сайте',
      disabled: t.kind !== 'web',
      run: () => toggleMute(id)
    },
    { kind: 'sep' },
    { kind: 'item', icon: 'close', label: 'Закрыть', kbd: 'Ctrl W', run: () => S().closeTab(id) },
    { kind: 'item', icon: 'close', label: 'Закрыть другие вкладки', disabled: s.tabs.length < 2, run: () => S().closeOthers(id) },
    { kind: 'item', icon: 'down', label: 'Закрыть вкладки ниже', disabled: i === s.tabs.length - 1, run: () => S().closeBelow(id) },
    { kind: 'item', icon: 'history', label: 'Вернуть закрытую вкладку', kbd: 'Ctrl Shift T', disabled: !s.closed.length, run: () => S().reopenTab() }
  ])
}

/** Меню группы вкладок: переименовать, цвет, разгруппировать, закрыть. */
export function openGroupMenu(x: number, y: number, id: string, rename: () => void): void {
  const g = S().groups.find((x) => x.id === id)
  if (!g) return
  S().openMenu(x, y, [
    { kind: 'header', label: g.name, sub: 'Группа вкладок' },
    { kind: 'item', icon: 'tune', label: 'Переименовать', run: rename },
    ...groupColors.map(
      (c, i): MenuEntry => ({
        kind: 'item',
        icon: c === g.color ? 'check' : 'layers',
        label: ['Синий', 'Зелёный', 'Жёлтый', 'Красный', 'Фиолетовый', 'Розовый', 'Бирюзовый', 'Оранжевый'][i],
        run: () => S().updateGroup(id, { color: c })
      })
    ),
    { kind: 'sep' },
    { kind: 'item', icon: g.collapsed ? 'down' : 'up', label: g.collapsed ? 'Развернуть' : 'Свернуть', run: () => S().updateGroup(id, { collapsed: !g.collapsed }) },
    { kind: 'item', icon: 'tab', label: 'Разгруппировать', run: () => S().ungroup(id) },
    { kind: 'item', icon: 'close', danger: true, label: 'Закрыть группу', run: () => S().closeGroup(id) }
  ])
}

/** Меню плитки избранного или ярлыка: форма, цвет, открыть, группы, убрать. */
export function openTileMenu(
  x: number,
  y: number,
  list: 'favorites' | 'shortcuts',
  index: number,
  opts?: { onFolder?: (name: string, edit?: boolean) => void }
): void {
  const items = S().settings[list]
  const item = items[index]
  if (!item) return
  const current: ShapeName = isShape(item.shape) ? item.shape : shapeCycle[index % shapeCycle.length]
  const save = (next: Shortcut[]): void => S().setSettings({ [list]: next })
  // Меню не закрываем: пусть плитка на глазах перетекает в новую форму или цвет, а выбранное в ряду сразу отмечается.
  const refresh = (patch: (e: MenuEntry) => MenuEntry): void =>
    useStore.setState((st) => (st.menu ? { menu: { ...st.menu, entries: st.menu.entries.map(patch) } } : {}))
  const pick = (shape: ShapeName): void => {
    save(S().settings[list].map((it, j) => (j === index ? { ...it, shape } : it)))
    refresh((e) => (e.kind === 'shapes' ? { ...e, current: shape } : e))
  }
  const pickColor = (color: string | undefined): void => {
    // «Авто» — поля нет совсем, а не пустое: так цвет снова берётся из значка и в файлах настроек ничего лишнего.
    save(
      S().settings[list].map((it, j) => {
        if (j !== index) return it
        const { color: _was, ...rest } = it
        return color ? { ...rest, color } : rest
      })
    )
    refresh((e) => (e.kind === 'colors' ? { ...e, current: color } : e))
  }
  const folderEntries: MenuEntry[] = []
  if (list === 'favorites') {
    const curFolder = item.folder?.trim()
    const others = folderNames(items).filter((g) => g !== curFolder)
    folderEntries.push({
      kind: 'item',
      icon: 'folder',
      label: 'Новая группа',
      run: () => {
        const cur = S().settings.favorites
        const name = nextFolderName(cur)
        save(assignFavoriteFolder(cur, index, name))
        opts?.onFolder?.(name, true)
      }
    })
    if (others.length > 0 && others.length <= 3) {
      for (const g of others) {
        folderEntries.push({
          kind: 'item',
          icon: 'folderOpen',
          label: `В группу «${g}»`,
          run: () => save(assignFavoriteFolder(S().settings.favorites, index, g))
        })
      }
    } else if (others.length > 3) {
      folderEntries.push({
        kind: 'sub',
        icon: 'folderOpen',
        label: 'Перенести в группу',
        items: others.map((g) => ({
          icon: 'folderOpen',
          label: g,
          run: () => save(assignFavoriteFolder(S().settings.favorites, index, g))
        }))
      })
    }
    if (item.folder) {
      folderEntries.push({
        kind: 'item',
        icon: 'close',
        label: 'Убрать из группы',
        run: () => save(assignFavoriteFolder(S().settings.favorites, index, undefined))
      })
    }
  }
  S().openMenu(x, y, [
    { kind: 'header', label: item.title, sub: hostOf(item.url) },
    { kind: 'shapes', current, pick },
    {
      kind: 'colors',
      current: isTileColor(item.color) ? item.color.toLowerCase() : undefined,
      auto: siteIconColors(item.url),
      pick: pickColor
    },
    { kind: 'sep' },
    { kind: 'item', icon: 'add', label: 'Открыть в новой вкладке', run: () => S().newTab(item.url) },
    { kind: 'item', icon: 'link', label: 'Копировать адрес', run: () => window.masaki.copyText(item.url, 'Адрес скопирован') },
    ...(folderEntries.length ? [{ kind: 'sep' as const }, ...folderEntries] : []),
    { kind: 'sep' },
    {
      kind: 'item',
      icon: 'delete',
      danger: true,
      label: list === 'favorites' ? 'Убрать из избранного' : 'Удалить ярлык',
      run: () => save(S().settings[list].filter((_, j) => j !== index))
    }
  ])
}

/** Меню группы избранного: открыть, открыть все во вкладках, переименовать, расформировать, удалить. */
export function openFavFolderMenu(x: number, y: number, name: string, opts: { open: () => void; rename: () => void }): void {
  const clean = name.trim()
  const entries = S().settings.favorites.filter((f) => f.folder?.trim() === clean)
  if (!entries.length) return
  const save = (next: Shortcut[]): void => S().setSettings({ favorites: next })
  S().openMenu(x, y, [
    { kind: 'header', label: name, sub: `Группа избранного · ${entries.length}` },
    { kind: 'item', icon: 'folderOpen', label: 'Открыть группу', run: opts.open },
    {
      kind: 'item',
      icon: 'openInNew',
      label: 'Открыть все во вкладках',
      run: () => {
        const s = S()
        if (s.active().kind === 'newtab') s.navigate(entries[0].url, { raw: true })
        else s.newTab(entries[0].url)
        for (const f of entries.slice(1).reverse()) s.newTab(f.url, { background: true })
      }
    },
    { kind: 'item', icon: 'edit', label: 'Переименовать', run: opts.rename },
    { kind: 'sep' },
    { kind: 'item', icon: 'tab', label: 'Расформировать группу', run: () => save(ungroupFavoriteFolder(S().settings.favorites, name)) },
    { kind: 'item', icon: 'delete', danger: true, label: 'Удалить группу', run: () => save(deleteFavoriteFolder(S().settings.favorites, name)) }
  ])
}

/** Меню для полей ввода самого интерфейса (палитра, поиск на странице, настройки). */
export function openInputMenu(x: number, y: number, el: HTMLInputElement | HTMLTextAreaElement): void {
  const hasSel = (el.selectionEnd ?? 0) > (el.selectionStart ?? 0)
  const edit = (cmd: 'cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo') => () => {
    el.focus()
    window.masaki.uiEdit(cmd)
  }
  // Закрыли меню без выбора — фокус обратно в поле, как было до правого клика.
  const restore = (): void => {
    if (el.isConnected) el.focus()
  }
  S().openMenu(
    x,
    y,
    [
      { kind: 'item', icon: 'cut', label: 'Вырезать', kbd: 'Ctrl X', disabled: !hasSel, run: edit('cut') },
      { kind: 'item', icon: 'copy', label: 'Копировать', kbd: 'Ctrl C', disabled: !hasSel, run: edit('copy') },
      { kind: 'item', icon: 'paste', label: 'Вставить', kbd: 'Ctrl V', run: edit('paste') },
      { kind: 'sep' },
      { kind: 'item', icon: 'selectAll', label: 'Выделить всё', kbd: 'Ctrl A', run: edit('selectAll') }
    ],
    restore
  )
}
