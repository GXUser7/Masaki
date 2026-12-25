import { useLayoutEffect, useMemo, useRef, useState } from 'react'

// Виртуализованная лента по дням для истории и загрузок: рендерит только группы и строки,
// попадающие в окно просмотра (+ запас сверху/снизу), а строки за краем экрана мягко
// появляются при прокрутке. Геометрия точно совпадает с .dlp-group / .dlp-day / .dlp-card / .dlp-row.

export interface FeedGroup<T> {
  key: string | number
  name: string
  meta: string
  items: T[]
}

export interface RowAnim {
  /** Классы состояния появления (dlp-off / dlp-enter-*). */
  cls: string
  /** Задержка каскада (мс) при быстром прыжке прокруткой. */
  delay: number
}

const GROUP_GAP = 22
const DAY_H = 20
const DAY_MB = 8
const DAY_BLOCK = DAY_H + DAY_MB
const CARD_PAD = 6
const ROW_H = 64
const ROW_GAP = 2
const ROW_STEP = ROW_H + ROW_GAP
const OVERSCAN = 360

interface LaidGroup<T> {
  group: FeedGroup<T>
  top: number
  bottom: number
  cardHeight: number
}

function findFirstGroup<T>(laid: LaidGroup<T>[], viewTop: number): number {
  let lo = 0
  let hi = laid.length - 1
  let ans = laid.length
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (laid[mid].bottom >= viewTop) {
      ans = mid
      hi = mid - 1
    } else {
      lo = mid + 1
    }
  }
  return ans
}

function offsetInside(el: HTMLElement, root: HTMLElement): number {
  let top = 0
  let cur: HTMLElement | null = el
  while (cur && cur !== root) {
    top += cur.offsetTop
    cur = cur.offsetParent as HTMLElement | null
  }
  if (cur === root) return top
  return el.getBoundingClientRect().top - root.getBoundingClientRect().top + root.scrollTop
}

function sameGroupStructure<T>(a: FeedGroup<T>[], b: FeedGroup<T>[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    if (a[i].key !== b[i].key || a[i].items.length !== b[i].items.length) return false
  }
  return true
}

