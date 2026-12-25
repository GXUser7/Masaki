import { useEffect, useRef, useState } from 'react'
import type { AddonSettings, ExtensionInfo } from '../../../shared/types'
import { YOUCLOUD_URL } from '../lib/youcloud'
import { hostOf } from '../lib/url'
import { shapes } from '../lib/shapes'
import { useStore } from '../store'
import { Icon, type IconName } from './Icon'

function Toggle({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }): React.JSX.Element {
  return (
    <button role="switch" aria-checked={on} aria-label={label} className={'switch' + (on ? ' on' : '')} onClick={() => onChange(!on)}>
      <span className="knob">{on && <Icon name="check" />}</span>
    </button>
  )
}

function AddonCard({
  icon,
  shape,
  title,
  text,
  on,
  onToggle,
  children
}: {
  icon: IconName
  shape: keyof typeof shapes
  title: string
  text: string
  on?: boolean
  onToggle?: (v: boolean) => void
  children?: React.ReactNode
}): React.JSX.Element {
  return (
    <section className={'addon' + (on ? ' on' : '')}>
      <div className="addon-head">
        <span className="addon-ic">
          <svg viewBox="0 0 200 200" aria-hidden="true">
            <path d={shapes[shape]} />
          </svg>
          <Icon name={icon} />
        </span>
        <span className="addon-t">
          <b>{title}</b>
          <small>{text}</small>
        </span>
        {onToggle && <Toggle label={title} on={!!on} onChange={onToggle} />}
      </div>
      {children}
    </section>
  )
}

