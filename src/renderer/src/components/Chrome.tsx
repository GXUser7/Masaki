import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  closeFind,
  findInPage,
  goBack,
  goForward,
  openFavorite,
  printPage,
  reloadOrStop,
  toggleDevtools,
  toggleFavorite,
  toggleMute,
  zoom
} from '../actions'
import { shapes } from '../lib/shapes'
import QRCode from 'qrcode'
import { hostOf, originOf } from '../lib/url'
import { formatBytes } from '../lib/format'
import { useReorder } from '../lib/reorder'
import { favoriteGroups, moveFavoriteGroup, renameFavoriteFolder } from '../lib/favoriteFolders'
import { useSiteIcon } from '../lib/iconColor'
import { useSearchDrop } from '../lib/searchDrop'
import { openGoogleAccount } from '../lib/googleAccount'
import { siteCookieDomain } from '../../../shared/site'
import type { CertErrorInfo, DownloadInfo, ExtAction, ExtensionInfo, TabGroup, UpdateState } from '../../../shared/types'
import { actionFor, actionIcon, badgeColor, pressAction, STORE_URL, togglePin, useExtensions } from '../lib/extensions'
import { tabIdOfWebContents, useStore, wv, type Tab } from '../store'
import { Icon } from './Icon'
import { SearchDropHint } from './SearchDropHint'
import { AddressLabel, Fav, Grain, ProgressRing, ShapeTile, subscribeCursor, TabFav, useHoverOverPage } from './parts'
import { LoadFill, MiniPlayer, WinButtons } from './Extras'
import { openYouCloud } from '../lib/youcloud'
import { syncHint, syncStatusText } from './SyncSection'
import { ProfilesBlock } from './Profiles'
import { openExtMenu, openFavFolderMenu, openGroupMenu, openTabMenu, openTileMenu, translatePageUrl } from '../menus'

/** Есть что сказать об обновлении: скачано и ждёт перезапуска, или вышла версия, которую предлагаем скачать. */
const updateNews = (u: UpdateState | null): boolean => u?.status === 'ready' || u?.status === 'available'

/** Кнопка меню; точка на ней — обновление ждёт (как у Chrome), сам пункт — первым в меню. */
function MenuButton({ className }: { className: string }): React.JSX.Element {
  const news = useStore((s) => updateNews(s.update))
  return (
    <button
      className={className + (news ? ' has-update' : '')}
      aria-label={news ? 'Меню — есть обновление Masaki' : 'Меню'}
      title={news ? 'Меню · есть обновление Masaki' : 'Меню'}
      onClick={() => useStore.getState().setPopover('menu')}
    >
      <Icon name="more" />
    </button>
  )
}

function useActive(): Tab {
  return useStore((s) => s.tabs.find((t) => t.id === s.activeId) ?? s.tabs[0])
}

/**
 * Адресная капсула (3a · Авто-этажи): «назад» и «вперёд» живут 1-в-1 внутри неё и выезжают пружиной,
 * только когда есть куда идти. Пока под текст адреса хватает >= 96 px — это один ряд 48 px; когда
 * стрелки, звезда или закреплённые расширения теснят ссылку — капсула FLIP-пружиной раскрывается в
 * 2 этажа без пустого пространства (сверху чистый адрес, снизу ← → + расширения + сплит «Страница»).
 */
function AddressBar({ where }: { where: 'side' | 'cap' }): React.JSX.Element {
  const t = useActive()
  const sidebarCollapsed = useStore((s) => (where === 'side' ? s.settings.sidebarCollapsed : false))
  const fav = useStore((s) => s.settings.favorites.some((f) => f.url === t.url))
  const popoverOpen = useStore((s) => s.popover === 'extensions')
  const { actions, list, tabId } = useExtensions()
  const pinnedIds = useStore((s) => s.settings.addons.pinnedExtensions)
  const shownExt = useMemo(
    () => pinnedIds.map((id) => actions.find((a) => a.id === id)).filter((a): a is ExtAction => !!a),
    [pinnedIds, actions]
  )
  const s = useStore.getState
  const web = t.kind === 'web'
  const site = web && /^https?:/i.test(t.url)
  const secure = t.url.startsWith('https:') && !t.certBypassed

  const barRef = useRef<HTMLDivElement>(null)
  const [barW, setBarW] = useState(264)
  useLayoutEffect(() => {
    if (where !== 'side' || sidebarCollapsed) return
    const el = barRef.current
    if (!el) return
    const sync = (): void => {
      if (el.clientWidth > 0) setBarW(el.clientWidth)
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    return () => ro.disconnect()
  }, [where, sidebarCollapsed])

  const arrowCount = (web && t.canBack ? 1 : 0) + (web && t.canFwd ? 1 : 0)
  const pinnedCount = shownExt.length
  const loadCount = arrowCount + pinnedCount
  const innerW = Math.max(200, barW - 8)
  const navW = arrowCount === 2 ? 86 : arrowCount === 1 ? 44 : 0
  const pinW = pinnedCount > 0 ? pinnedCount * 36 + (pinnedCount - 1) * 2 + 2 : 0
  const splitW = web ? 66 : 38
  const leadStarW = (site ? 48 : 24) + (web && fav ? 30 : 0)
  const twoFloor = where === 'side' && web && innerW - navW - pinW - splitW - leadStarW < 96

  // FLIP-пружина при переходе 1 ↔ 2 этажа: элементы плавно перелетают, не пересоздаваясь в DOM.
  const prevTwoRef = useRef<boolean | null>(null)
  const prevRectsRef = useRef<{ h: number; map: Map<string, DOMRect> } | null>(null)
  useLayoutEffect(() => {
    const bar = barRef.current
    if (where !== 'side' || sidebarCollapsed || !bar) {
      prevTwoRef.current = null
      prevRectsRef.current = null
      return
    }
    const keys = ['.ad-wrap', '.abar-nav', '.a-ext', '.a-split']
    const snap = (): { h: number; map: Map<string, DOMRect> } => {
      const map = new Map<string, DOMRect>()
      for (const k of keys) {
        const node = bar.querySelector<HTMLElement>(k)
        if (node) map.set(k, node.getBoundingClientRect())
      }
      return { h: bar.getBoundingClientRect().height, map }
    }
    const last = snap()
    const prev = prevRectsRef.current
    const changed = prevTwoRef.current !== null && prevTwoRef.current !== twoFloor
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches
    if (changed && prev && !reduce) {
      if (Math.abs(prev.h - last.h) > 1) {
        bar.animate(
          [
            { height: prev.h + 'px', overflow: 'hidden' },
            { height: last.h + 'px', overflow: 'hidden' }
          ],
          { duration: 420, easing: 'cubic-bezier(0.38, 1.21, 0.22, 1)' }
        )
      }
      for (const k of keys) {
        const a = prev.map.get(k)
        const b = last.map.get(k)
        const node = bar.querySelector<HTMLElement>(k)
        if (!a || !b || !node || !a.width || !b.width) continue
        const dx = a.left - b.left
        const dy = a.top - b.top
        if (Math.abs(dx) > 0.5 || Math.abs(dy) > 0.5) {
          node.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
            duration: 440,
            easing: 'cubic-bezier(0.38, 1.21, 0.22, 1)'
          })
        }
      }
    }
    prevTwoRef.current = twoFloor
    prevRectsRef.current = last
  }, [where, sidebarCollapsed, twoFloor, barW, web, t.canBack, t.canFwd, fav, pinnedCount])

  const openSiteInfo = (e: React.MouseEvent<HTMLElement>): void => {
    const r = e.currentTarget.getBoundingClientRect()
    useStore.setState({ siteInfo: { tabId: t.id, url: t.url, anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom } } })
  }

  return (
    <div
      ref={barRef}
      className={
        'abar abar-' +
        where +
        (web && t.canBack ? ' can-back' : '') +
        (web && t.canFwd ? ' can-fwd' : '') +
        (web && fav ? ' is-fav' : '') +
        (!web ? ' nonweb' : '') +
        (twoFloor ? ' two-floor' : '') +
        (twoFloor && loadCount >= 4 ? ' f2-tight' : '') +
        (popoverOpen ? ' menu-open' : '')
      }
    >
      <LoadFill key={t.id} loading={web && t.loading} />
      <span className="abar-nav">
        <button className="ib an-b" tabIndex={web && t.canBack ? 0 : -1} aria-hidden={!(web && t.canBack)} aria-label="Назад" title="Назад · Alt+←" onClick={goBack}>
          <Icon name="back" />
        </button>
        <button className="ib an-f" tabIndex={web && t.canFwd ? 0 : -1} aria-hidden={!(web && t.canFwd)} aria-label="Вперёд" title="Вперёд · Alt+→" onClick={goForward}>
          <Icon name="forward" />
        </button>
      </span>
      <div className="ad-wrap">
        {site && (
          <button
            className={'a-lead a-lock' + (secure ? '' : ' insecure')}
            aria-label={secure ? 'Сведения о сайте: соединение защищено' : 'Соединение не защищено — сведения о сайте'}
            title={
              secure
                ? 'Сведения о сайте'
                : t.certBypassed
                  ? 'Сертификат сайта принят вручную (небезопасно) · Сведения о сайте'
                  : 'Соединение не защищено: сайт использует HTTP · Сведения о сайте'
            }
            aria-haspopup="dialog"
            onClick={openSiteInfo}
          >
            {secure ? <TabFav tab={t} className="a-lead-fav" /> : <Icon name="shieldAlert" />}
          </button>
        )}
        <button className="addr" aria-label="Адрес и поиск" title="Адрес и поиск · Ctrl+L" onClick={() => s().openPalette(true)}>
          {where === 'cap' && !site && <TabFav tab={t} className="addr-fav" />}
          <AddressLabel tab={t} hideSecurity={site} hideSearchIcon={site} />
        </button>
        {web && (
          <button
            className={'ib a-star' + (fav ? ' on' : '')}
            aria-label={fav ? 'Убрать из избранного' : 'Добавить в избранное'}
            title={fav ? 'Убрать из избранного · Ctrl+D' : 'В избранное · Ctrl+D'}
            onClick={toggleFavorite}
          >
            <Icon name={fav ? 'starFilled' : 'star'} />
          </button>
        )}
      </div>
      {shownExt.length > 0 && (
        <span className="a-ext">
          {shownExt.map((a) => (
            <ExtActionButton key={a.id} action={a} tabId={tabId} info={list.find((x) => x.id === a.id)} />
          ))}
        </span>
      )}
      <span className="a-split">
        {web && (
          <button
            className="sp-btn sp-main a-rel"
            aria-label={t.loading ? 'Остановить' : 'Обновить'}
            title={t.loading ? 'Остановить' : 'Обновить · Ctrl+R'}
            onClick={() => reloadOrStop()}
          >
            <Icon name={t.loading ? 'close' : 'reload'} />
          </button>
        )}
        <button
          className={'sp-btn sp-more is-more a-ext-menu' + (popoverOpen ? ' on' : '')}
          aria-label="Эта страница и расширения"
          aria-expanded={popoverOpen}
          title="Эта страница: избранное, ссылка, QR-код, перевод и расширения"
          onClick={(e) => {
            extAnchor = e.currentTarget.getBoundingClientRect()
            pageBarAnchor = barRef.current?.getBoundingClientRect() ?? extAnchor
            useStore.getState().setPopover(popoverOpen ? null : 'extensions')
          }}
        >
          <span className="sp-lbl">{loadCount >= 3 ? 'Меню' : 'Страница'}</span>
          <Icon name="down" className="chev" />
        </button>
      </span>
    </div>
  )
}