export function VirtualDayFeed<T>({
  scrollRef,
  groups,
  itemKey,
  renderRow
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  groups: FeedGroup<T>[]
  itemKey: (item: T, index: number) => string | number
  renderRow: (item: T, index: number, anim: RowAnim) => React.ReactNode
}): React.JSX.Element | null {
  const feedRef = useRef<HTMLDivElement>(null)
  const [view, setView] = useState({ scrollTop: 0, vh: 0, feedTop: 0 })
  const viewRef = useRef(view)
  viewRef.current = view

  // Какие ключи уже были в видимой области (visTop..visBottom) в прошлом коммите и какие сейчас доигрывают входную анимацию.
  const visibleKeysRef = useRef<Set<string | number>>(new Set())
  const enteredAnimRef = useRef<Map<string | number, { dir: 'down' | 'up'; delay: number; until: number }>>(new Map())
  const renderedMetaRef = useRef<Map<number, { groupKey: string | number; rowKeys: (string | number)[] }>>(new Map())

  const prevGroupsRef = useRef(groups)
  const prevScrollTopRef = useRef(0)
  const scrollingRef = useRef<{ active: boolean; dir: 'down' | 'up' }>({ active: false, dir: 'down' })
  const measureRef = useRef<() => void>(() => {})
  const attachedScrollRef = useRef<HTMLDivElement | null>(null)
  const [scrollTick, setScrollTick] = useState(0)

  const layout = useMemo(() => {
    const laid: LaidGroup<T>[] = []
    let y = 0
    for (const group of groups) {
      const n = group.items.length
      if (!n) continue
      const cardHeight = 12 + n * ROW_H + (n - 1) * ROW_GAP
      const height = DAY_BLOCK + cardHeight
      laid.push({ group, top: y, bottom: y + height, cardHeight })
      y += height + GROUP_GAP
    }
    return { laid, totalHeight: Math.max(0, y - GROUP_GAP) }
  }, [groups])

  useLayoutEffect(() => {
    // На первом коммите child useLayoutEffect бежит раньше, чем родитель повесит ref={scrollRef},
    // поэтому при необходимости находим прокручиваемый контейнер через ближайший .dlp от feedRef.
    const scrollEl = scrollRef.current ?? (feedRef.current?.closest('.dlp') as HTMLDivElement | null)
    if (!scrollEl) return
    attachedScrollRef.current = scrollEl

    const measure = (): void => {
      const feedEl = feedRef.current
      if (!feedEl) return
      const nextTop = scrollEl.scrollTop
      const nextVh = scrollEl.clientHeight
      const nextFeedTop = offsetInside(feedEl, scrollEl)
      const prev = viewRef.current
      if (nextTop !== prev.scrollTop || nextVh !== prev.vh || nextFeedTop !== prev.feedTop) {
        setView({ scrollTop: nextTop, vh: nextVh, feedTop: nextFeedTop })
      }
    }
    measureRef.current = measure
    prevScrollTopRef.current = scrollEl.scrollTop
    measure()

    let raf = 0
    let idle = 0
    const onScroll = (): void => {
      const nowTop = scrollEl.scrollTop
      const delta = nowTop - prevScrollTopRef.current
      if (Math.abs(delta) >= 0.5) {
        scrollingRef.current = { active: true, dir: delta > 0 ? 'down' : 'up' }
        prevScrollTopRef.current = nowTop
        window.clearTimeout(idle)
        idle = window.setTimeout(() => {
          scrollingRef.current.active = false
        }, 160)
      }
      if (raf) return
      raf = window.requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    const ro = new ResizeObserver(measure)
    ro.observe(scrollEl)
    if (feedRef.current?.parentElement) ro.observe(feedRef.current.parentElement)

    return () => {
      attachedScrollRef.current = null
      scrollEl.removeEventListener('scroll', onScroll)
      ro.disconnect()
      if (raf) window.cancelAnimationFrame(raf)
      window.clearTimeout(idle)
    }
  }, [scrollRef, scrollTick])

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    if (scrollEl && attachedScrollRef.current !== scrollEl) {
      setScrollTick((n) => n + 1)
    }
    if (!sameGroupStructure(prevGroupsRef.current, groups)) {
      scrollingRef.current.active = false
      if (scrollEl) prevScrollTopRef.current = scrollEl.scrollTop
    }
    prevGroupsRef.current = groups
    measureRef.current()
  }, [scrollRef, groups])

  // Ограничиваем scrollTop снизу новой длиной списка, чтобы при фильтрации кадр не пустовал.
  const maxTop = view.vh > 0 ? Math.max(0, view.feedTop + layout.totalHeight - view.vh) : view.scrollTop
  const effScrollTop = Math.min(view.scrollTop, maxTop)
  const measured = view.vh > 0
  const visTop = effScrollTop - view.feedTop
  const visBottom = visTop + (measured ? view.vh : 900)
  const rangeTop = visTop - OVERSCAN
  const rangeBottom = visBottom + OVERSCAN

  const nextVisible = new Set<string | number>()
  const nextEntered = new Map<string | number, { dir: 'down' | 'up'; delay: number; until: number }>()
  const nextRenderedMeta = new Map<number, { groupKey: string | number; rowKeys: (string | number)[] }>()
  const prevVisible = visibleKeysRef.current
  const prevEntered = enteredAnimRef.current
  const sameStructure = sameGroupStructure(prevGroupsRef.current, groups)
  const scrollActive = sameStructure && scrollingRef.current.active
  const scrollDir = scrollingRef.current.dir
  const now = performance.now()

  let enterBatch = 0
  const classify = (key: string | number, top: number, bottom: number, isRow: boolean): RowAnim => {
    const inView = !measured || (bottom > visTop && top < visBottom)
    if (!inView) {
      return { cls: bottom <= visTop ? 'dlp-off dlp-off-top' : 'dlp-off dlp-off-bot', delay: 0 }
    }
    nextVisible.add(key)
    if (prevVisible.has(key)) {
      const kept = prevEntered.get(key)
      if (kept && kept.until > now) {
        nextEntered.set(key, kept)
        return { cls: kept.dir === 'down' ? 'dlp-enter-down' : 'dlp-enter-up', delay: kept.delay }
      }
      return { cls: '', delay: 0 }
    }
    if (scrollActive) {
      const delay = isRow ? Math.min(enterBatch++ * 14, 64) : 0
      nextEntered.set(key, { dir: scrollDir, delay, until: now + 260 + delay })
      return { cls: scrollDir === 'down' ? 'dlp-enter-down' : 'dlp-enter-up', delay }
    }
    return { cls: '', delay: 0 }
  }

  const rendered: React.JSX.Element[] = []
  if (layout.laid.length > 0) {
    const startGroup = findFirstGroup(layout.laid, rangeTop)
    for (let gi = startGroup; gi < layout.laid.length; gi++) {
      const lg = layout.laid[gi]
      if (lg.top > rangeBottom) break
      const { group, top, cardHeight } = lg
      const cardRowsTop = top + DAY_BLOCK + CARD_PAD
      const startIdx = Math.max(0, Math.floor((rangeTop - cardRowsTop) / ROW_STEP))
      const endIdx = Math.min(group.items.length, Math.ceil((rangeBottom - cardRowsTop) / ROW_STEP))
      const dayAnim = classify(`day:${group.key}`, top, top + DAY_H, false)
      const hasRows = endIdx > startIdx
      const cardPadTop = CARD_PAD + (hasRows ? startIdx * ROW_STEP : 0)

      const rows: React.ReactNode[] = []
      const rowKeys: (string | number)[] = []
      for (let i = startIdx; i < endIdx; i++) {
        const item = group.items[i]
        const key = itemKey(item, i)
        const rTop = cardRowsTop + i * ROW_STEP
        rowKeys.push(key)
        rows.push(renderRow(item, i, classify(key, rTop, rTop + ROW_H, true)))
      }
      nextRenderedMeta.set(gi, { groupKey: group.key, rowKeys })

      rendered.push(
        <div key={group.key} data-gi={gi} className="dlp-group" style={{ top }}>
          <div className={'dlp-day' + (dayAnim.cls ? ' ' + dayAnim.cls : '')}>
            <b>{group.name}</b>
            <span>{group.meta}</span>
          </div>
          <div className="dlp-card" style={{ height: cardHeight, paddingTop: cardPadTop }}>
            {rows}
          </div>
        </div>
      )
    }
  }

  useLayoutEffect(() => {
    visibleKeysRef.current = nextVisible
    enteredAnimRef.current = nextEntered
    renderedMetaRef.current = nextRenderedMeta
  })

  const onAnimationEnd = (e: React.AnimationEvent<HTMLDivElement>): void => {
    if (e.animationName !== 'dlp-in-down' && e.animationName !== 'dlp-in-up') return
    const target = e.target
    if (!(target instanceof HTMLElement)) return
    target.classList.remove('dlp-enter-down', 'dlp-enter-up')
    const groupEl = target.closest<HTMLElement>('.dlp-group')
    const giAttr = groupEl?.dataset.gi
    if (giAttr == null) return
    const meta = renderedMetaRef.current.get(Number(giAttr))
    if (!meta) return
    if (target.classList.contains('dlp-day')) {
      enteredAnimRef.current.delete(`day:${meta.groupKey}`)
    } else if (target.parentElement?.classList.contains('dlp-card')) {
      const idx = Array.prototype.indexOf.call(target.parentElement.children, target)
      if (idx >= 0 && idx < meta.rowKeys.length) enteredAnimRef.current.delete(meta.rowKeys[idx])
    }
  }

  if (!layout.laid.length) return null
  return (
    <div ref={feedRef} className="dlp-feed" style={{ height: layout.totalHeight }} onAnimationEnd={onAnimationEnd}>
      {rendered}
    </div>
  )
}

