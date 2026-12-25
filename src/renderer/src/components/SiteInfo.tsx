import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { SitePermission } from '../../../shared/types'
import { siteCookieDomain } from '../../../shared/site'
import { hostOf, originOf } from '../lib/url'
import { translatePageUrl } from '../menus'
import { useStore, wv } from '../store'
import { Icon } from './Icon'
import { Grain } from './parts'

// Панель «О сайте» — как «Сведения о сайте» в Chrome: что за сайт, какие решения по разрешениям
// приняты, куки и данные. Открывается щитом в адресной капсуле (и в панели, и в доке).

export function SiteInfoSheet(): React.JSX.Element | null {
  const open = useStore((s) => s.siteInfo)
  if (!open) return null
  return <SiteInfoSheetInner open={open} />
}

function SiteInfoSheetInner({
  open
}: {
  open: NonNullable<ReturnType<typeof useStore.getState>['siteInfo']>
}): React.JSX.Element | null {
  const t = useStore((s) => s.tabs.find((x) => x.id === s.activeId))
  const collapsed = useStore((s) => s.settings.sidebarCollapsed)
  const [perms, setPerms] = useState<SitePermission[] | null>(null)
  const [cookies, setCookies] = useState<null | 'cleaning' | 'done' | 'error'>(null)
  const [dataState, setDataState] = useState<null | 'cleaning' | 'done' | 'error'>(null)
  const panel = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<React.CSSProperties>({ visibility: 'hidden' })
  useLayoutEffect(() => {
    const place = (): void => {
      const box = panel.current
      if (!box) return
      const bar = document.querySelector(`.abar-${collapsed ? 'cap' : 'side'}`)
      const button = bar?.querySelector('.a-lock')
      const anchor = button?.getBoundingClientRect() ?? open.anchor
      const barRect = bar?.getBoundingClientRect() ?? anchor
      const left = Math.max(12, Math.min(barRect.left, window.innerWidth - box.offsetWidth - 12))
      // В доке лист открывается над капсулой, в панели — под всей адресной строкой (включая 2-й этаж).
      setPosition(collapsed
        ? { left, bottom: window.innerHeight - barRect.top + 8, top: 'auto' }
        : { left, top: barRect.bottom + 6, bottom: 'auto' })
    }
    place()
    window.addEventListener('resize', place)
    return () => window.removeEventListener('resize', place)
  }, [open, collapsed])
  useEffect(() => {
    setPerms(null)
    setCookies(null)
    setDataState(null)
    const tabOrigin = t ? originOf(t.url) : ''
    if (t?.kind !== 'web' || t.id !== open.tabId || t.url !== open.url || !/^https?:/i.test(t.url) || !tabOrigin || tabOrigin === 'null') {
      useStore.setState({ siteInfo: null })
      return
    }
    let live = true
    void window.masaki.permissions.list().then((all) => {
      if (live) setPerms(all.filter((p) => p.origin === tabOrigin))
    })
    // Как в Chrome: Esc закрывает сведения о сайте.
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') {
        e.preventDefault()
        useStore.setState({ siteInfo: null })
      }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      live = false
      window.removeEventListener('keydown', onKey)
    }
  }, [open, t?.id, t?.url, t?.kind])

  if (!t || t.kind !== 'web' || !/^https?:/i.test(t.url)) return null
  const origin = originOf(t.url)
  if (!origin || origin === 'null') return null
  const host = hostOf(t.url)
  const https = t.url.startsWith('https:') && !t.certBypassed
  const site = siteCookieDomain(t.url)
  const close = (): void => useStore.setState({ siteInfo: null })

  const revokeCert = async (): Promise<void> => {
    await window.masaki.site.revokeCert(t.url)
    const targetHost = host.toLowerCase()
    useStore.setState((st) => ({
      tabs: st.tabs.map((x) => (x.kind === 'web' && x.certBypassed && hostOf(x.url).toLowerCase() === targetHost ? { ...x, certBypassed: false } : x))
    }))
    close()
    wv(t.id)?.reloadIgnoringCache()
  }

  const clearCookies = async (): Promise<void> => {
    const view = wv(t.id)
    if (!view) return
    setCookies('cleaning')
    const r = await window.masaki.site.clearCookies(view.getWebContentsId(), origin).catch(() => ({ ok: false, error: 'Не получилось' }))
    setCookies(r.ok ? 'done' : 'error')
  }

  const clearSiteData = async (): Promise<void> => {
    if (!origin || origin === 'null') return
    setDataState('cleaning')
    try {
      await window.masaki.site.clearData(origin, { keepCookies: true })
      setDataState('done')
    } catch {
      setDataState('error')
    }
  }

  return (
    <>
      <button className="pop-scrim" aria-label="Закрыть сведения о сайте" onClick={close} />
      <div ref={panel} className="glass pop site-info" style={position} role="dialog" aria-label={`Сведения о сайте ${host}`}>
        <Grain />
        <div className={'pop-h si-head' + (https ? '' : ' insecure')}>
          <Icon name={https ? 'lock' : 'shieldAlert'} />
          <span className="si-host">{host}</span>
        </div>
        <div className={'si-status' + (https ? '' : ' insecure')}>
          <b className={'si-security' + (https ? '' : ' insecure')}>
            {https ? 'Соединение защищено' : t.certBypassed ? 'Сертификат принят вручную' : 'Соединение не защищено'}
          </b>
          <p className="si-note">
            {https
              ? 'Данные между Masaki и сайтом шифруются.'
              : t.certBypassed
                ? 'Вы разрешили открыть этот сайт с недействительным сертификатом в текущей сессии.'
                : 'Без шифрования: не вводите пароли на этом сайте.'}
          </p>
          {t.certBypassed && (
            <button className="si-revoke" onClick={() => void revokeCert()}>
              Отозвать исключение
            </button>
          )}
        </div>
        <div className="si-acts">
          <button className="mi" onClick={() => (close(), useStore.getState().navigate(t.url, { raw: true, target: 'new' }))}>
            <Icon name="openInNew" /> Открыть адрес в новой вкладке
          </button>
          <button className="mi" onClick={() => window.masaki.copyText(t.url, 'Адрес скопирован')}>
            <Icon name="link" /> Копировать адрес
          </button>
          <button
            className="mi"
            onClick={() => {
              const u = translatePageUrl(t.url)
              if (u) (close(), useStore.getState().navigate(u, { raw: true }))
            }}
          >
            <Icon name="translate" /> Перевести на русский
          </button>
        </div>

        <div className="si-sep" />
        <div className="pop-h">Разрешения</div>
        {perms === null ? (
          <p className="si-empty">Читаю решения…</p>
        ) : perms.length === 0 ? (
          <p className="si-empty">Вы ещё ничего не разрешали и не запрещали этому сайту.</p>
        ) : (
          <div className="sc-edit">
            {perms.map((p) => (
              <div key={p.origin + p.permission} className="sc-item">
                <span className="sc-item-t">
                  <b>{p.label}</b>
                </span>
                <span className={'perm-state' + (p.allow ? ' ok' : '')}>{p.allow ? 'Разрешено' : 'Запрещено'}</span>
                <button
                  className="ib"
                  aria-label={`Сбросить решение «${p.label}»`}
                  title="Сбросить — сайт спросит снова"
                  onClick={() => {
                    window.masaki.permissions.forget(p.origin, p.permission)
                    void window.masaki.permissions.list().then((all) => setPerms(all.filter((x) => x.origin === origin)))
                  }}
                >
                  <Icon name="delete" />
                </button>
              </div>
            ))}
          </div>
        )}

        {site && (
          <>
            <div className="si-sep" />
            <div className="pop-h">Данные</div>
            <div className="si-acts">
              <button className="mi sy-mi" onClick={() => void clearCookies()} disabled={cookies === 'cleaning'}>
                <Icon name={cookies === 'done' ? 'check' : cookies === 'error' ? 'warn' : 'delete'} />
                <span className="sy-mi-t" aria-live="polite">
                  {cookies === 'cleaning' ? 'Очистка кук…' : cookies === 'done' ? 'Куки очищены' : cookies === 'error' ? 'Не удалось очистить куки' : 'Очистить куки сайта'}
                  <small>{cookies === 'done' ? 'потребуется войти заново' : `${site} и его поддомены`}</small>
                </span>
              </button>
              {origin && origin !== 'null' && (
                <button className="mi sy-mi" onClick={() => void clearSiteData()} disabled={dataState === 'cleaning'}>
                  <Icon name={dataState === 'done' ? 'check' : dataState === 'error' ? 'warn' : 'delete'} />
                  <span className="sy-mi-t" aria-live="polite">
                    {dataState === 'cleaning'
                      ? 'Очистка данных…'
                      : dataState === 'done'
                        ? 'Данные сайта очищены'
                        : dataState === 'error'
                          ? 'Не удалось очистить данные'
                          : 'Очистить данные сайта'}
                    <small>хранилища, IndexedDB, Service Worker — куки останутся</small>
                  </span>
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}