// ---------- Кнопки расширений и меню «Эта страница» ----------

/** Где стояла кнопка «Страница / Расширения» и сама адресная капсула: у них откроется меню. */
let extAnchor: DOMRect | null = null
let pageBarAnchor: DOMRect | null = null

function ExtActionButton({ action, tabId, info }: { action: ExtAction; tabId: number; info?: ExtensionInfo }): React.JSX.Element {
  const a = actionFor(action, tabId)
  const name = a.title || info?.name || 'Расширение'
  return (
    <button
      className="ib ext-act"
      aria-label={name}
      title={name}
      onClick={(e) => pressAction(action.id, tabId, e.currentTarget.getBoundingClientRect())}
      onContextMenu={(e) => {
        e.preventDefault()
        openExtMenu(e.clientX, e.clientY, action.id, info)
      }}
    >
      <img src={actionIcon(action.id, tabId, a.iconModified)} alt="" draggable={false} />
      {a.text && (
        <b className="ext-badge" style={{ background: badgeColor(a.color), color: badgeColor(a.textColor) }}>
          {a.text}
        </b>
      )}
    </button>
  )
}

/** Единое меню «Эта страница» и «Расширения» (открывается шевроном сплита в адресной строке). */
function ExtensionsMenu({ close }: { close: () => void }): React.JSX.Element {
  const t = useActive()
  const fav = useStore((s) => s.settings.favorites.some((f) => f.url === t.url))
  const { actions, list, tabId } = useExtensions()
  const pinned = useStore((s) => s.settings.addons.pinnedExtensions)
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(copyTimer.current), [])
  const s = useStore.getState
  const web = t.kind === 'web'
  const site = web && /^https?:/i.test(t.url)
  const secure = t.url.startsWith('https:') && !t.certBypassed
  const translateUrl = site ? translatePageUrl(t.url) : null

  const openSiteInfo = (): void => {
    close()
    const lead = document.querySelector(`.abar-${s().settings.sidebarCollapsed ? 'cap' : 'side'} .a-lock`)
    const r = lead?.getBoundingClientRect() ?? pageBarAnchor ?? extAnchor
    if (!r) return
    useStore.setState({ siteInfo: { tabId: t.id, url: t.url, anchor: { left: r.left, right: r.right, top: r.top, bottom: r.bottom } } })
  }

  return (
    <>
      {web && (
        <>
          <div className="pop-h">Эта страница</div>
          <div className="page-qa">
            <button
              className={'q-fav' + (fav ? ' on' : '')}
              aria-pressed={fav}
              title={fav ? 'Убрать из избранного · Ctrl+D' : 'В избранное · Ctrl+D'}
              onClick={toggleFavorite}
            >
              <Icon name={fav ? 'starFilled' : 'star'} />
              <span>Избранное</span>
            </button>
            <button
              className={copied ? 'copied' : undefined}
              title="Копировать ссылку"
              onClick={() => {
                window.masaki.copyText(t.url, 'Адрес скопирован')
                setCopied(true)
                window.clearTimeout(copyTimer.current)
                copyTimer.current = window.setTimeout(() => setCopied(false), 1200)
              }}
            >
              <Icon name={copied ? 'check' : 'link'} />
              <span>{copied ? 'Готово' : 'Ссылка'}</span>
            </button>
            <button title="QR-код страницы" onClick={() => s().showQr(t.url)}>
              <Icon name="qr" />
              <span>QR-код</span>
            </button>
            <button
              disabled={!translateUrl}
              title="Перевести страницу на русский"
              onClick={() => {
                if (!translateUrl) return
                close()
                s().navigate(translateUrl, { raw: true })
              }}
            >
              <Icon name="translate" />
              <span>Перевод</span>
            </button>
          </div>
          {site && (
            <button className={'mi' + (secure ? '' : ' badrow')} onClick={openSiteInfo}>
              <Icon name={secure ? 'tune' : 'shieldAlert'} />
              {secure ? 'Сведения о сайте' : 'Соединение не защищено'}
            </button>
          )}
          <div className="cm-sep" />
        </>
      )}
      {web ? <div className="page-mh">Расширения</div> : <div className="pop-h">Расширения</div>}
      {actions.map((action) => {
        const info = list.find((x) => x.id === action.id)
        const a = actionFor(action, tabId)
        const on = pinned.includes(action.id)
        const name = info?.name || a.title || action.id
        return (
          <div key={action.id} className="ext-row">
            <button
              className="ext-row-main"
              title={a.title || name}
              onClick={() => {
                close()
                if (extAnchor) pressAction(action.id, tabId, extAnchor)
              }}
              onContextMenu={(e) => {
                e.preventDefault()
                openExtMenu(e.clientX, e.clientY, action.id, info)
              }}
            >
              <span className="ext-row-ic">
                <img src={actionIcon(action.id, tabId, a.iconModified)} alt="" draggable={false} />
                {a.text && (
                  <b className="ext-badge" style={{ background: badgeColor(a.color), color: badgeColor(a.textColor) }}>
                    {a.text}
                  </b>
                )}
              </span>
              <span className="ext-row-t">{name}</span>
            </button>
            <button
              className={'ib ext-pin' + (on ? ' on' : '')}
              aria-label={on ? `Открепить «${name}»` : `Закрепить «${name}» у адреса`}
              aria-pressed={on}
              title={on ? 'Открепить' : 'Закрепить у адреса'}
              onClick={() => togglePin(action.id)}
            >
              <Icon name={on ? 'pinFilled' : 'pin'} />
            </button>
          </div>
        )
      })}
      {actions.length > 0 && <div className="cm-sep" />}
      <button className="mi" onClick={() => (close(), s().openAddons())}>
        <Icon name="extension" /> Управление расширениями
      </button>
      <button className="mi" onClick={() => (close(), s().newTab(STORE_URL))}>
        <Icon name="openInNew" /> Chrome Web Store
      </button>
    </>
  )
}

/** Место меню «Эта страница»: ровно под адресной капсулой в панели, над ней в доке; не выходит за окно. */
function extPopStyle(): React.CSSProperties | undefined {
  const collapsed = useStore.getState().settings.sidebarCollapsed
  const liveBar = document.querySelector<HTMLElement>(`.abar-${collapsed ? 'cap' : 'side'}`)?.getBoundingClientRect()
  const bar = liveBar && liveBar.width > 0 ? liveBar : (pageBarAnchor ?? extAnchor)
  if (!bar) return undefined
  if (collapsed) {
    const w = 296
    const anchor = extAnchor ?? bar
    const left = Math.max(8, Math.min(anchor.right - w, window.innerWidth - w - 8))
    return { left, right: 'auto', top: 'auto', bottom: window.innerHeight - bar.top + 8, width: w }
  }
  const w = Math.max(264, Math.round(bar.width))
  const left = Math.max(8, Math.min(Math.round(bar.left), window.innerWidth - w - 8))
  return { left, right: 'auto', top: Math.round(bar.bottom) + 6, bottom: 'auto', width: w }
}

/** В доке список загрузок открывается над тем, что его позвало: кнопкой в капсуле или островом загрузки. */
let dlAnchor: '.cap-dl' | '.dk-dl' = '.cap-dl'

function openDownloads(anchor: '.cap-dl' | '.dk-dl' = '.cap-dl'): void {
  dlAnchor = anchor
  useStore.getState().setPopover('downloads')
}

/** Место списка загрузок в доке: над якорем, по его центру, не за краем окна. В панели — как раньше. */
function dlPopStyle(anchor: '.cap-dl' | '.dk-dl'): React.CSSProperties | undefined {
  if (!useStore.getState().settings.sidebarCollapsed) return undefined
  const dock = document.querySelector('.capz')
  const el = document.querySelector(`.capz ${anchor}`) ?? document.querySelector('.capz .cap-dl') ?? document.querySelector('.capz .capsule')
  if (!dock || !el) return undefined
  const a = el.getBoundingClientRect()
  const w = 340
  const left = Math.max(8, Math.min(a.left + a.width / 2 - w / 2, window.innerWidth - w - 8))
  return { left, right: 'auto', top: 'auto', bottom: window.innerHeight - dock.getBoundingClientRect().top + 8, width: w }
}

function progressOf(d: DownloadInfo): number {
  return d.total ? Math.min(1, d.received / d.total) : 0
}

function DownloadsButton({ dock = false }: { dock?: boolean }): React.JSX.Element {
  const busy = useStore((s) => s.liveDownloads)
  const done = useStore((s) => s.downloadDone)
  const progress = busy.length ? busy.reduce((a, d) => a + progressOf(d), 0) / busy.length : 0
  const label = busy.length
    ? `Загрузки, идёт ${busy.length}, ${Math.round(progress * 100)}%` + (done ? ', есть завершённая' : '')
    : done
      ? 'Загрузки — файл загружен'
      : 'Загрузки'
  return (
    <button
      className={'ib dl-btn' + (dock ? ' cap-dl' : '') + (busy.length ? ' busy' : '') + (done ? ' has-done' : '')}
      aria-label={label}
      title={done && !busy.length ? 'Загрузки · файл загружен' : 'Загрузки'}
      onClick={() => openDownloads()}
    >
      {busy.length ? (
        <ProgressRing value={progress} spin={busy.every((d) => !d.total && !d.paused)}>
          <Icon name={busy.every((d) => d.paused) ? 'pause' : 'download'} />
        </ProgressRing>
      ) : (
        <Icon name="download" />
      )}
    </button>
  )
}

/**
 * Загрузка в доке на месте плеера, когда ничего не играет: самая свежая из идущих, с кольцом прогресса.
 * Щелчок — список загрузок над островом. Идёт несколько — при наведении (или фокусе) выезжают все.
 */
