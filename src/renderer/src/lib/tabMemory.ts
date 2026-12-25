import { useStore, wv, type Tab } from '../store'

const BACKOFF_STEPS_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000]
const failBackoff = new Map<string, { count: number; until: number; lastActive: number | undefined; url: string }>()

const visible = (id: string): boolean => {
  const s = useStore.getState()
  if (s.powerMode === 'tray') return false
  return (
    id === s.activeId ||
    !!(s.split && (s.split.a === s.activeId || s.split.b === s.activeId) && (s.split.a === id || s.split.b === id))
  )
}

function isTabProtected(tab: Tab, s: ReturnType<typeof useStore.getState>): boolean {
  if (tab.kind !== 'web' || tab.sleeping || tab.loading || tab.audible || tab.media?.playing || tab.pausedByUs) return true
  let wcId: number | undefined
  try {
    wcId = wv(tab.id)?.getWebContentsId()
  } catch {
    return true
  }
  if (wcId == null) return true
  return (
    s.permissions.some((p) => p.wcId === wcId) ||
    s.pkPrompts.some((p) => p.wcId === wcId) ||
    s.jsDialogs.some((p) => p.wcId === wcId)
  )
}

/**
 * Выгружает неактивные (или, при force + includeActive в трее, все безопасные) вкладки из RAM/VRAM:
 * сохраняет историю навигации и прокрутку в главном процессе, затем удаляет сам webview.
 * Музыка, звонки, загрузки, диалоги и формы с несохранённым вводом защищены и остаются живыми.
 */
export async function sleepInactiveTabs(
  now = Date.now(),
  opts?: { force?: boolean; includeActive?: boolean }
): Promise<number> {
  const force = !!opts?.force
  const includeActive = !!opts?.includeActive
  const s0 = useStore.getState()

  if (!force && (s0.powerMode === 'tray' || s0.settings.sleepAfter <= 0)) return 0

  // Чистим backoff для уже закрытых вкладок.
  if (failBackoff.size > 0) {
    const liveIds = new Set(s0.tabs.map((t) => t.id))
    for (const id of failBackoff.keys()) {
      if (!liveIds.has(id)) failBackoff.delete(id)
    }
  }

  const saver = s0.settings.memorySaver ?? 'balanced'
  const effectiveTimeoutMs =
    saver === 'aggressive'
      ? Math.min(s0.settings.sleepAfter, 3) * 60_000
      : s0.settings.sleepAfter * 60_000

  // Ограничение одновременно живых фоновых вкладок (не срабатывает, если sleepAfter === 0).
  const bgCap = saver === 'aggressive' ? 3 : saver === 'balanced' ? 6 : Infinity
  const capGraceMs = saver === 'aggressive' ? 20_000 : 60_000

  const overCapIds = new Set<string>()
  if (!force && Number.isFinite(bgCap)) {
    const liveBg = s0.tabs
      .filter((t) => t.kind === 'web' && !t.sleeping && !visible(t.id))
      .sort((a, b) => (b.lastActive ?? 0) - (a.lastActive ?? 0))
    for (let i = bgCap; i < liveBg.length; i++) {
      const t = liveBg[i]
      if (now - (t.lastActive ?? now) >= capGraceMs) overCapIds.add(t.id)
    }
  }

  const eligible = (tab: Tab): boolean => {
    const s = useStore.getState()
    if (isTabProtected(tab, s)) return false
    if (!includeActive && visible(tab.id)) return false
    if (includeActive && force && s.powerMode !== 'tray') return false
    if (force) return true
    if (s.settings.sleepAfter <= 0) return false
    const fb = failBackoff.get(tab.id)
    if (fb) {
      if (fb.lastActive !== tab.lastActive || fb.url !== tab.url) {
        failBackoff.delete(tab.id)
      } else if (now < fb.until) {
        return false
      }
    }
    const idleMs = now - (tab.lastActive ?? now)
    return idleMs >= effectiveTimeoutMs || overCapIds.has(tab.id)
  }

  const candidates = s0.tabs
    .filter((tab) => eligible(tab))
    .map((tab) => ({ tab, el: wv(tab.id) }))
    .filter((x): x is { tab: Tab; el: Electron.WebviewTag } => x.el !== null)

  if (!candidates.length) {
    if (force) {
      useStore.setState({ thumbs: {} })
      if (useStore.getState().powerMode === 'tray') window.masaki.memory.clearUiCache()
    }
    return 0
  }

  const results = await Promise.all(
    candidates.map(async ({ tab, el }) => {
      let wcId: number
      try {
        wcId = el.getWebContentsId()
      } catch {
        return null
      }
      const key = await window.masaki.tabMemory.save(wcId).catch(() => null)
      if (!key) {
        if (!force) {
          const prev = failBackoff.get(tab.id)
          const count = prev && prev.lastActive === tab.lastActive && prev.url === tab.url ? prev.count + 1 : 0
          const delay = BACKOFF_STEPS_MS[Math.min(count, BACKOFF_STEPS_MS.length - 1)]
          failBackoff.set(tab.id, { count, until: Date.now() + delay, lastActive: tab.lastActive, url: tab.url })
        }
        return null
      }
      failBackoff.delete(tab.id)
      return { tab, el, key }
    })
  )

  const patches = new Map<string, { resumeKey: string; initialUrl: string }>()
  for (const r of results) {
    if (!r) continue
    const current = useStore.getState().tabs.find((t) => t.id === r.tab.id)
    // Пока главный процесс читал состояние, вкладку могли выбрать, вернуть из трея, закрыть или перевести на другой адрес.
    if (!current || !eligible(current) || current.url !== r.tab.url || wv(r.tab.id) !== r.el) {
      window.masaki.tabMemory.forget(r.key)
      continue
    }
    patches.set(r.tab.id, { resumeKey: r.key, initialUrl: current.url })
  }

  if (patches.size > 0) {
    useStore.setState((st) => ({
      tabs: st.tabs.map((t) => {
        const p = patches.get(t.id)
        if (!p) return t
        return {
          ...t,
          sleeping: true,
          resumeKey: p.resumeKey,
          initialUrl: p.initialUrl,
          loading: false,
          audible: false,
          media: undefined,
          pausedByUs: false,
          glassBg: undefined
        }
      })
    }))
  }

  if (patches.size > 0 || force) {
    if (force) useStore.setState({ thumbs: {} })
    if (useStore.getState().powerMode === 'tray') window.masaki.memory.clearUiCache()
  }
  return patches.size
}

export function startTabMemory(): () => void {
  let checking = false
  const timer = window.setInterval(() => {
    if (checking || useStore.getState().powerMode === 'tray') return
    checking = true
    void sleepInactiveTabs().finally(() => {
      checking = false
    })
  }, 30_000)
  return () => window.clearInterval(timer)
}
