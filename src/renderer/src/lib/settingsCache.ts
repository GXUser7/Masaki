import type { AiControlState, AppInfo, ChromeProfile, DefaultBrowserState, SitePermission, WebHandler } from '../../../shared/types'

/**
 * Прогресс вкладки настроек (позиция прокрутки и черновики ввода): сохраняется при переходе
 * на другую вкладку и мгновенно восстанавливается при возврате на вкладку настроек.
 */
export interface SettingsTabProgress {
  scrollTop: number
  chromeDir?: string
  chromeWhat?: { bookmarks: boolean; shortcuts: boolean; history: boolean }
  shortcutsDraft?: { title: string; url: string }
  favoritesDraft?: { title: string; url: string; folder?: string }
  favoritesFilter?: string
}

const tabProgress = new Map<string, SettingsTabProgress>()

export function getSettingsProgress(tabId: string): SettingsTabProgress {
  let state = tabProgress.get(tabId)
  if (!state) {
    state = { scrollTop: 0 }
    tabProgress.set(tabId, state)
  }
  return state
}

export function patchSettingsProgress(tabId: string, patch: Partial<SettingsTabProgress>): void {
  const cur = getSettingsProgress(tabId)
  Object.assign(cur, patch)
}

/** Убирает записи закрытых вкладок, чтобы карта прогресса не росла со временем. */
export function pruneSettingsProgress(liveIds: Set<string>): void {
  for (const id of tabProgress.keys()) {
    if (!liveIds.has(id)) tabProgress.delete(id)
  }
}

/**
 * Кэш IPC-данных настроек (stale-while-revalidate): при возврате на вкладку разделы сразу
 * рисуются в своей реальной высоте без мигания «Читаю…» и без сдвига сохранённой прокрутки,
 * а свежесть данных тихо перепроверяется в фоне.
 */
export const settingsDataCache: {
  chromeProfiles: ChromeProfile[] | null
  passwordCount: number | null
  permissions: SitePermission[] | null
  apps: AppInfo[] | null
  handlers: WebHandler[] | null
  defaultBrowser: DefaultBrowserState | null
  aiControl: AiControlState | null
} = {
  chromeProfiles: null,
  passwordCount: null,
  permissions: null,
  apps: null,
  handlers: null,
  defaultBrowser: null,
  aiControl: null
}