function DockDownloads(): React.JSX.Element | null {
  const busy = useStore((s) => s.liveDownloads)
  const [open, setOpen] = useState(false)
  const island = useRef<HTMLDivElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const more = busy.length > 1
  useEffect(() => {
    if (!more) setOpen(false)
  }, [more])
  useEffect(() => {
    if (!open) return
    // Уход с острова прямо на страницу окно может не заметить — сверяемся через общий поллер курсора.
    return subscribeCursor(({ x, y }) => {
      const over = [island.current, list.current].some((el) => {
        const r = el?.getBoundingClientRect()
        return !!r && x >= r.left - 6 && x <= r.right + 6 && y >= r.top - 6 && y <= r.bottom + 6
      })
      if (!over && !island.current?.parentElement?.contains(document.activeElement)) setOpen(false)
    })
  }, [open])
  if (!busy.length) return null
  const d = busy[0]
  const pct = Math.round(progressOf(d) * 100)
  const sub = (x: DownloadInfo): string =>
    (x.paused ? 'На паузе · ' : '') + (x.total ? `${Math.round(progressOf(x) * 100)}% · ${formatBytes(x.received)} из ${formatBytes(x.total)}` : formatBytes(x.received))
  return (
    <div
      className="dk-dl-wrap"
      onPointerEnter={() => more && setOpen(true)}
      onFocus={() => more && setOpen(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setOpen(false)
      }}
    >
      {open && more && (
        <div ref={list} className="dk-dl-list" role="list" aria-label="Идущие загрузки">
          {busy.map((x) => (
            <div key={x.id} className="dk-dl-row" role="listitem" style={{ '--p': progressOf(x) } as React.CSSProperties}>
              <span className="dk-dl-name">{x.filename}</span>
              <span className="dk-dl-sub">{sub(x)}</span>
              <i className="dk-dl-bar" aria-hidden="true" />
            </div>
          ))}
        </div>
      )}
      <div ref={island} className="dk-dl">
        <button
          className="dk-dl-main"
          aria-label={`Загрузка «${d.filename}», ${d.paused ? 'на паузе, ' : ''}${pct}%` + (more ? `, ещё ${busy.length - 1}` : '')}
          title="Загрузки"
          onClick={() => openDownloads('.dk-dl')}
        >
          <ProgressRing className="dk-dl-ring" value={progressOf(d)} spin={!d.total && !d.paused}>
            <Icon name={d.paused ? 'pause' : 'download'} />
          </ProgressRing>
          <span className="dk-dl-t">
            <b>{d.filename}</b>
            <small>
              {d.paused ? 'На паузе · ' : ''}{pct}%{more ? ` · ещё ${busy.length - 1}` : ''}
            </small>
          </span>
        </button>
      </div>
    </div>
  )
}

/** Аккаунт внизу панели: аватар Google и состояние синхронизации вместо голой иконки. */
function AccountChip(): React.JSX.Element {
  const accounts = useStore((s) => s.accounts)
  const sync = useStore((s) => s.sync)
  const profiles = useStore((s) => s.profiles)
  const a = accounts[0]
  const me = profiles.length > 1 ? profiles.find((p) => p.current) : undefined
  const incog = window.masaki.incognito
  const status = incog ? 'инкогнито' : sync?.account ? syncStatusText(sync) : a ? a.email : 'в Google'
  // Когда профилей несколько, видно, чьё это окно.
  const sub = me ? `${me.name} · ${status}` : status
  return (
    <button
      className={'achip' + (sync?.status === 'error' || sync?.status === 'signin' ? ' warn' : '')}
      aria-label={a ? `Аккаунт Google: ${a.email}` : 'Войти в аккаунт Google'}
      onClick={() => {
        useStore.getState().loadAccounts()
        useStore.getState().setPopover('accounts')
      }}
    >
      <span className="achip-ava">
        {a?.photo ? <img src={a.photo} alt="" referrerPolicy="no-referrer" draggable={false} /> : <Icon name={incog ? 'incognito' : 'person'} />}
      </span>
      <span className="achip-t">
        <b>{a ? a.name || a.email : 'Войти'}</b>
        <small>{sub}</small>
      </span>
    </button>
  )
}

// ---------- Боковая панель ----------

/** Сколько плиток избранного видно в свёрнутом виде (два ряда по четыре). */
const FAV_SHOWN = 8

function GroupHeader({ group, count }: { group: TabGroup; count: number }): React.JSX.Element {
  const [editing, setEditing] = useState(false)
  const s = useStore.getState
  return (
    <div
      className={'grp' + (group.collapsed ? ' closed' : '')}
      style={{ '--gc': group.color } as React.CSSProperties}
      onContextMenu={(e) => {
        if (e.target instanceof HTMLInputElement) return
        e.preventDefault()
        openGroupMenu(e.clientX, e.clientY, group.id, () => setEditing(true))
      }}
    >
      {editing ? (
        <input
          key={group.id}
          className="grp-in"
          defaultValue={group.name}
          aria-label="Название группы"
          ref={(el) => {
            if (el && !el.dataset.inited) {
              el.dataset.inited = '1'
              el.focus()
              el.select()
            }
          }}
          onBlur={(e) => {
            if (useStore.getState().menu) return
            s().updateGroup(group.id, { name: e.currentTarget.value.trim() || group.name })
            setEditing(false)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault()
              e.currentTarget.blur()
            } else if (e.key === 'Escape') {
              e.preventDefault()
              e.stopPropagation()
              setEditing(false)
            }
          }}
        />
      ) : (
        <button
          className="grp-main"
          aria-expanded={!group.collapsed}
          title="Свернуть или развернуть · двойной щелчок — переименовать"
          onClick={() => s().updateGroup(group.id, { collapsed: !group.collapsed })}
          onDoubleClick={() => setEditing(true)}
        >
          <i className="grp-dot" />
          <span className="grp-name">{group.name}</span>
          <span className="grp-n">{count}</span>
          <Icon name="down" className="grp-chev" />
        </button>
      )}
    </div>
  )
}

function TabList(): React.JSX.Element {
  // Перетаскивание вкладок: куда встанет вкладка (индекс «перед кем»).
  const [drag, setDragState] = useState<{ id: string; over: number } | null>(null)
  const live = useRef<{ id: string; over: number } | null>(null)
  const setDrag = (next: { id: string; over: number } | null): void => {
    live.current = next
    setDragState(next)
  }
  const tabs = useStore((s) => s.tabs)
  const activeId = useStore((s) => s.activeId)
  const groups = useStore((s) => s.groups)
  const split = useStore((s) => s.split)
  const dialogs = useStore((s) => s.jsDialogs)
  const s = useStore.getState
  const hover = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(hover.current), [])
  // Вкладки с открытым окном страницы (alert/confirm): страница стоит, пока не ответят — фоновую
  // вкладку помечаем точкой, иначе «зависший» сайт не объяснить.
  const dialogTabs = useMemo(() => new Set(dialogs.map((d) => tabIdOfWebContents(d.wcId)).filter((x): x is string => !!x)), [dialogs])

  useEffect(() => {
    if (drag && !tabs.some((t) => t.id === drag.id)) setDrag(null)
  }, [drag, tabs])

  // Страховка на случай сорванного переноса: если dragend не дошёл до вкладки, убираем подсветку сразу.
  useEffect(() => {
    if (!drag) return
    const abort = (): void => { if (live.current) setDrag(null) }
    const onKey = (e: KeyboardEvent): void => { if (e.key === 'Escape') abort() }
    const onMove = (e: MouseEvent): void => { if (e.buttons === 0) abort() }
    const onHidden = (): void => { if (document.hidden) abort() }
    window.addEventListener('dragend', abort)
    window.addEventListener('drop', abort)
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
      window.removeEventListener('drop', abort)
      window.removeEventListener('blur', abort)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('pointerdown', abort, true)
      window.removeEventListener('mousedown', abort, true)
      window.removeEventListener('masaki:drag-end', abort)
      document.removeEventListener('visibilitychange', onHidden)
    }
  }, [drag !== null])

  const rows: React.JSX.Element[] = []
  let prev: string | undefined
  tabs.forEach((tab, idx) => {
    const g = tab.group ? groups.find((x) => x.id === tab.group) : undefined
    if (g && tab.group !== prev) rows.push(<GroupHeader key={'g-' + g.id + '-' + idx} group={g} count={tabs.filter((t) => t.group === g.id).length} />)
    prev = tab.group
    if (g?.collapsed) return
    const inSplit = !!split && (split.a === tab.id || split.b === tab.id)
    rows.push(
      <div
        key={tab.id}
        className={
          'tab' +
          (tab.id === activeId ? ' on' : '') +
          (g ? ' in-grp' : '') +
          (inSplit ? ' in-split' : '') +
          (drag?.id === tab.id ? ' dragging' : '') +
          (drag && drag.over === idx && drag.id !== tab.id ? ' drop-above' : '') +
          (drag && drag.over === tabs.length && idx === tabs.length - 1 ? ' drop-below' : '') +
          (dialogTabs.has(tab.id) ? ' has-dialog' : '')
        }
        style={g ? ({ '--gc': g.color } as React.CSSProperties) : undefined}
        draggable
        onDragStart={(e) => {
          window.clearTimeout(hover.current)
          useStore.setState({ preview: null })
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('application/x-masaki-reorder', 'tab')
          e.dataTransfer.setData('text/uri-list', tab.url)
          setDrag({ id: tab.id, over: idx })
        }}
        onDragEnter={(e) => {
          // Без preventDefault в dragenter Chromium может отклонить drop.
          if (!live.current) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
        }}
        onDragOver={(e) => {
          const d = live.current
          if (!d) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          const r = e.currentTarget.getBoundingClientRect()
          const over = idx + (e.clientY > r.top + r.height / 2 ? 1 : 0)
          if (over !== d.over) setDrag({ ...d, over })
        }}
        onDrop={(e) => {
          // Внешний текст и картинки обрабатывает поиск на всей боковой панели.
          const d = live.current
          if (!d) return
          e.preventDefault()
          s().moveTab(d.id, d.over)
          setDrag(null)
        }}
        onDragEnd={() => setDrag(null)}
        onMouseEnter={(e) => {
          window.clearTimeout(hover.current)
          if (tab.id === activeId || tab.kind !== 'web') return
          const r = e.currentTarget.getBoundingClientRect()
          hover.current = window.setTimeout(() => {
            if (useStore.getState().activeId !== tab.id) {
              useStore.setState({ preview: { tabId: tab.id, x: r.right + 14, y: r.top } })
            }
          }, 650)
        }}
        onMouseLeave={() => {
          window.clearTimeout(hover.current)
          if (useStore.getState().preview) useStore.setState({ preview: null })
        }}
        onAuxClick={(e) => e.button === 1 && s().closeTab(tab.id)}
        onContextMenu={(e) => {
          e.preventDefault()
          window.clearTimeout(hover.current)
          openTabMenu(e.clientX, e.clientY, tab.id)
        }}
      >
        <button
          className="tab-main"
          title={tab.title}
          onClick={() => {
            window.clearTimeout(hover.current)
            if (useStore.getState().preview) useStore.setState({ preview: null })
            s().activate(tab.id)
          }}
        >
          <TabFav tab={tab} />
          <span className="tt">{tab.title || hostOf(tab.url)}</span>
          {dialogTabs.has(tab.id) && <i className="dlg-dot" title="Страница ждёт ответа в окне" />}
        </button>
        {(tab.audible || tab.muted) && (
          <button className="ib aud" aria-label={tab.muted ? 'Включить звук' : 'Выключить звук'} onClick={() => toggleMute(tab.id)}>
            <Icon name={tab.muted ? 'volumeOff' : 'volume'} />
          </button>
        )}
        <button className="ib x" aria-label={`Закрыть вкладку «${tab.title}»`} onClick={() => s().closeTab(tab.id)}>
          <Icon name="close" />
        </button>
      </div>
    )
  })
  return (
    <div
      className="tablist"
      onDragEnter={(e) => {
        if (!live.current) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
      }}
      onDragOver={(e) => {
        const d = live.current
        if (!d) return
        e.preventDefault()
        e.dataTransfer.dropEffect = 'move'
        if (e.target === e.currentTarget) {
          const last = e.currentTarget.querySelector('.tab:last-of-type')?.getBoundingClientRect()
          if (last && e.clientY > last.bottom && d.over !== tabs.length) setDrag({ ...d, over: tabs.length })
        }
      }}
      onDrop={(e) => {
        const d = live.current
        if (!d || e.defaultPrevented) return
        e.preventDefault()
        s().moveTab(d.id, d.over)
        setDrag(null)
      }}
    >
      {rows}
    </div>
  )
}

