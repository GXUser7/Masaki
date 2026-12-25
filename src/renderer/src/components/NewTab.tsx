import { useEffect, useState } from 'react'
import { aiButton } from '../actions'
import { useStore } from '../store'
import { Clock } from './Clock'
import { Icon } from './Icon'
import { ShapeTile } from './parts'
import { openTileMenu } from '../menus'
import { moveTiles, tileKeys, useReorder } from '../lib/reorder'

function useDateLabel(): string {
  const [d, setD] = useState(() => new Date())
  useEffect(() => {
    let timer = 0
    const schedule = (): void => {
      const now = new Date()
      const nextMidnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 0, 0, 1)
      const delay = Math.max(1000, nextMidnight.getTime() - now.getTime())
      timer = window.setTimeout(() => {
        setD(new Date())
        schedule()
      }, delay)
    }
    schedule()
    const onVis = (): void => {
      if (document.hidden) return
      const now = new Date()
      setD((prev) =>
        prev.getDate() !== now.getDate() || prev.getMonth() !== now.getMonth() || prev.getFullYear() !== now.getFullYear()
          ? now
          : prev
      )
    }
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [])
  const s = d.toLocaleDateString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short' })
  return s.charAt(0).toUpperCase() + s.slice(1)
}

export function NewTab(): React.JSX.Element {
  // Как в Chrome: на новой вкладке можно сразу печатать — первая буква открывает палитру.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.key.length !== 1) return
      const st = useStore.getState()
      if (
        st.palette.open ||
        st.menu ||
        st.popover ||
        st.glance ||
        st.printTarget ||
        st.siteInfo ||
        st.snap ||
        st.jsDialogs.length > 0 ||
        st.pkPrompts.length > 0 ||
        st.authAsks.length > 0 ||
        st.displayAsks.length > 0 ||
        st.deviceAsks.length > 0
      ) {
        return
      }
      const el = document.activeElement as HTMLElement | null
      if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement || el?.isContentEditable) return
      if (e.key === ' ' && el?.closest('button, a, [role="button"], [role="radio"], [role="switch"], select, summary')) return
      e.preventDefault()
      st.openPalette(false, 'current', e.key)
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  const clock = useStore((s) => s.settings.clock)
  const shortcuts = useStore((s) => s.settings.shortcuts)
  const themed = useStore((s) => s.settings.scThemed)
  const date = useDateLabel()
  const s = useStore.getState
  const rd = useReorder(tileKeys(shortcuts), (from, to) => s().setSettings({ shortcuts: moveTiles(s().settings.shortcuts, from, to) }))
  const compact = clock.size === 'small'

  return (
    <div className={'ntp' + (compact ? ' small' : '')}>
      <div className="ntp-clock">
        {clock.style !== 'summary' && <div className="pdate">{date}</div>}
        <Clock cfg={clock} compact={compact} />
      </div>
      <div className="search">
        <button className="fakebox" title="Поиск или адрес · Ctrl+K" onClick={() => s().openPalette(false)}>
          <Icon name="search" />
          <span className="fb-t">Поиск в Google или адрес сайта</span>
        </button>
        <button className="chip halo" title="Спросить AI Mode" onClick={aiButton}>
          <Icon name="sparkle" />
          AI Mode
        </button>
      </div>
      {window.masaki.incognito && (
        <div className="glass ntp-incog">
          <Icon name="incognito" />
          <span>
            <b>Вы в режиме инкогнито</b>
            <small>
              Masaki не запомнит историю, вкладки и данные форм, а куки и входы на сайты удалит, когда вы закроете это окно.
              Скачанные файлы останутся в папке «Загрузки». Сайты, провайдер и работодатель по-прежнему видят, что вы делаете.
            </small>
          </span>
        </div>
      )}
      <div ref={rd.box} className={'shortcuts' + (rd.dragging !== null ? ' rd-on' : '')} {...rd.boxProps}>
        {shortcuts.map((sc, i) => {
          const drag = rd.item(i, sc.url)
          return (
            <button
              key={drag['data-rk']}
              {...drag}
              className={'sc' + (rd.dragging === i ? ' rd-drag' : '')}
              title={sc.url}
              onClick={() => s().navigate(sc.url, { raw: true })}
              onContextMenu={(e) => {
                e.preventDefault()
                openTileMenu(e.clientX, e.clientY, 'shortcuts', i)
              }}
            >
              <span className="sc-shape">
                <ShapeTile item={sc} index={i} themed={themed} />
              </span>
              <span className="sc-l">{sc.title}</span>
            </button>
          )
        })}
        <button className="sc" onClick={() => s().openSettings()}>
          <span className="sc-shape add">
            <Icon name="add" />
          </span>
          <span className="sc-l">Изменить</span>
        </button>
      </div>
    </div>
  )
}