/**
 * Плоский виртуализованный список фиксированной высоты (для длинных разделов настроек —
 * избранного, ярлыков, разрешений, приложений). Использует тот же движок окна просмотра и
 * мягкого появления при прокрутке, что и VirtualDayFeed в истории и загрузках.
 */
export function VirtualList<T>({
  scrollRef,
  items,
  rowHeight,
  rowGap = 6,
  itemKey,
  renderRow,
  className,
  alwaysRenderIndex,
  boxRef,
  boxProps
}: {
  scrollRef: React.RefObject<HTMLDivElement | null>
  items: T[]
  rowHeight: number
  rowGap?: number
  itemKey: (item: T, index: number) => string | number
  renderRow: (item: T, index: number, anim: RowAnim, top: number) => React.ReactNode
  className?: string
  alwaysRenderIndex?: number | null
  boxRef?: React.RefObject<HTMLDivElement | null>
  boxProps?: React.HTMLAttributes<HTMLDivElement>
}): React.JSX.Element | null {
  const localRef = useRef<HTMLDivElement>(null)
  const listRef = boxRef ?? localRef
  const [view, setView] = useState({ scrollTop: 0, vh: 0, listTop: 0 })
  const viewRef = useRef(view)
  viewRef.current = view

  const visibleKeysRef = useRef<Set<string | number>>(new Set())
  const enteredAnimRef = useRef<Map<string | number, { dir: 'down' | 'up'; delay: number; until: number }>>(new Map())
  const renderedKeysRef = useRef<(string | number)[]>([])
  const prevLenRef = useRef(items.length)
  const prevScrollTopRef = useRef(0)
  const scrollingRef = useRef<{ active: boolean; dir: 'down' | 'up' }>({ active: false, dir: 'down' })
  const measureRef = useRef<() => void>(() => {})
  const attachedScrollRef = useRef<HTMLDivElement | null>(null)
  const [scrollTick, setScrollTick] = useState(0)

  const step = rowHeight + rowGap
  const totalHeight = items.length > 0 ? items.length * rowHeight + (items.length - 1) * rowGap : 0

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current ?? (listRef.current?.closest('.settings') as HTMLDivElement | null)
    if (!scrollEl) return
    attachedScrollRef.current = scrollEl

    const measure = (): void => {
      const el = listRef.current
      if (!el) return
      const nextTop = scrollEl.scrollTop
      const nextVh = scrollEl.clientHeight
      const nextListTop = offsetInside(el, scrollEl)
      const prev = viewRef.current
      if (nextTop !== prev.scrollTop || nextVh !== prev.vh || nextListTop !== prev.listTop) {
        setView({ scrollTop: nextTop, vh: nextVh, listTop: nextListTop })
      }
    }
    measureRef.current = measure
    prevScrollTopRef.current = scrollEl.scrollTop
    measure()

    let raf = 0
    let idle = 0
    const onScroll = (): void => {
      const nowTop = scrollEl.scrollTop
      const restoring = scrollEl.dataset.restoring === '1'
      if (restoring) {
        scrollingRef.current.active = false
        prevScrollTopRef.current = nowTop
      } else {
        const delta = nowTop - prevScrollTopRef.current
        if (Math.abs(delta) >= 0.5) {
          scrollingRef.current = { active: true, dir: delta > 0 ? 'down' : 'up' }
          prevScrollTopRef.current = nowTop
          window.clearTimeout(idle)
          idle = window.setTimeout(() => {
            scrollingRef.current.active = false
          }, 160)
        }
      }
      if (raf) return
      raf = window.requestAnimationFrame(() => {
        raf = 0
        measure()
      })
    }

    const onRestore = (): void => {
      scrollingRef.current.active = false
      prevScrollTopRef.current = scrollEl.scrollTop
      measure()
    }

    scrollEl.addEventListener('scroll', onScroll, { passive: true })
    scrollEl.addEventListener('masaki:scroll-restore', onRestore)
    const ro = new ResizeObserver(measure)
    ro.observe(scrollEl)
    // Соседние разделы выше по странице могут менять высоту (например, после загрузки IPC) — следим за обёрткой.
    if (scrollEl.firstElementChild) ro.observe(scrollEl.firstElementChild)

    return () => {
      attachedScrollRef.current = null
      scrollEl.removeEventListener('scroll', onScroll)
      scrollEl.removeEventListener('masaki:scroll-restore', onRestore)
      ro.disconnect()
      if (raf) window.cancelAnimationFrame(raf)
      window.clearTimeout(idle)
    }
  }, [scrollRef, listRef, scrollTick])

  useLayoutEffect(() => {
    const scrollEl = scrollRef.current
    if (scrollEl && attachedScrollRef.current !== scrollEl) setScrollTick((n) => n + 1)
    if (prevLenRef.current !== items.length) {
      scrollingRef.current.active = false
      if (scrollEl) prevScrollTopRef.current = scrollEl.scrollTop
      prevLenRef.current = items.length
    }
    measureRef.current()
  }, [scrollRef, items.length])

  const measured = view.vh > 0
  const visTop = view.scrollTop - view.listTop
  const visBottom = visTop + (measured ? view.vh : 900)
  const rangeTop = visTop - OVERSCAN
  const rangeBottom = visBottom + OVERSCAN

  const startIdx = items.length > 0 ? Math.max(0, Math.floor(rangeTop / step)) : 0
  const endIdx = items.length > 0 ? Math.min(items.length, Math.ceil((rangeBottom + rowGap) / step)) : 0

  const nextVisible = new Set<string | number>()
  const nextEntered = new Map<string | number, { dir: 'down' | 'up'; delay: number; until: number }>()
  const prevVisible = visibleKeysRef.current
  const prevEntered = enteredAnimRef.current
  const scrollActive = scrollingRef.current.active && scrollRef.current?.dataset.restoring !== '1'
  const scrollDir = scrollingRef.current.dir
  const now = performance.now()

  let enterBatch = 0
  const classify = (key: string | number, top: number): RowAnim => {
    const bottom = top + rowHeight
    const inView = !measured || (bottom > visTop && top < visBottom)
    if (!inView) {
      return { cls: bottom <= visTop ? 'dlp-off dlp-off-top' : 'dlp-off dlp-off-bot', delay: 0 }
    }
    nextVisible.add(key)
    if (prevVisible.has(key)) {
      const kept = prevEntered.get(key)
      if (kept && kept.until > now) {
        nextEntered.set(key, kept)
        return { cls: kept.dir === 'down' ? 'dlp-enter-down' : 'dlp-enter-up', delay: kept.delay }
      }
      return { cls: '', delay: 0 }
    }
    if (scrollActive) {
      const delay = Math.min(enterBatch++ * 14, 64)
      nextEntered.set(key, { dir: scrollDir, delay, until: now + 260 + delay })
      return { cls: scrollDir === 'down' ? 'dlp-enter-down' : 'dlp-enter-up', delay }
    }
    return { cls: '', delay: 0 }
  }

  const indices: number[] = []
  if (alwaysRenderIndex != null && alwaysRenderIndex >= 0 && alwaysRenderIndex < items.length && alwaysRenderIndex < startIdx) {
    indices.push(alwaysRenderIndex)
  }
  for (let i = startIdx; i < endIdx; i++) indices.push(i)
  if (alwaysRenderIndex != null && alwaysRenderIndex >= 0 && alwaysRenderIndex < items.length && alwaysRenderIndex >= endIdx) {
    indices.push(alwaysRenderIndex)
  }

  const rendered: React.ReactNode[] = []
  const nextRenderedKeys: (string | number)[] = []
  for (const i of indices) {
    const item = items[i]
    const key = itemKey(item, i)
    const top = i * step
    nextRenderedKeys.push(key)
    rendered.push(renderRow(item, i, classify(key, top), top))
  }

  useLayoutEffect(() => {
    visibleKeysRef.current = nextVisible
    enteredAnimRef.current = nextEntered
    renderedKeysRef.current = nextRenderedKeys
  })

  const onAnimationEnd = (e: React.AnimationEvent<HTMLDivElement>): void => {
    boxProps?.onAnimationEnd?.(e)
    if (e.animationName !== 'dlp-in-down' && e.animationName !== 'dlp-in-up') return
    const target = e.target
    if (!(target instanceof HTMLElement)) return
    target.classList.remove('dlp-enter-down', 'dlp-enter-up')
    const list = listRef.current
    if (list && target.parentElement === list) {
      const idx = Array.prototype.indexOf.call(list.children, target)
      const key = renderedKeysRef.current[idx]
      if (key !== undefined) enteredAnimRef.current.delete(key)
    }
  }

  if (!items.length) return null
  return (
    <div
      ref={listRef}
      {...boxProps}
      onAnimationEnd={onAnimationEnd}
      className={'sc-vlist' + (className ? ' ' + className : '')}
      style={{ ...boxProps?.style, height: totalHeight }}
    >
      {rendered}
    </div>
  )
}
