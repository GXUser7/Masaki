// Превращаем ввод из палитры в адрес: сайт, поиск Google или AI Mode.

import { parse } from 'tldts'

export const NEWTAB_URL = 'masaki://newtab'
export const SETTINGS_URL = 'masaki://settings'
export const ADDONS_URL = 'masaki://addons'
export const PASSWORDS_URL = 'masaki://passwords'
export const DOWNLOADS_URL = 'masaki://downloads'
export const HISTORY_URL = 'masaki://history'

export function searchUrl(q: string): string {
  return 'https://www.google.com/search?q=' + encodeURIComponent(q)
}

/** AI Mode — тот же режим, что в поиске Chrome (udm=50). Пустой запрос открывает его стартовую страницу. */
export function aiModeUrl(q: string): string {
  return q.trim() ? 'https://www.google.com/search?udm=50&q=' + encodeURIComponent(q) : 'https://www.google.com/ai'
}

const SCHEME = /^(https?|file|view-source|about|data|chrome|chrome-extension|masaki):/i

function isValidUrl(t: string): boolean {
  try {
    const u = new URL(t)
    if ((u.protocol === 'http:' || u.protocol === 'https:') && !u.hostname) return false
    if (u.protocol === 'view-source:') {
      const inner = t.slice('view-source:'.length)
      return !!inner && isValidUrl(inner)
    }
    return true
  } catch {
    return false
  }
}

export function looksLikeAddress(text: string): boolean {
  const t = text.trim()
  if (!t || /\s/.test(t)) return false
  if (SCHEME.test(t)) return isValidUrl(t)
  if (/^localhost(:\d+)?(\/.*)?$/i.test(t)) return isValidUrl('http://' + t)
  if (/^\d{1,3}(\.\d{1,3}){3}(:\d+)?(\/.*)?$/.test(t)) return isValidUrl('http://' + t)
  if (/^[^./:]+(\.[^./:]+)*\.[a-zа-яё]{2,}(:\d+)?([/?#].*)?$/i.test(t)) return isValidUrl('https://' + t)
  return false
}

export function resolveInput(text: string, ai: boolean): string {
  const t = text.trim()
  if (!t) return ai ? aiModeUrl('') : NEWTAB_URL
  if (SCHEME.test(t)) {
    if (isValidUrl(t)) return t
    return ai ? aiModeUrl(t) : searchUrl(t)
  }
  if (looksLikeAddress(t)) {
    const candidate = (/^(localhost|\d)/i.test(t) ? 'http://' : 'https://') + t
    if (isValidUrl(candidate)) return candidate
  }
  return ai ? aiModeUrl(t) : searchUrl(t)
}

export function originOf(url: string): string {
  try {
    return new URL(url).origin
  } catch {
    return ''
  }
}

/** Проверяет, что хост действительно принадлежит домену Google (по PSL, без private-суффиксов вроде github.io). */
export function isGoogleHost(hostname: string): boolean {
  if (!hostname) return false
  const parsed = parse(hostname)
  return !!parsed.isIcann && !parsed.isIp && parsed.domainWithoutSuffix === 'google' && !!parsed.publicSuffix
}

export function hostOf(url: string): string {
  try {
    const u = new URL(url)
    return u.host.replace(/^www\./, '') || url
  } catch {
    return url
  }
}

/** Текст для адресной строки: без https:// и хвостового слэша, как в Chrome. */
export function displayUrl(url: string): string {
  if (url === NEWTAB_URL) return ''
  return url.replace(/^https:\/\//, '').replace(/^www\./, '').replace(/\/$/, '')
}

/** Если открыт поиск Google или AI Mode, показываем запрос, а не длинный адрес. */
export function searchQueryOf(url: string): { q: string; ai: boolean } | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' || !isGoogleHost(u.hostname) || u.pathname !== '/search') return null
    const q = u.searchParams.get('q')
    if (!q) return null
    return { q, ai: u.searchParams.get('udm') === '50' }
  } catch {
    return null
  }
}

export function letterOf(title: string, url: string): string {
  const src = title.trim() || hostOf(url)
  const ch = src.replace(/^www\./, '').charAt(0)
  return ch ? ch.toUpperCase() : '•'
}