function FolderSiteIcon({ item }: { item: { url: string; title: string } }): React.JSX.Element {
  const { src } = useSiteIcon(item.url)
  return <Fav favicon={src ?? undefined} url={item.url} title={item.title} />
}

export const Sidebar = memo(function Sidebar(): React.JSX.Element {
  const drop = useSearchDrop()
  const tabCount = useStore((s) => s.tabs.length)
  const favorites = useStore((s) => s.settings.favorites)
  const themed = useStore((s) => s.settings.favThemed)
  const hideChrome = useStore((s) => s.settings.sidebarCollapsed || s.cleanView || s.powerMode === 'tray')
  // Избранного может быть много (например, после переноса закладок): сначала видны два ряда.
  const [allFavs, setAllFavs] = useState(false)
  const groups = favoriteGroups(favorites)
  const more = groups.length > FAV_SHOWN
  const shownFavs = more && !allFavs ? groups.slice(0, FAV_SHOWN - 1) : groups
  const [folder, setFolder] = useState<{ name: string; left: number; top: number; editing?: boolean } | null>(null)
  const folderPos = (r: DOMRect): { left: number; top: number } => ({
    left: Math.min(r.right + 10, innerWidth - 310),
    top: Math.max(12, Math.min(r.top, innerHeight - 320))
  })
  const commitFolderRename = (raw: string): void => {
    if (!folder) return
    const next = raw.trim()
    if (next && next !== folder.name) {
      s().setSettings({ favorites: renameFavoriteFolder(s().settings.favorites, folder.name, next) })
    }
    setFolder((cur) => (cur ? { ...cur, name: next || cur.name, editing: false } : null))
  }
  const s = useStore.getState
  const rd = useReorder(shownFavs.map((g) => g.key), (from, to) => {
    s().setSettings({ favorites: moveFavoriteGroup(s().settings.favorites, from, to) })
  })
  useEffect(() => {
    if (hideChrome) setFolder(null)
  }, [hideChrome])
  useEffect(() => {
    if (folder && !favorites.some((f) => f.folder === folder.name || (f.folder?.trim() && f.folder.trim() === folder.name.trim()))) {
      setFolder(null)
    }
  }, [folder, favorites])
  useEffect(() => {
    if (!folder) return
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !s().menu && !folder.editing) {
        e.preventDefault()
        setFolder(null)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [folder])

  return (
    <aside className={'glass side' + (drop.active ? ' search-drop' : '')} aria-label="Боковая панель" {...drop.props}>
      <Grain />
      <SearchDropHint active={drop.active} />
      <div className="side-top" title="Двойной щелчок — развернуть окно, тянуть — двигать">
        {window.masaki.incognito ? (
          <span className="brand incog" aria-hidden="true">
            <Icon name="incognito" />
            Инкогнито
          </span>
        ) : (
          <span className="brand" aria-hidden="true">
            <svg viewBox="0 0 200 200">
              <path d={shapes.cookie9} />
            </svg>
            Masaki
          </span>
        )}
        <div className="sp" />
        <button className="ib wb" aria-label="Свернуть панель" title="Свернуть панель · Ctrl+B" onClick={() => s().toggleSidebar()}>
          <Icon name="sidebar" />
        </button>
        <span className="wsep" />
        <WinButtons />
      </div>

      <AddressBar where="side" />

      {favorites.length > 0 && (
        <div ref={rd.box} className={'favs' + (allFavs ? ' all' : '') + (rd.dragging !== null ? ' rd-on' : '')} {...rd.boxProps}>
          {shownFavs.map((g, i) => {
            const drag = rd.item(i, g.entries.map(({ item }) => item.url).join('\r\n'))
            const f = g.entries[0]
            return (
              <button
                key={g.key}
                {...drag}
                className={'fvt' + (g.folder ? ' fav-folder-tile' : '') + (rd.dragging === i ? ' rd-drag' : '')}
                title={g.folder ? `${g.folder} · ${g.entries.length}` : f.item.title}
                aria-label={g.folder ? `Папка «${g.folder}», закладок: ${g.entries.length}` : f.item.title}
                aria-expanded={g.folder ? folder?.name === g.folder : undefined}
                onClick={(e) => {
                  if (!g.folder) return openFavorite(f.item.url)
                  setFolder(folder?.name === g.folder ? null : { name: g.folder, ...folderPos(e.currentTarget.getBoundingClientRect()) })
                }}
                onContextMenu={(e) => {
                  e.preventDefault()
                  const rect = e.currentTarget.getBoundingClientRect()
                  if (g.folder) {
                    const pos = folderPos(rect)
                    openFavFolderMenu(e.clientX, e.clientY, g.folder, {
                      open: () => setFolder({ name: g.folder!, ...pos }),
                      rename: () => setFolder({ name: g.folder!, ...pos, editing: true })
                    })
                  } else {
                    openTileMenu(e.clientX, e.clientY, 'favorites', f.index, {
                      onFolder: (name, edit) => setFolder({ name, ...folderPos(rect), editing: edit })
                    })
                  }
                }}
              >
                {g.folder ? (
                  <span className="tile themed fav-folder-cover">
                    <svg className="fav-folder-bg" viewBox="0 0 200 200" aria-hidden="true">
                      <path className="tile-shape" d={shapes.squircle} />
                    </svg>
                    <span className="fav-folder-grid">
                      {g.entries.slice(0, 4).map(({ item, index }) => <FolderSiteIcon key={index} item={item} />)}
                    </span>
                  </span>
                ) : <ShapeTile item={f.item} index={f.index} themed={themed} />}
              </button>
            )
          })}
          {more && (
            <button
              className="fvt fvt-more"
              title={allFavs ? 'Свернуть избранное' : `Ещё ${groups.length - shownFavs.length}`}
              aria-label={allFavs ? 'Свернуть избранное' : `Показать всё избранное, ещё ${groups.length - shownFavs.length}`}
              aria-expanded={allFavs}
              onClick={() => setAllFavs(!allFavs)}
            >
              <span className="fvt-more-in">{allFavs ? <Icon name="up" /> : '+' + (groups.length - shownFavs.length)}</span>
            </button>
          )}
        </div>
      )}

      {folder && createPortal(<>
        <button className="pop-scrim" aria-label="Закрыть папку" onClick={() => setFolder(null)} />
        <div className="glass pop fav-folder-pop" style={{ left: folder.left, top: folder.top }} role="dialog" aria-label={`Папка ${folder.name}`}>
          <Grain />
          <div
            className="fav-folder-heading"
            onContextMenu={(e) => {
              if (e.target instanceof HTMLInputElement) return
              e.preventDefault()
              openFavFolderMenu(e.clientX, e.clientY, folder.name, {
                open: () => setFolder((cur) => (cur ? { ...cur, editing: false } : null)),
                rename: () => setFolder((cur) => (cur ? { ...cur, editing: true } : null))
              })
            }}
          >
            {folder.editing ? (
              <input
                key={folder.name}
                className="fav-folder-in"
                defaultValue={folder.name}
                maxLength={48}
                aria-label="Название группы"
                ref={(el) => {
                  if (el && !el.dataset.inited) {
                    el.dataset.inited = '1'
                    el.focus()
                    el.select()
                  }
                }}
                onBlur={(e) => {
                  if (useStore.getState().menu || e.currentTarget.dataset.done) return
                  e.currentTarget.dataset.done = '1'
                  commitFolderRename(e.currentTarget.value)
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    if (e.currentTarget.dataset.done) return
                    e.currentTarget.dataset.done = '1'
                    commitFolderRename(e.currentTarget.value)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    e.stopPropagation()
                    e.currentTarget.dataset.done = '1'
                    setFolder((cur) => (cur ? { ...cur, editing: false } : null))
                  }
                }}
              />
            ) : (
              <>
                <b onDoubleClick={() => setFolder({ ...folder, editing: true })} title="Двойной щелчок — переименовать">
                  {folder.name}
                </b>
                <div className="fav-folder-heading-acts">
                  <button className="ib" aria-label="Переименовать группу" title="Переименовать" onClick={() => setFolder({ ...folder, editing: true })}>
                    <Icon name="edit" />
                  </button>
                  <button className="ib" aria-label="Закрыть папку" onClick={() => setFolder(null)}>
                    <Icon name="close" />
                  </button>
                </div>
              </>
            )}
          </div>
          <div className="favs">
            {favorites.map((f, index) => (f.folder === folder.name || (!!f.folder?.trim() && f.folder.trim() === folder.name.trim())) && <button key={f.url + index} className="fvt" title={f.title} aria-label={f.title}
              onClick={() => { setFolder(null); openFavorite(f.url) }}
              onContextMenu={(e) => {
                e.preventDefault()
                openTileMenu(e.clientX, e.clientY, 'favorites', index, {
                  onFolder: (name, edit) => setFolder((cur) => (cur ? { ...cur, name, editing: edit } : null))
                })
              }}>
              <ShapeTile item={f} index={index} themed={themed} />
            </button>)}
          </div>
        </div>
      </>, document.querySelector('.app') ?? document.body)}

      <div className="lbl-row">
        <span className="lbl">Вкладки · {tabCount}</span>
        <button className="lbl-add halo" aria-label="Новая вкладка" title="Новая вкладка · Ctrl+T" onClick={() => s().newTab()}>
          <Icon name="add" />
        </button>
      </div>
      <TabList />

      <MiniPlayer />
      <div className="side-bottom">
        <AccountChip />
        <DownloadsButton />
        <button className="ib" aria-label="История" title="История · Ctrl+H, поиск по вкладкам · Ctrl+Shift+A" onClick={() => s().openHistory()}>
          <Icon name="history" />
        </button>
        <MenuButton className="ib" />
      </div>
    </aside>
  )
})

// ---------- Док (когда боковая свёрнута) ----------

/** Шаг вкладки-значка: кнопка 40 px и промежуток 4 px. */
const DK_STEP = 44
/** Поля острова вкладок (отступы и рамка), кнопка «+» с промежутком, «ещё N» с промежутком. */
const DK_PAD = 14
const DK_ADD = 44
const DK_MORE = 60
/** Вкладка с названием не уже этого — иначе названия не прочесть, и остров переходит на значки. */
const DK_TITLED_MIN = 150
/** В сжатом доке (страницу листают вниз): значки 22 px через 6 px, без «+». */
const DK_TINY_STEP = 28

