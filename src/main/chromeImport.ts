// Перенос из Chrome: закладки, ярлыки новой вкладки и история.
// Только то, что Chrome хранит открыто. Пароли и куки Chrome шифрует для себя одного —
// их не трогаем: войти на сайты в Masaki нужно самому (вход в Google сохраняется).

import fs from 'fs'
import os from 'os'
import path from 'path'
import { DatabaseSync } from 'node:sqlite'
import type { ChromeProfile, HistoryEntry, Shortcut } from '../shared/types'

// MASAKI_CHROME_DIR — тестовая папка вместо настоящего Chrome (scripts/import-test.mjs).
const root = (): string =>
  process.env.MASAKI_CHROME_DIR ??
  (process.platform === 'darwin'
    ? path.join(os.homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
    : process.platform === 'win32'
      ? path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'User Data')
      : path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), '.config'), 'google-chrome'))
const web = (url: unknown): url is string => typeof url === 'string' && /^https?:\/\//i.test(url)

/** Проверка, что dir — ровно один безопасный сегмент внутри папки Chrome (без ../ и разделителей). */
export function safeChromeProfileDir(dir: string): string | null {
  if (typeof dir !== 'string' || !dir || dir === '.' || dir === '..' || /[\\/\0]/.test(dir)) return null
  const base = path.resolve(root())
  const target = path.resolve(base, dir)
  const rel = path.relative(base, target)
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || /[\\/]/.test(rel)) return null
  return target
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return null
  }
}

async function readJsonAsync(file: string): Promise<unknown> {
  try {
    return JSON.parse(await fs.promises.readFile(file, 'utf8'))
  } catch {
    return null
  }
}

async function existsAsync(file: string): Promise<boolean> {
  try {
    await fs.promises.access(file)
    return true
  } catch {
    return false
  }
}

interface BookmarkNode {
  type?: string
  name?: string
  url?: string
  children?: BookmarkNode[]
}

function extractBookmarks(data: { roots?: Record<string, BookmarkNode> } | null): Shortcut[] {
  const out: Shortcut[] = []
  const seen = new Set<string>()
  // Папка закладок сохраняется: у Chrome это «Панель закладок» и «Другие закладки» с подпапками.
  const walk = (node: BookmarkNode | undefined, folder: string | undefined): void => {
    for (const ch of node?.children ?? []) {
      if (ch.type === 'url') {
        if (web(ch.url) && !seen.has(ch.url)) {
          seen.add(ch.url)
          out.push(folder ? { title: ch.name?.trim() || ch.url, url: ch.url, folder } : { title: ch.name?.trim() || ch.url, url: ch.url })
        }
      } else walk(ch, folder ?? (ch.name?.trim() || undefined))
    }
  }
  for (const key of ['bookmark_bar', 'other', 'synced']) walk(data?.roots?.[key], undefined)
  return out
}

function extractShortcuts(prefs: { custom_links?: { list?: { title?: string; url?: string }[] } } | null): Shortcut[] {
  return (prefs?.custom_links?.list ?? []).filter((l) => web(l.url)).map((l) => ({ title: l.title?.trim() || l.url!, url: l.url! }))
}

/** Все закладки по порядку: панель закладок, «Другие», с телефона. Папки раскрываются. */
export function chromeBookmarks(dir: string): Shortcut[] {
  const profileDir = safeChromeProfileDir(dir)
  if (!profileDir) return []
  const data = readJson(path.join(profileDir, 'Bookmarks')) as { roots?: Record<string, BookmarkNode> } | null
  return extractBookmarks(data)
}

/** Ярлыки, которые пользователь сам добавил на новую вкладку Chrome. */
export function chromeShortcuts(dir: string): Shortcut[] {
  const profileDir = safeChromeProfileDir(dir)
  if (!profileDir) return []
  const prefs = readJson(path.join(profileDir, 'Preferences')) as { custom_links?: { list?: { title?: string; url?: string }[] } } | null
  return extractShortcuts(prefs)
}

/** Профили Chrome с тем, что из них можно перенести (асинхронно, без блокировки главного процесса). */
export async function chromeProfiles(): Promise<ChromeProfile[]> {
  const base = root()
  const state = (await readJsonAsync(path.join(base, 'Local State'))) as { profile?: { info_cache?: Record<string, { name?: string }> } } | null
  let dirs = Object.keys(state?.profile?.info_cache ?? {})
  if (dirs.length === 0) {
    try {
      dirs = (await fs.promises.readdir(base)).filter((d) => d === 'Default' || /^Profile \d+$/.test(d))
    } catch {
      return [] // Chrome не установлен
    }
  }
  const results = await Promise.all(
    dirs.map(async (dir): Promise<ChromeProfile | null> => {
      const profileDir = safeChromeProfileDir(dir)
      if (!profileDir || !(await existsAsync(profileDir))) return null
      const [bmData, prefData, hasHistory] = await Promise.all([
        readJsonAsync(path.join(profileDir, 'Bookmarks')) as Promise<{ roots?: Record<string, BookmarkNode> } | null>,
        readJsonAsync(path.join(profileDir, 'Preferences')) as Promise<{ custom_links?: { list?: { title?: string; url?: string }[] } } | null>,
        existsAsync(path.join(profileDir, 'History'))
      ])
      return {
        dir,
        name: state?.profile?.info_cache?.[dir]?.name || dir,
        bookmarks: extractBookmarks(bmData).length,
        shortcuts: extractShortcuts(prefData).length,
        history: hasHistory
      }
    })
  )
  return results.filter((x): x is ChromeProfile => x !== null)
}

/**
 * Последние посещённые страницы. Chrome держит базу открытой в WAL-режиме, поэтому асинхронно копируем
 * History вместе с -wal/-shm во временную папку и открываем временную копию для чтения-записи (чтобы SQLite
 * корректно накатил WAL). Бросает понятную ошибку, если Chrome не даёт скопировать файл.
 */
export async function chromeHistory(dir: string, limit: number): Promise<HistoryEntry[]> {
  const profileDir = safeChromeProfileDir(dir)
  if (!profileDir) throw new Error('Некорректный профиль Chrome')
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'masaki-chrome-history-'))
  const tmpHistory = path.join(tmpDir, 'History')
  try {
    try {
      await fs.promises.copyFile(path.join(profileDir, 'History'), tmpHistory)
    } catch {
      throw new Error('Chrome не отдаёт историю — закройте его и попробуйте ещё раз')
    }
    for (const suffix of ['-wal', '-shm']) {
      await fs.promises.copyFile(path.join(profileDir, 'History' + suffix), tmpHistory + suffix).catch(() => undefined)
    }
    const db = new DatabaseSync(tmpHistory)
    try {
      const rows = db
        // Время в Chrome — микросекунды от 1601 года; переводим в миллисекунды Unix прямо в SQL,
        // потому что сырое значение не помещается в обычное число JavaScript.
        .prepare(
          'SELECT url, title, last_visit_time / 1000 - 11644473600000 AS t FROM urls WHERE hidden = 0 AND last_visit_time > 0 ORDER BY last_visit_time DESC LIMIT ?'
        )
        .all(limit * 2) as { url: string; title: string | null; t: number }[]
      return rows
        .filter((r) => web(r.url))
        .slice(0, limit)
        .map((r) => ({ url: r.url, title: r.title ?? '', time: r.t }))
        .reverse()
    } finally {
      db.close()
    }
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined)
  }
}