/** Страница аддонов: встроенные моды Masaki и расширения Chrome. */
export function AddonsPage(): React.JSX.Element {
  const addons = useStore((s) => s.settings.addons)
  const set = (patch: Partial<AddonSettings>): void => {
    useStore.getState().setSettings({ addons: { ...useStore.getState().settings.addons, ...patch } })
  }
  const glass = addons.glass
  const setGlass = (patch: Partial<AddonSettings['glass']>): void => {
    const cur = useStore.getState().settings.addons.glass
    set({ glass: { ...cur, ...patch } })
  }
  const adblockReqRef = useRef(0)

  const [adblockState, setAdblockState] = useState<'idle' | 'loading' | 'error'>('idle')
  const [adblockError, setAdblockError] = useState('')
  const [exts, setExts] = useState<ExtensionInfo[]>([])
  const [extError, setExtError] = useState('')
  const [excludeQuery, setExcludeQuery] = useState('')
  const filteredExclude = excludeQuery.trim()
    ? glass.exclude.filter((h) => h.toLowerCase().includes(excludeQuery.trim().toLowerCase()))
    : glass.exclude
  useEffect(() => {
    const load = (): void => void window.masaki.extensions.list().then(setExts)
    load()
    // Поставили из магазина, обновилось, удалили из меню кнопки — список обновится сам.
    return window.masaki.extensions.onChanged(load)
  }, [])

  return (
    <div className="settings addons-page">
      <div className="set-inner">
        <h1>Аддоны</h1>
        <p className="hint">Встроенные моды Masaki и расширения Chrome. Изменения применяются сразу.</p>

        <AddonCard
          icon="layers"
          shape="cookie12"
          title="Прозрачные сайты"
          text="Как моды Zen: фон сайтов становится прозрачным, и сквозь страницу видно матовое стекло и обои Masaki."
          on={glass.enabled}
          onToggle={(enabled) => setGlass({ enabled })}
        >
          <div className="addon-body">
            <div className="set-row">
              <span>
                Фон YouCloud
                <small>Прозрачный — использует настройки стекла и прозрачности ниже. Оригинальный — фигуры и оформление YouCloud.</small>
              </span>
              <div className="seg" role="radiogroup" aria-label="Фон YouCloud">
                {([[true, 'Прозрачный'], [false, 'Оригинальный']] as const).map(([on, label]) => {
                  const checked = !glass.exclude.includes(hostOf(YOUCLOUD_URL)) === on
                  return (
                    <button
                      key={label}
                      role="radio"
                      aria-checked={checked}
                      className={checked ? 'on' : ''}
                      onClick={() => {
                        const hosts = [hostOf(YOUCLOUD_URL), 'localhost:5190']
                        setGlass({ exclude: on ? glass.exclude.filter((h) => !hosts.includes(h)) : [...new Set([...glass.exclude, ...hosts])] })
                      }}
                    >
                      {checked && <Icon name="check" />}
                      {label}
                    </button>
                  )
                })}
              </div>
            </div>
            {glass.enabled && (
              <>
                <div className="set-row">
                  <span>
                    Сила
                    <small>«Сильно» снимает фон и с крупных блоков сайта — так прозрачнее YouTube и подобные</small>
                  </span>
                  <div className="seg" role="radiogroup" aria-label="Сила прозрачности">
                    {(
                      [
                        ['soft', 'Мягко'],
                        ['strong', 'Сильно']
                      ] as const
                    ).map(([v, name]) => (
                      <button
                        key={v}
                        role="radio"
                        aria-checked={glass.strength === v}
                        className={glass.strength === v ? 'on' : ''}
                        onClick={() => setGlass({ strength: v })}
                      >
                        {glass.strength === v && <Icon name="check" />}
                        {name}
                      </button>
                    ))}
                  </div>
                </div>
                <div className="set-row">
                  <span>
                    Прозрачность
                    <small>
                      {glass.match
                        ? 'Под сайтом то же стекло, что у боковой панели, — без подбора на глаз. Светлый сайт в тёмной теме (и наоборот) остаётся на своём цвете, иначе пропадёт текст'
                        : 'Свой цвет сайта под страницей с прозрачностью по ползунку'}
                    </small>
                  </span>
                  <div className="seg" role="radiogroup" aria-label="Режим прозрачности">
                    {(
                      [
                        [true, 'Как у панели'],
                        [false, 'Своя']
                      ] as const
                    ).map(([v, name]) => (
                      <button
                        key={name}
                        role="radio"
                        aria-checked={glass.match === v}
                        className={glass.match === v ? 'on' : ''}
                        onClick={() => setGlass({ match: v })}
                      >
                        {glass.match === v && <Icon name="check" />}
                        {name}
                      </button>
                    ))}
                  </div>
                </div>
                {!glass.match && (
                  <div className="set-row">
                    <span>
                      Прозрачность — {glass.opacity}%
                      <small>Меньше — читаемее светлые сайты, больше — сильнее видно стекло</small>
                    </span>
                    <input
                      type="range"
                      min={20}
                      max={90}
                      step={5}
                      value={glass.opacity}
                      aria-label="Прозрачность сайтов"
                      onChange={(e) => setGlass({ opacity: Number(e.target.value) })}
                    />
                  </div>
                )}
                <div className="set-col">
                  <div className="exc-head">
                    <span className="set-l">
                      Сайты без прозрачности
                      {glass.exclude.length > 0 && <span className="exc-count">{glass.exclude.length}</span>}
                    </span>
                    {glass.exclude.length >= 2 && (
                      <button className="exc-clear" onClick={() => setGlass({ exclude: [] })}>
                        Очистить все
                      </button>
                    )}
                  </div>
                  {glass.exclude.length === 0 ? (
                    <p className="hint">Пока нет. Выключить для сайта — правый клик по странице → «Прозрачность на этом сайте».</p>
                  ) : (
                    <>
                      {glass.exclude.length > 8 && (
                        <div className="exc-search">
                          <Icon name="search" />
                          <input
                            value={excludeQuery}
                            onChange={(e) => setExcludeQuery(e.target.value)}
                            placeholder="Найти сайт в исключениях…"
                            aria-label="Найти сайт без прозрачности"
                          />
                          {excludeQuery && (
                            <button className="ib" aria-label="Сбросить поиск" onClick={() => setExcludeQuery('')}>
                              <Icon name="close" />
                            </button>
                          )}
                        </div>
                      )}
                      <div className="chips-list">
                        {filteredExclude.map((h) => (
                          <span key={h} className="xchip">
                            <span>{h}</span>
                            <button aria-label={`Вернуть прозрачность для ${h}`} onClick={() => setGlass({ exclude: glass.exclude.filter((x) => x !== h) })}>
                              <Icon name="close" />
                            </button>
                          </span>
                        ))}
                        {filteredExclude.length === 0 && <p className="hint">Ничего не найдено.</p>}
                      </div>
                    </>
                  )}
                </div>
              </>
            )}
          </div>
        </AddonCard>

        <AddonCard
          icon="shield"
          shape="clover8"
          title="Блокировщик рекламы"
          text="Фильтры Ghostery: реклама и трекеры. При первом включении скачиваются списки, дальше они хранятся в профиле."
          on={addons.adblock.enabled}
          onToggle={async (enabled) => {
            const req = ++adblockReqRef.current
            if (!enabled) {
              setAdblockState('idle')
              setAdblockError('')
              set({ adblock: { enabled: false } })
              return
            }
            // Включаем через единый путь adblock.set, чтобы не запускать applyAdblock дважды (settings:set + adblock:set).
            setAdblockState('loading')
            setAdblockError('')
            const r = await window.masaki.adblock.set(true).catch((e) => ({ ok: false, error: String(e) }))
            if (req !== adblockReqRef.current) return
            if (r.ok) {
              setAdblockState('idle')
              set({ adblock: { enabled: true } })
            } else {
              setAdblockState('error')
              setAdblockError(r.error ?? 'Неизвестная ошибка')
              set({ adblock: { enabled: false } })
            }
          }}
        >
          {adblockState === 'loading' && <p className="hint addon-body">Скачиваю фильтры…</p>}
          {adblockState === 'error' && <p className="hint addon-body err-text">Не удалось включить: {adblockError}</p>}
        </AddonCard>

        <AddonCard
          icon="music"
          shape="flower6"
          title="Статус в Discord"
          text="Как у Spotify: друзья в Discord видят, что вы слушаете в YouCloud, — трек, исполнителя, обложку и сколько осталось. На паузе статус пропадает."
          on={addons.discord.enabled}
          onToggle={(enabled) => set({ discord: { enabled } })}
        >
          {addons.discord.enabled && (
            <p className="hint addon-body">
              Нужен запущенный Discord на этом компьютере. Статуса не видно — в Discord включите «Настройки →
              Конфиденциальность активности → Показывать текущую активность».
            </p>
          )}
        </AddonCard>

        <AddonCard
          icon="extension"
          shape="flower6"
          title="Расширения Chrome"
          text="Из Chrome Web Store — кнопкой «Установить» на странице расширения, или распакованные из папки. Кнопки расширений — у адреса, под значком пазла."
        >
          <div className="addon-body">
            {exts.length > 0 && (
              <div className="sc-edit">
                {exts.map((x) => (
                  <div key={x.id} className={'sc-item' + (x.enabled ? '' : ' ext-off')}>
                    {x.icon ? (
                      <img className="ext-item-ic" src={x.icon} alt="" draggable={false} />
                    ) : (
                      <span className="ext-item-ic none">
                        <Icon name="extension" />
                      </span>
                    )}
                    <span className="sc-item-t">
                      <b>
                        {x.name}
                        <span className="ext-src">{x.store ? 'Web Store' : 'папка'}</span>
                      </b>
                      <small>
                        {x.description ?? (x.store ? `версия ${x.version}` : `${x.version} · ${x.path}`)}
                        {x.commands?.length ? ` · клавиши: ${x.commands.map((c) => `${c.shortcut}`).join(', ')}` : ''}
                      </small>
                    </span>
                    {x.options && x.enabled && (
                      <button className="ib" aria-label={`Параметры ${x.name}`} title="Параметры" onClick={() => useStore.getState().newTab(x.options)}>
                        <Icon name="settings" />
                      </button>
                    )}
                    <button
                      className="ib"
                      aria-label={`Удалить ${x.name}`}
                      title={x.store ? 'Удалить расширение' : 'Удалить из Masaki (папка останется)'}
                      onClick={async () => {
                        await window.masaki.extensions.remove(x.id)
                        setExts(await window.masaki.extensions.list())
                      }}
                    >
                      <Icon name="delete" />
                    </button>
                    <Toggle
                      label={(x.enabled ? 'Отключить ' : 'Включить ') + x.name}
                      on={x.enabled}
                      onChange={async (on) => {
                        await window.masaki.extensions.setEnabled(x.id, on)
                        setExts(await window.masaki.extensions.list())
                      }}
                    />
                  </div>
                ))}
              </div>
            )}
            <div className="set-row">
              <button className="tonal" onClick={() => useStore.getState().newTab('https://chromewebstore.google.com/')}>
                <Icon name="openInNew" />
                Chrome Web Store
              </button>
              <button
                className="tonal"
                onClick={async () => {
                  setExtError('')
                  const r = await window.masaki.extensions.add()
                  if (!r) return
                  if (!r.ok || !r.ext) return setExtError(r.error ?? 'Не удалось загрузить')
                  const latestExts = useStore.getState().settings.addons.extensions
                  if (!latestExts.includes(r.ext.path)) set({ extensions: [...latestExts, r.ext.path] })
                  setExts(await window.masaki.extensions.list())
                }}
              >
                <Icon name="add" />
                Распакованное…
              </button>
              <button
                className="tonal"
                onClick={async () => {
                  setExtError('')
                  const r = await window.masaki.extensions.addFile()
                  if (!r) return
                  if (!r.ok || !r.ext) return setExtError(r.error ?? 'Не удалось загрузить архив')
                  setExts(await window.masaki.extensions.list())
                }}
              >
                <Icon name="download" />
                Из файла .crx / .zip…
              </button>
              {extError && <span className="hint err-text">{extError}</span>}
            </div>
            <p className="hint">
              Работают расширения из Chrome Web Store (MV3 и MV2): блокировщики рекламы (uBlock Origin Lite, AdGuard),
              тёмные темы (Dark Reader, Stylus), менеджеры юзерскриптов и паролей, кнопки, меню и горячие клавиши.
              Могут не работать лишь расширения, которым нужен вход в аккаунт Chrome Sync или сторонние нативные программы.
            </p>
          </div>
        </AddonCard>
      </div>
    </div>
  )
}