/** Тянуть вкладку дока: выше этого (над верхом острова) — «вне дока», отпустили — вкладка закрылась. */
const DK_OUT = 14
/** Сдвиг до начала жеста: щелчок с дрожью руки остаётся щелчком. */
const DK_DRAG_FROM = 6

interface DockDrag {
  id: string
  tab: Tab
  /** Где курсор и куда относительно него стоит значок (схватили не обязательно за центр). */
  x: number
  y: number
  dx: number
  dy: number
  /** Ширина ячейки — такой зазор раскрывается между соседями. */
  w: number
  out: boolean
  /** Новое место среди остальных видимых вкладок; null — место прежнее. */
  at: number | null
  phase: 'drag' | 'land' | 'poof'
  land?: { x: number; y: number }
}

/**
 * Вкладки дока — слева от капсулы, в свободном месте, а не над страницей. Сколько влезает, решает
 * ширина колонки: просторно — с названиями, тесно — значками, совсем тесно — значки вокруг активной
 * и «ещё N» со списком всех вкладок. Колесо над островом сдвигает видимое окно.
 * Значок можно взять и утащить: вверх из дока — вкладка закроется, вдоль острова — переставится.
 */
function DockTabs({ tiny, morph, hot }: { tiny: boolean; morph: boolean; hot: boolean }): React.JSX.Element {
  const tabs = useStore((s) => s.tabs)
  const activeId = useStore((s) => s.activeId)
  const groups = useStore((s) => s.groups)
  const dialogs = useStore((s) => s.jsDialogs)
  const listOpen = useStore((s) => s.popover === 'tabs')
  const cancelDragCond = useStore((st) => !st.settings.sidebarCollapsed || st.cleanView || st.htmlFullscreen || st.palette.open || st.powerMode === 'tray')
  const s = useStore.getState
  const box = useRef<HTMLDivElement>(null)
  const island = useRef<HTMLDivElement>(null)
  const hover = useRef<number | undefined>(undefined)
  const wheel = useRef(0)
  const [room, setRoom] = useState(0)
  const [fullRoom, setFullRoom] = useState(0)
  const [start, setStart] = useState(0)
  const [drag, setDrag] = useState<DockDrag | null>(null)
  const swallowClick = useRef(false)
  const cancelDragRef = useRef<(() => void) | null>(null)
  const tinyRef = useRef(tiny)
  const morphRef = useRef(morph)
  tinyRef.current = tiny
  morphRef.current = morph
  // Ширина прочих элементов капсулы без адресной строки (уточняется по первому раскрытому кадру).
  const capOverheadRef = useRef(window.masaki.incognito ? 306 : 266)
  const lastCapzWRef = useRef(0)

  useEffect(() => () => {
    window.clearTimeout(hover.current)
    cancelDragRef.current?.()
  }, [])
  useEffect(() => {
    if (cancelDragCond || tiny) cancelDragRef.current?.()
  }, [cancelDragCond, tiny])

  // Во время перетекания капсула меняет ширину, и .dk-left (1fr) едет вместе с ней.
  // Если пересчитывать --dk-tw и titled по этим промежуточным кадрам, 2–3 вкладки сначала
  // выстреливают слишком широко, а потом отскакивают назад (или вообще теряют подписи в полёте).
  // Держим стабильную ширину раскрытой колонки (fullRoom) и не дёргаем раскладку во время morph.
  const measureRooms = useCallback((): void => {
    const el = box.current
    if (!el) return
    const capz = el.parentElement
    const w = el.clientWidth
    const capzW = capz?.clientWidth ?? 0
    if (!tinyRef.current) {
      setRoom(w)
      setFullRoom(w)
      lastCapzWRef.current = capzW
      const cap = capz?.querySelector<HTMLElement>('.capsule')
      const abar = cap?.querySelector<HTMLElement>('.abar')
      if (cap && abar && cap.offsetWidth > abar.offsetWidth) {
        capOverheadRef.current = cap.offsetWidth - abar.offsetWidth
      }
      return
    }
    setRoom(w)
    if (capzW > 0 && capzW !== lastCapzWRef.current) {
      lastCapzWRef.current = capzW
      const abarW = Math.min(420, Math.max(230, window.innerWidth * 0.26))
      const capzInner = capzW - 28 - 16
      const est = Math.max(162, Math.floor((capzInner - (abarW + capOverheadRef.current)) / 2))
      setFullRoom(est)
    }
  }, [])

  useLayoutEffect(() => {
    const el = box.current
    if (!el) return
    const ro = new ResizeObserver(() => {
      if (morphRef.current) return
      measureRooms()
    })
    ro.observe(el)
    if (!morphRef.current) measureRooms()
    return () => ro.disconnect()
  }, [measureRooms])

  useLayoutEffect(() => {
    if (!morph) measureRooms()
  }, [tiny, morph, measureRooms])

  const n = tabs.length
  const expandedRoom = fullRoom || room
  const titledW = Math.floor((expandedRoom - DK_PAD - DK_ADD) / Math.max(1, n)) - 4
  const canTitle = titledW >= DK_TITLED_MIN
  const layoutRoom = tiny ? room : expandedRoom
  const step = tiny ? DK_TINY_STEP : DK_STEP
  const free = layoutRoom - DK_PAD - (tiny ? 0 : DK_ADD)
  const all = canTitle || Math.floor(free / step) >= n
  const fit = all ? n : Math.max(1, Math.floor((free - DK_MORE) / step))
  const from = Math.min(Math.max(0, start), Math.max(0, n - fit))
  const ai = tabs.findIndex((t) => t.id === activeId)

  // Переключились на скрытую вкладку — окно доезжает до неё; колесом активную можно и увести из виду.
  useEffect(() => {
    if (ai < 0) return
    setStart((st) => (ai < st ? ai : ai >= st + fit ? ai - fit + 1 : st))
  }, [ai, fit])
  // Курсор ушёл с дока (в том числе прямо на страницу) — превью вкладки не должно остаться висеть.
  useEffect(() => {
    if (hot) return
    window.clearTimeout(hover.current)
    if (useStore.getState().preview?.above) useStore.setState({ preview: null })
  }, [hot])

  const shown = all ? tabs : tabs.slice(from, from + fit)

  // Вернули значок в док: призрак долетает до его ячейки на новом месте, потом ячейка проявляется.
  useLayoutEffect(() => {
    if (drag?.phase !== 'land' || drag.land) return
    const cell = island.current?.querySelector<HTMLElement>(`.dk-t[data-id="${drag.id}"]`)
    const r = cell?.getBoundingClientRect()
    setDrag(r ? { ...drag, land: { x: r.left + r.width / 2, y: r.top + r.height / 2 } } : { ...drag, phase: 'poof' })
  }, [drag])
  useEffect(() => {
    if (!drag || drag.phase === 'drag') return
    const t = window.setTimeout(() => setDrag(null), drag.phase === 'land' ? 320 : 240)
    return () => window.clearTimeout(t)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [drag?.phase])

  /** Нажали на вкладку: жест начнётся, только если курсор уйдёт дальше DK_DRAG_FROM — иначе это щелчок. */
  const press = (e: React.PointerEvent<HTMLDivElement>, tab: Tab): void => {
    if (e.button !== 0 || tiny || drag || (e.target as Element).closest('.dk-x')) return
    cancelDragRef.current?.()
    const el = e.currentTarget
    const pointerId = e.pointerId
    const x0 = e.clientX
    const y0 = e.clientY
    const cell = el.getBoundingClientRect()
    // Места остальных видимых вкладок — по раскладке до начала жеста: раскрывшийся зазор
    // не сдвигает границы, и порядок не качается туда-сюда.
    const others = shown.filter((t) => t.id !== tab.id)
    const centers = others.map((t) => {
      const r = island.current?.querySelector(`.dk-t[data-id="${t.id}"]`)?.getBoundingClientRect()
      return r ? r.left + r.width / 2 : 0
    })
    const own = shown.findIndex((t) => t.id === tab.id)
    let live: DockDrag | null = null
    let finished = false
    const place = (base: DockDrag, x: number, y: number): DockDrag => {
      const isl = island.current?.getBoundingClientRect()
      const out = !!isl && y < isl.top - DK_OUT
      const over = !!isl && !out && x >= isl.left - 24 && x <= isl.right + 24
      const at = over ? centers.filter((c) => c < x).length : null
      return { ...base, x, y, out, at: at === own ? null : at }
    }
    const finish = (commit: boolean): void => {
      if (finished) return
      finished = true
      if (cancelDragRef.current === cancel) cancelDragRef.current = null
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', up)
      window.removeEventListener('pointercancel', cancel)
      window.removeEventListener('keydown', key, true)
      window.removeEventListener('blur', cancel)
      window.removeEventListener('contextmenu', cancel, true)
      document.removeEventListener('visibilitychange', onHidden)
      el.removeEventListener('lostpointercapture', onLostCapture)
      if (el.hasPointerCapture?.(pointerId)) {
        try {
          el.releasePointerCapture(pointerId)
        } catch {
          // захват уже снят
        }
      }
      if (!live) return
      swallowClick.current = true
      window.setTimeout(() => (swallowClick.current = false))
      document.querySelector('.app')?.classList.remove('tab-dragging')
      useStore.setState({ dockDrag: false })
      const d = live
      live = null
      if (commit && d.out) {
        setDrag({ ...d, phase: 'poof' })
        s().closeTab(d.id)
        return
      }
      if (commit && d.at !== null) {
        const target = others[d.at]
        const last = others[others.length - 1]
        const idx = target ? s().tabs.findIndex((t) => t.id === target.id) : last ? s().tabs.findIndex((t) => t.id === last.id) + 1 : -1
        if (idx >= 0) s().moveTab(d.id, idx)
      }
      setDrag({ ...d, out: false, at: null, phase: 'land' })
    }
    const move = (ev: PointerEvent): void => {
      if (ev.pointerId !== pointerId) return
      // Кнопку отпустили вне окна или захват сорвался — жест немедленно отменяется, не вешая интерфейс.
      if ((ev.buttons & 1) === 0) {
        finish(false)
        return
      }
      if (!live) {
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < DK_DRAG_FROM) return
        try {
          el.setPointerCapture(pointerId)
        } catch {
          // указатель уже отпущен — жест не начнётся
          finish(false)
          return
        }
        window.clearTimeout(hover.current)
        // Страницы под курсором не должны забирать движение мыши, пока тянут.
        document.querySelector('.app')?.classList.add('tab-dragging')
        useStore.setState({ preview: null, dockDrag: true })
        live = {
          id: tab.id,
          tab,
          x: ev.clientX,
          y: ev.clientY,
          dx: cell.left + cell.width / 2 - x0,
          dy: cell.top + cell.height / 2 - y0,
          w: cell.width + 4,
          out: false,
          at: null,
          phase: 'drag'
        }
      }
      live = place(live, ev.clientX, ev.clientY)
      setDrag(live)
    }
    const up = (ev: PointerEvent): void => {
      if (ev.pointerId === pointerId) finish(true)
    }
    const cancel = (): void => finish(false)
    const onHidden = (): void => { if (document.hidden) finish(false) }
    const onLostCapture = (): void => { if (live) finish(false) }
    const key = (ev: KeyboardEvent): void => {
      if (ev.key !== 'Escape' || !live) return
      ev.preventDefault()
      ev.stopPropagation()
      finish(false)
    }
    cancelDragRef.current = cancel
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', cancel)
    window.addEventListener('keydown', key, true)
    window.addEventListener('blur', cancel)
    window.addEventListener('contextmenu', cancel, true)
    document.addEventListener('visibilitychange', onHidden)
    el.addEventListener('lostpointercapture', onLostCapture)
  }

  // Зазор там, куда встанет вкладка; её прежняя ячейка схлопывается, если она уходит с места.
  const dragging = drag?.phase === 'drag' ? drag : null
  const rest = dragging ? shown.filter((t) => t.id !== dragging.id) : shown
  const moved = !!dragging && (dragging.out || dragging.at !== null)
  const gapBefore = dragging && dragging.at !== null && dragging.at < rest.length ? rest[dragging.at].id : null
  const gapAfter = dragging && dragging.at !== null && dragging.at >= rest.length ? rest[rest.length - 1]?.id : null

  return (
    <div className="dk-left" ref={box}>
      <div
        ref={island}
        className={'glass dk-tabs' + (canTitle ? ' titled' : '') + (dragging && !dragging.out ? ' dropping' : '')}
        style={
          {
            ...(canTitle ? { '--dk-tw': Math.min(220, titledW) + 'px' } : {}),
            ...(drag ? { '--dk-gap': drag.w + 'px' } : {})
          } as React.CSSProperties
        }
        role="tablist"
        aria-label="Вкладки"
        onWheel={(e) => {
          if (all) return
          // Тачпад шлёт много мелких шагов — копим, чтобы окно не пролетало мимо.
          wheel.current += Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX
          if (Math.abs(wheel.current) < 50) return
          const d = wheel.current > 0 ? 1 : -1
          wheel.current = 0
          setStart(Math.min(Math.max(0, from + d), n - fit))
        }}
      >
        <Grain />
        {shown.map((tab) => {
          const g = tab.group ? groups.find((x) => x.id === tab.group) : undefined
          const name = tab.title || hostOf(tab.url)
          const lifted = drag?.id === tab.id
          return (
            <div
              key={tab.id}
              data-id={tab.id}
              className={
                'dk-t' +
                (tab.id === activeId ? ' on' : '') +
                (lifted ? ' lifted' : '') +
                (lifted && moved ? ' folded' : '') +
                (tab.id === gapBefore ? ' gap-before' : '') +
                (tab.id === gapAfter ? ' gap-after' : '')
              }
              style={g ? ({ '--gc': g.color } as React.CSSProperties) : undefined}
              role="tab"
              aria-selected={tab.id === activeId}
              onPointerDown={(e) => press(e, tab)}
              onClickCapture={(e) => {
                // Отпустили после жеста — это не щелчок по вкладке.
                if (!swallowClick.current) return
                e.preventDefault()
                e.stopPropagation()
              }}
              onAuxClick={(e) => e.button === 1 && s().closeTab(tab.id)}
              onContextMenu={(e) => {
                e.preventDefault()
                window.clearTimeout(hover.current)
                openTabMenu(e.clientX, e.clientY, tab.id)
              }}
              onMouseEnter={(e) => {
                window.clearTimeout(hover.current)
                if (tiny || drag || tab.id === activeId || tab.kind !== 'web') return
                const r = e.currentTarget.getBoundingClientRect()
                hover.current = window.setTimeout(() => {
                  if (useStore.getState().activeId !== tab.id) {
                    useStore.setState({ preview: { tabId: tab.id, x: r.left + r.width / 2, y: r.top, above: true } })
                  }
                }, 650)
              }}
              onMouseLeave={() => {
                window.clearTimeout(hover.current)
                if (useStore.getState().preview) useStore.setState({ preview: null })
              }}
            >
              <button
                className="dk-main"
                title={tiny ? name : `${name}\nТяните вверх из дока — закрыть, вдоль — переставить`}
                aria-label={name}
                onClick={() => {
                  window.clearTimeout(hover.current)
                  if (useStore.getState().preview) useStore.setState({ preview: null })
                  s().activate(tab.id)
                }}
              >
                <TabFav tab={tab} />
                {dialogs.some((d) => tabIdOfWebContents(d.wcId) === tab.id) && <i className="dlg-dot" title="Страница ждёт ответа в окне" />}
                {canTitle && <span className="dk-tt">{name}</span>}
              </button>
              {canTitle && (
                <button className="dk-x" aria-label={`Закрыть вкладку «${name}»`} onClick={() => s().closeTab(tab.id)}>
                  <Icon name="close" />
                </button>
              )}
              {g && <i className="dk-g" />}
            </div>
          )
        })}
        {!all && (
          <button
            className={'dk-more' + (listOpen ? ' on' : '')}
            aria-label={`Все вкладки, скрыто ${n - fit}`}
            aria-expanded={listOpen}
            title="Все вкладки"
            onClick={() => s().setPopover(listOpen ? null : 'tabs')}
          >
            +{n - fit}
          </button>
        )}
        <button className="ib dk-add" aria-label="Новая вкладка" title="Новая вкладка · Ctrl+T" onClick={() => s().newTab()}>
          <Icon name="add" />
        </button>
      </div>
      {drag &&
        // Вне дока: position: fixed внутри трансформированного дока считалась бы от него. В .app, а не в body:
        // там цвета темы и пружины.
        createPortal(
          <div
            className={'dk-ghost' + (drag.out ? ' out' : '') + (drag.phase !== 'drag' ? ' ' + drag.phase : '')}
            style={drag.land ? { left: drag.land.x, top: drag.land.y } : { left: drag.x + drag.dx, top: drag.y + drag.dy }}
            aria-hidden="true"
          >
            <span className="dk-ghost-b">
              <TabFav tab={drag.tab} />
            </span>
            <i className="dk-ghost-x">
              <Icon name="close" />
            </i>
            <span className="dk-ghost-l">Отпустите — вкладка закроется</span>
          </div>,
          document.querySelector('.app') ?? document.body
        )}
    </div>
  )
}

const MORPH_MS = 600

/** Идёт ли перетекание дока. Класс должен появиться в том же кадре, что и смена размера, — иначе
 *  переходу CSS не с чего начаться; поэтому смену замечаем прямо при отрисовке. */
function useMorph(tiny: boolean): boolean {
  const last = useRef({ tiny, at: -Infinity })
  if (last.current.tiny !== tiny) last.current = { tiny, at: performance.now() }
  const morph = performance.now() - last.current.at < MORPH_MS
  const [, settle] = useState(0)
  useEffect(() => {
    if (!morph) return
    const t = window.setTimeout(() => settle((n) => n + 1), MORPH_MS)
    return () => window.clearTimeout(t)
  }, [tiny, morph])
  return morph
}

/**
 * Док вместо боковой панели (вариант A редизайна дока): вкладки слева, капсула с адресом по центру,
 * плеер справа — всё в свободном месте и видно сразу. Пока страницу листают вниз, док худеет целиком;
 * наведи — вернётся.
 */
export const Dock = memo(function Dock(): React.JSX.Element {
  const drop = useSearchDrop()
  const small = useStore((st) => st.capsuleSmall)
  const [ref, hot, enter] = useHoverOverPage()
  const s = useStore.getState
  const dockDrag = useStore((st) => st.dockDrag)
  const tiny = small && !hot && !dockDrag
  const morph = useMorph(tiny)
  const intent = useRef<number | undefined>(undefined)
  const calm = (): void => {
    window.clearTimeout(intent.current)
    intent.current = undefined
  }
  // Маленький док раскрывается не только с пилюль, но и со всей полосы внизу окна. Острова — сразу;
  // пустая полоса — после короткой паузы и сверки с настоящим курсором: путь мыши к панели задач
  // мимо дока его не дёргает (уход со страницы во вкладку окно может и не заметить).
  const wake = (e: React.PointerEvent): void => {
    if (hot) return
    if ((e.target as Element).closest('.capsule, .dk-tabs, .mplayer')) {
      calm()
      enter()
      return
    }
    if (intent.current !== undefined) return
    intent.current = window.setTimeout(async () => {
      intent.current = undefined
      const el = ref.current
      if (!el) return
      const { x, y } = await window.masaki.cursor()
      const r = el.getBoundingClientRect()
      if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) enter()
    }, 140)
  }
  useEffect(() => calm, [])
  return (
    <div
      ref={ref}
      className={'capz' + (tiny ? ' small' : '') + (morph ? ' morph' : '') + (drop.active ? ' search-drop' : '')}
      {...drop.props}
      onPointerEnter={wake}
      onPointerMove={hot ? undefined : wake}
      onPointerLeave={calm}
    >
      <SearchDropHint active={drop.active} />
      <DockTabs tiny={tiny} morph={morph} hot={hot} />
      <div className="glass capsule">
        <Grain />
        <button className="ib cap-side" aria-label="Показать панель" title="Показать панель · Ctrl+B" onClick={() => s().toggleSidebar()}>
          <Icon name="sidebar" />
        </button>
        {window.masaki.incognito && (
          <span className="cap-incog" title="Окно инкогнито: история не сохраняется, куки удалятся при закрытии">
            <Icon name="incognito" />
          </span>
        )}
        <AddressBar where="cap" />
        <DownloadsButton dock />
        <MenuButton className="ib cap-more" />
        <span className="vdiv cap-div" />
        <WinButtons className="cap-w" />
      </div>
      <div className="dk-right">
        <MiniPlayer dock />
        <DockDownloads />
      </div>
    </div>
  )
})

/** Все вкладки дока («ещё N»): поиск и список; Enter открывает первую найденную. */
function TabsList({ close }: { close: () => void }): React.JSX.Element {
  const tabs = useStore((s) => s.tabs)
  const activeId = useStore((s) => s.activeId)
  const [q, setQ] = useState('')
  const s = useStore.getState
  const needle = q.trim().toLowerCase()
  const list = needle ? tabs.filter((t) => (t.title + ' ' + t.url).toLowerCase().includes(needle)) : tabs
  const pick = (id: string): void => {
    close()
    s().activate(id)
  }
  return (
    <>
      <label className="dkl-q">
        <Icon name="search" />
        <input
          autoFocus
          value={q}
          placeholder={`Найти среди ${tabs.length} вкладок`}
          aria-label="Найти вкладку"
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && list[0]) pick(list[0].id)
            if (e.key === 'Escape') {
              e.preventDefault()
              close()
            }
          }}
        />
      </label>
      <div className="dkl-list">
        {list.map((t) => (
          <div key={t.id} className={'dkl-row' + (t.id === activeId ? ' on' : '')} onAuxClick={(e) => e.button === 1 && s().closeTab(t.id)}>
            <button className="dkl-main" title={t.title} onClick={() => pick(t.id)}>
              <TabFav tab={t} />
              <span className="dkl-t">{t.title || hostOf(t.url)}</span>
            </button>
            <button className="ib dkl-x" aria-label={`Закрыть вкладку «${t.title}»`} onClick={() => s().closeTab(t.id)}>
              <Icon name="close" />
            </button>
          </div>
        ))}
        {!list.length && <div className="pop-empty">Ничего не нашлось</div>}
      </div>
    </>
  )
}

// ---------- Всплывающие меню ----------

/** Итог остаётся в открытом меню, чтобы очистка не выглядела как молчаливое действие. */
function SiteCookiesButton({ tab }: { tab: Tab }): React.JSX.Element | null {
  const site = tab.kind === 'web' ? siteCookieDomain(tab.url) : ''
  const [state, setState] = useState<'idle' | 'busy' | 'done' | 'error'>('idle')
  const [message, setMessage] = useState('')
  if (!site) return null
  const clear = async (): Promise<void> => {
    const view = wv(tab.id)
    const origin = originOf(tab.url)
    if (!view || !origin || origin === 'null') return
    setState('busy')
    setMessage('')
    try {
      const result = await window.masaki.site.clearCookies(view.getWebContentsId(), origin)
      setState(result.ok ? 'done' : 'error')
      setMessage(result.ok
        ? `${result.site ?? site} · ${result.reloaded ? 'страница обновлена' : 'куки удалены'}`
        : result.error ?? 'Не удалось очистить куки.')
    } catch {
      setState('error')
      setMessage('Не удалось очистить куки. Попробуйте ещё раз.')
    }
  }
  return (
    <button
      className="mi sy-mi"
      aria-label="Очистить куки текущего сайта"
      title={`${site} и его поддомены · потребуется войти на сайт заново`}
      disabled={state === 'busy' || !wv(tab.id)}
      onClick={() => void clear()}
    >
      <Icon name={state === 'done' ? 'check' : state === 'error' ? 'warn' : 'delete'} />
      <span className="sy-mi-t" aria-live="polite">
        {state === 'busy' ? 'Очистка кук…' : state === 'done' ? 'Куки очищены' : 'Очистить куки этого сайта'}
        <small>{message || `${site} · потребуется войти заново`}</small>
      </span>
    </button>
  )
}

/** Во всплывающем списке — только свежие; остальное на странице загрузок. */
const POP_DOWNLOADS = 6
const NO_DOWNLOADS: DownloadInfo[] = []

export function Popover(): React.JSX.Element | null {
  const popover = useStore((s) => s.popover)
  if (!popover) return null
  return <PopoverInner popover={popover} />
}

function PopoverInner({ popover }: { popover: NonNullable<ReturnType<typeof useStore.getState>['popover']> }): React.JSX.Element {
  const pinnedKey = useStore((s) => (popover === 'extensions' ? s.settings.addons.pinnedExtensions.join(',') : ''))
  const downloads = useStore((s) => (popover === 'downloads' ? s.downloads : NO_DOWNLOADS))
  const accounts = useStore((s) => s.accounts)
  const syncSt = useStore((s) => s.sync)
  const qrUrl = useStore((s) => s.qrUrl)
  const update = useStore((s) => s.update)
  const t = useActive()
  const s = useStore.getState
  const [pagePopPos, setPagePopPos] = useState<React.CSSProperties | undefined>(undefined)
  const [dlPos, setDlPos] = useState<React.CSSProperties | undefined>(undefined)
  useLayoutEffect(() => {
    if (popover !== 'extensions') return
    const sync = (): void => setPagePopPos(extPopStyle())
    sync()
    const bar = document.querySelector<HTMLElement>(`.abar-${s().settings.sidebarCollapsed ? 'cap' : 'side'}`)
    if (!bar) return
    const ro = new ResizeObserver(sync)
    ro.observe(bar)
    window.addEventListener('resize', sync)
    return () => {
      ro.disconnect()
      window.removeEventListener('resize', sync)
    }
  }, [popover, pinnedKey, t.canBack, t.canFwd, t.kind, t.url])
  // Место списка загрузок считается вне useMemo и обновляется при resize, не прыгая от прогресса загрузок.
  useLayoutEffect(() => {
    if (popover !== 'downloads') return
    const anchor = dlAnchor
    const sync = (): void => setDlPos(dlPopStyle(anchor))
    sync()
    window.addEventListener('resize', sync)
    return () => {
      window.removeEventListener('resize', sync)
      dlAnchor = '.cap-dl'
    }
  }, [popover])
  // Файл могли удалить, пока окно было закрыто: «Открыть» для него не должно быть доступно.
  useEffect(() => {
    if (popover === 'downloads') void useStore.getState().loadDownloads()
  }, [popover])
  const close = (): void => s().setPopover(null)
  const run = (fn: () => void) => () => {
    close()
    fn()
  }

  return (
    <>
      <button className="pop-scrim" aria-label="Закрыть меню" onClick={close} />
      <div className={'glass pop ' + popover + (popover === 'extensions' ? ' page-pop' : '')} role="menu" style={popover === 'extensions' ? (pagePopPos ?? extPopStyle()) : popover === 'downloads' ? (dlPos ?? dlPopStyle(dlAnchor)) : undefined}>
        <Grain />
        {popover === 'qr' ? (
          <QrCode url={qrUrl} />
        ) : popover === 'tabs' ? (
          <TabsList close={close} />
        ) : popover === 'extensions' ? (
          <ExtensionsMenu close={close} />
        ) : popover === 'accounts' ? (
          <>
            <div className="pop-h">Аккаунты Google</div>
            {accounts.length === 0 && (
              <div className="pop-empty">Вы не вошли. После входа Gmail, YouTube и AI Mode будут знать вас.</div>
            )}
            {accounts.map((a) => (
              <button
                key={a.email}
                className="acc-row"
                onClick={run(() => s().newTab(`https://myaccount.google.com/?authuser=${a.index}`))}
              >
                {a.photo ? <img src={a.photo} alt="" referrerPolicy="no-referrer" /> : <span className="acc-ph"><Icon name="person" /></span>}
                <span className="acc-t">
                  <b>{a.name || a.email}</b>
                  <small>{a.email}</small>
                </span>
                <Icon name="openInNew" />
              </button>
            ))}
            <div className="cm-sep" />
            <button
              className="mi"
              onClick={run(openGoogleAccount)}
            >
              <Icon name="personAdd" /> {accounts.length ? 'Добавить аккаунт' : 'Войти в аккаунт Google'}
            </button>
            {accounts.length > 0 && (
              <button className="mi" onClick={run(() => s().newTab('https://accounts.google.com/Logout'))}>
                <Icon name="logout" /> Выйти из всех аккаунтов
              </button>
            )}
            {window.masaki.incognito ? (
              <>
                <div className="cm-sep" />
                <div className="pop-empty">Окно инкогнито: входы в аккаунты действуют, пока оно открыто. Профили и синхронизация — в обычном окне.</div>
              </>
            ) : (
              <>
                <div className="cm-sep" />
                <ProfilesBlock close={close} />
                <div className="cm-sep" />
                <button
                  className={'mi sy-mi ' + (syncSt?.status ?? '')}
                  title={syncSt?.account ? 'Аккаунт синхронизации: ' + syncSt.account.email : undefined}
                  onClick={() => {
                    // Ключ уже есть (встроенный или свой) — настраивать нечего — сразу вход; ошибки показываем сразу.
                    if (syncSt && !syncSt.account && (syncSt.client || syncSt.builtinKey) && syncSt.status !== 'waiting') {
                      close()
                      void window.masaki.sync
                        .signIn(false, syncHint(accounts))
                        .then((r) => {
                          if (!r.ok && r.error) {
                            const st = useStore.getState()
                            if (st.sync && !st.sync.error) useStore.setState({ sync: { ...st.sync, error: r.error } })
                            st.showCopied({ title: 'Не удалось войти в синхронизацию', text: r.error })
                          }
                        })
                        .catch(() => {
                          useStore.getState().showCopied({ title: 'Не удалось войти в синхронизацию', text: 'Попробуйте ещё раз в настройках' })
                        })
                    } else {
                      close()
                      s().openSettings()
                    }
                  }}
                >
                  <Icon name={syncSt?.status === 'error' || syncSt?.status === 'signin' ? 'warn' : 'sync'} />
                  <span className="sy-mi-t">
                    {syncSt?.account ? 'Синхронизация' : 'Включить синхронизацию'}
                    <small>{syncSt?.account ? syncStatusText(syncSt) : 'Избранное, история и вкладки на всех компьютерах'}</small>
                  </span>
                </button>
                {syncSt?.error && <div className="pop-empty err-text">{syncSt.error}</div>}
              </>
            )}
          </>
        ) : popover === 'downloads' ? (
          <>
            <div className="pop-h">Загрузки</div>
            {downloads.length === 0 && <div className="pop-empty">Пока ничего не скачано</div>}
            {downloads.slice(0, POP_DOWNLOADS).map((d) => (
              <div
                key={d.id}
                className="dl"
                draggable={d.state === 'completed' && d.exists !== false}
                title={d.state === 'completed' && d.exists !== false ? 'Открыть · можно перетащить в папку или на сайт' : undefined}
                onDragStart={(e) => {
                  if (d.state !== 'completed' || d.exists === false) return
                  // Файл перетаскивает сама система — в проводник, мессенджер или на сайт.
                  e.preventDefault()
                  window.masaki.downloads.drag(d.path)
                }}
              >
                <button className="dl-main" disabled={d.state !== 'completed' || d.exists === false} onClick={() => window.masaki.downloads.open(d.path)}>
                  <span className="dl-name">{d.filename}</span>
                  <span className="dl-sub">
                    {d.state === 'progressing'
                      ? `${d.paused ? 'На паузе · ' : ''}${formatBytes(d.received)}${d.total ? ' из ' + formatBytes(d.total) : ''}`
                      : d.state === 'completed'
                        ? formatBytes(d.total || d.received) + (d.exists === false ? ' · удалён с диска' : ' · готово')
                        : d.state === 'cancelled'
                          ? 'Отменено'
                          : 'Прервано'}
                  </span>
                  {d.state === 'progressing' && (
                    <span className="dl-bar">
                      <span style={{ width: `${d.total ? (d.received / d.total) * 100 : 30}%` }} />
                    </span>
                  )}
                </button>
                {d.canCancel && (d.state === 'progressing' && !d.paused || d.canResume) && (
                  <button
                    className="ib"
                    aria-label={d.canResume ? 'Возобновить загрузку' : 'Приостановить загрузку'}
                    title={d.canResume ? 'Возобновить загрузку' : 'Приостановить загрузку'}
                    onClick={() => void (d.canResume ? window.masaki.downloads.resume(d.id) : window.masaki.downloads.pause(d.id))}
                  >
                    <Icon name={d.canResume ? 'play' : 'pause'} />
                  </button>
                )}
                {d.canCancel && (
                  <button className="ib" aria-label="Отменить загрузку" title="Отменить загрузку" onClick={() => void window.masaki.downloads.cancel(d.id)}>
                    <Icon name="close" />
                  </button>
                )}
                {d.state === 'completed' && d.exists !== false && (
                  <button className="ib" aria-label="Показать в папке" onClick={() => window.masaki.downloads.showInFolder(d.path)}>
                    <Icon name="folder" />
                  </button>
                )}
              </div>
            ))}
            <button className="mi dl-all" onClick={run(() => s().openDownloads())}>
              <Icon name="history" /> Все загрузки <span className="kbd">Ctrl J</span>
            </button>
          </>
        ) : (
          <>
            {update && updateNews(update) && (
              <>
                <button className="mi sy-mi upd-mi" onClick={run(() => window.masaki.update.install())}>
                  <Icon name="update" />
                  <span className="sy-mi-t">
                    {update.status === 'ready' ? 'Обновить Masaki' : `Доступна версия ${update.version}`}
                    <small>{update.status === 'ready' ? `Версия ${update.version} — перезапуск, вкладки вернутся` : 'Скачать с GitHub'}</small>
                  </span>
                </button>
                <div className="cm-sep" />
              </>
            )}
            <button className="mi" onClick={run(() => s().newTab())}>
              <Icon name="add" /> Новая вкладка <span className="kbd">Ctrl T</span>
            </button>
            <button className="mi" onClick={run(() => window.masaki.openIncognito())}>
              <Icon name="incognito" /> Новое окно инкогнито <span className="kbd">Ctrl Shift N</span>
            </button>
            <button className="mi" disabled={t.kind !== 'web'} onClick={run(() => s().setFind({ open: true, focusTick: s().find.focusTick + 1 }))}>
              <Icon name="search" /> Найти на странице <span className="kbd">Ctrl F</span>
            </button>
            <div className="mi zoom-row">
              <span className="mi-l">Масштаб</span>
              <button className="ib" aria-label="Уменьшить" disabled={t.kind !== 'web'} onClick={() => zoom(-1)}>
                <Icon name="zoomOut" />
              </button>
              <span className="zoom-v">{Math.round(Math.pow(1.2, t.zoom) * 100)}%</span>
              <button className="ib" aria-label="Увеличить" disabled={t.kind !== 'web'} onClick={() => zoom(1)}>
                <Icon name="zoomIn" />
              </button>
            </div>
            <button className="mi" onClick={run(() => s().toggleCleanView())}>
              <Icon name="fullscreen" /> {useStore.getState().cleanView ? 'Вернуть панель и док' : 'Только сайт'}{' '}
              <span className="kbd">Ctrl Shift B</span>
            </button>
            <button className="mi" onClick={run(() => s().openDownloads())}>
              <Icon name="download" /> Загрузки <span className="kbd">Ctrl J</span>
            </button>
            <SiteCookiesButton key={t.id + t.url} tab={t} />
            <button className="mi" disabled={t.kind !== 'web'} onClick={run(printPage)}>
              <Icon name="print" /> Печать <span className="kbd">Ctrl P</span>
            </button>
            <button className="mi" disabled={t.kind !== 'web'} onClick={run(toggleDevtools)}>
              <Icon name="code" /> Инструменты разработчика <span className="kbd">F12</span>
            </button>
            <button className="mi" onClick={run(() => openYouCloud())}>
              <Icon name="music" /> YouCloud
            </button>
            <button className="mi" onClick={run(() => s().openPasswords())}>
              <Icon name="key" /> Пароли
            </button>
            <button className="mi" onClick={run(() => s().openTabSearch())}>
              <Icon name="tab" /> Поиск по вкладкам <span className="kbd">Ctrl Shift A</span>
            </button>
            <button className="mi" onClick={run(() => s().openAddons())}>
              <Icon name="extension" /> Аддоны
            </button>
            <button className="mi" onClick={run(() => s().openSettings())}>
              <Icon name="settings" /> Настройки <span className="kbd">Ctrl ,</span>
            </button>
            {!window.masaki.incognito && (
              <button className="mi" onClick={run(() => window.masaki.tray.hide())}>
                <Icon name="tray" /> Свернуть в трей
              </button>
            )}
          </>
        )}
      </div>
    </>
  )
}

/** QR-код адреса страницы — как «Создать QR-код» в Chrome. */
function QrCode({ url }: { url: string }): React.JSX.Element {
  const [src, setSrc] = useState('')
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    let alive = true
    setSrc('')
    setFailed(false)
    void QRCode.toDataURL(url, { margin: 1, width: 560, color: { dark: '#1d1b20', light: '#ffffff' } })
      .then((data) => {
        if (alive) setSrc(data)
      })
      .catch(() => {
        if (alive) setFailed(true)
      })
    return () => {
      alive = false
    }
  }, [url])
  return (
    <>
      <div className="pop-h">QR-код страницы</div>
      <div className="qr-box">
        {src ? (
          <img src={src} alt={`QR-код для ${url}`} />
        ) : failed ? (
          <span className="pop-empty">Слишком длинный адрес для QR-кода</span>
        ) : null}
      </div>
      <div className="qr-url">{url}</div>
      <button
        className="mi"
        disabled={!src}
        onClick={() => {
          if (!src) return
          const a = document.createElement('a')
          a.href = src
          a.download = 'qr-код.png'
          a.click()
        }}
      >
        <Icon name="download" /> Скачать картинку
      </button>
    </>
  )
}

// ---------- Поиск на странице ----------

export function FindBar(): React.JSX.Element {
  const find = useStore((s) => s.find)
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    input.current?.focus()
    input.current?.select()
  }, [find.focusTick])
  return (
    <div className="glass findbar">
      <Grain />
      <Icon name="search" />
      <input
        ref={input}
        value={find.text}
        placeholder="Найти на странице"
        aria-label="Найти на странице"
        onChange={(e) => {
          useStore.getState().setFind({ text: e.target.value })
          findInPage(e.target.value)
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') findInPage(find.text, !e.shiftKey, true)
          if (e.key === 'Escape') {
            e.preventDefault()
            closeFind()
          }
        }}
      />
      <span className="find-n">{find.text ? `${find.active}/${find.matches}` : ''}</span>
      <button className="ib" aria-label="Предыдущее" onClick={() => findInPage(find.text, false, true)}>
        <Icon name="up" />
      </button>
      <button className="ib" aria-label="Следующее" onClick={() => findInPage(find.text, true, true)}>
        <Icon name="down" />
      </button>
      <button className="ib" aria-label="Закрыть поиск" onClick={closeFind}>
        <Icon name="close" />
      </button>
    </div>
  )
}

// ---------- Ошибка загрузки ----------

export function ErrorView({ tab }: { tab: Tab }): React.JSX.Element {
  const e = tab.error!
  const offline = e.code === -106
  const isCert = (e.code <= -200 && e.code > -300) || /ERR_CERT_|ERR_SSL_/i.test(e.desc || '')
  const [more, setMore] = useState(false)
  const [cert, setCert] = useState<CertErrorInfo | null>(null)
  const [allowing, setAllowing] = useState(false)
  const host = hostOf(e.url)

  useEffect(() => {
    setMore(false)
    setCert(null)
    if (!isCert) return
    let alive = true
    let fetched = false
    const el = wv(tab.id) ?? document.querySelector<Electron.WebviewTag>(`webview[data-tab="${tab.id}"]`)
    const load = (): void => {
      if (!alive || fetched || !el) return
      let wcId: number
      try {
        wcId = el.getWebContentsId()
      } catch {
        return
      }
      fetched = true
      void window.masaki.site
        .certError(wcId)
        .then((info) => {
          if (alive) setCert(info)
        })
        .catch(() => undefined)
    }
    load()
    if (!fetched && el) {
      el.addEventListener('dom-ready', load)
      return () => {
        alive = false
        el.removeEventListener('dom-ready', load)
      }
    }
    return () => {
      alive = false
    }
  }, [tab.id, e.url, e.code, isCert])

  const proceedUnsafe = async (): Promise<void> => {
    setAllowing(true)
    try {
      const r = await window.masaki.site.allowCert(e.url)
      if (r.ok) {
        const view = wv(tab.id) ?? document.querySelector<Electron.WebviewTag>(`webview[data-tab="${tab.id}"]`)
        useStore.getState().updateTab(tab.id, { error: undefined, loading: true, certBypassed: true })
        if (view) void view.loadURL(e.url).catch(() => undefined)
      }
    } finally {
      setAllowing(false)
    }
  }

  const goSafeBack = (): void => {
    const view = wv(tab.id)
    if (view && tab.canBack) view.goBack()
    else useStore.getState().navigate('masaki://newtab', { raw: true })
  }

  return (
    <div className="err">
      <div className="glass err-card">
        <Grain />
        <svg viewBox="0 0 200 200" className={'err-shape' + (isCert ? ' cert' : '')}>
          <path d={shapes.clover4} />
        </svg>
        <h2>{offline ? 'Нет подключения к интернету' : isCert ? 'Подключение не защищено' : 'Не удалось открыть страницу'}</h2>
        <p>
          {isCert ? (
            <>
              Сертификат сайта <b>{host}</b> не прошёл проверку ({e.desc || cert?.error || 'ошибка шифрования'}).
              Злоумышленники могут попытаться перехватить данные.
            </>
          ) : (
            <>
              <b>{host}</b> — {e.desc || 'неизвестная ошибка'}
            </>
          )}
        </p>
        <div className="err-acts">
          {isCert ? (
            <>
              <button className="tonal" onClick={goSafeBack}>
                <Icon name="back" /> Вернуться в безопасность
              </button>
              <button className="err-sec" aria-expanded={more} onClick={() => setMore((v) => !v)}>
                Дополнительно
              </button>
            </>
          ) : (
            <button className="tonal" onClick={() => reloadOrStop()}>
              <Icon name="reload" /> Повторить
            </button>
          )}
        </div>
        {isCert && more && (
          <div className="err-details">
            <div className="err-meta">
              <span>Код: {cert?.error || e.desc || `ERR ${e.code}`}</span>
              {cert?.subject && <span>Кому выдан: {cert.subject}</span>}
              {cert?.issuer && <span>Кем выдан: {cert.issuer}</span>}
              {cert?.validExpiry && (
                <span>Действует до: {new Date(cert.validExpiry * 1000).toLocaleDateString('ru-RU')}</span>
              )}
            </div>
            <p className="err-warn-note">
              Исключение действует до закрытия Masaki. В адресной строке останется предупреждение, его можно отозвать в «Сведениях о сайте».
            </p>
            <div className="err-detail-acts">
              <button className="err-unsafe" disabled={allowing} onClick={() => void proceedUnsafe()}>
                <Icon name="shieldAlert" />
                {allowing ? 'Открываю…' : `Перейти на сайт ${host} (небезопасно)`}
              </button>
              <button className="err-sec" onClick={() => reloadOrStop()}>
                <Icon name="reload" /> Повторить
              </button>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
