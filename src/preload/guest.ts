import { contextBridge, ipcRenderer } from 'electron'
import { installMediaHook } from './media-page'
import { installPasskeys } from './passkey-page'

// Скрипт для страниц во вкладках (изолированный мир: сама страница его не видит).
// Ставится на всю сессию, поэтому работает и в iframe: там нужны пароли и ключи доступа, а служебные
// события интерфейса (цвет фона, «взгляд», док, свайпы, плеер) идут только из главного фрейма.
const TOP = window.top === window
const IS_EXTENSION_PAGE = location.protocol === 'chrome-extension:'

// Прозрачный документ опирается на Canvas браузера, а не на тему интерфейса Masaki.
// Сообщаем цвет подложки отдельно: фоны html/body не переписываем, чтобы сохранить CSS сайта.
let canvasColor = ''
let canvasFrame = 0
function sendCanvas(): void {
  canvasFrame = 0
  const root = document.documentElement
  if (!root) return
  const probe = document.createElement('span')
  probe.style.cssText = 'display:none!important;background-color:Canvas!important;color-scheme:inherit!important'
  root.appendChild(probe)
  const color = getComputedStyle(probe).backgroundColor
  probe.remove()
  if (color === canvasColor) return
  canvasColor = color
  ipcRenderer.sendToHost('page:canvas', color)
}
const scheduleCanvas = (): void => {
  if (!canvasFrame) canvasFrame = requestAnimationFrame(sendCanvas)
}
window.addEventListener('DOMContentLoaded', () => {
  if (!TOP) return
  sendCanvas()
  // Расширения тем (Dark Reader и др.) меняют color-scheme и data-darkreader-*, поэтому следим за ними тоже.
  new MutationObserver(scheduleCanvas).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ['class', 'style', 'color-scheme', 'data-theme', 'data-color-scheme', 'data-darkreader-scheme', 'data-darkreader-mode']
  })
  // meta color-scheme и поздно загруженные стили тоже могут менять системный Canvas.
  if (document.head) new MutationObserver(scheduleCanvas).observe(document.head, { childList: true, subtree: true, attributes: true, attributeFilter: ['content', 'media', 'disabled'] })
})
if (TOP) {
  window.addEventListener('load', scheduleCanvas, true)
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', scheduleCanvas)
  // Аддон «Прозрачные сайты» сообщает обновлённый базовый фон после смены темы сайтом или расширением (Dark Reader).
  window.addEventListener('masaki-glass-base', (ev: Event) => {
    const bg = (ev as CustomEvent<string>).detail
    if (typeof bg === 'string') ipcRenderer.sendToHost('page:glass-bg', bg)
  })
}

// 1. Вход Google настраивает сессионный preload popup.ts до первого скрипта документа.

// 2. Ключи доступа (passkey): WebAuthn страницы обслуживает менеджер ключей Masaki в главном процессе.
// В мир страницы уходит только функция-мост: какие запросы пропускать, решает главный процесс.
if (!IS_EXTENSION_PAGE) {
contextBridge.executeInMainWorld({
  func: installPasskeys,
  args: [
    (op: string, json: string): Promise<string> =>
      op === 'create' || op === 'get' || op === 'abort' || op === 'signal'
        ? ipcRenderer.invoke('pk:' + op, String(json))
        : Promise.reject(new Error('unknown'))
  ]
})

// 3. Пароли: список аккаунтов у поля входа (его рисует интерфейс Masaki поверх вкладки), заполнение
// и предложение сохранить пароль после отправки формы. Пароль приходит сюда из главного процесса
// только после выбора аккаунта, а сайт для проверки главный процесс берёт сам, не со слов страницы.

type Item = { id: string; username: string; host: string; passkey?: boolean; kind?: 'address' | 'card' }
type FormControl = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
type Fields = { user: HTMLInputElement | null; pass: HTMLInputElement | null; focus: FormControl }

let items: Item[] | null = null
/** Ключи доступа для поля с autocomplete="… webauthn", пока страница ждёт вход по ключу. */
let keys: Item[] = []
let loading: Promise<Item[]> | null = null
let active: Fields | null = null
let shown = false
/** Пока вписываем логин и пароль, фокус прыгает по полям — список при этом не показываем. */
let filling = false
let hideTimer: ReturnType<typeof setTimeout> | undefined
// Поздний ответ IPC не должен возвращать меню после выбора аккаунта или ухода из поля.
let focusRequest = 0
const filledValues = new WeakMap<FormControl, string>()
let addressItems: Item[] | null = null

const TEXTY = new Set(['text', 'email', 'tel', ''])
const WEBAUTHN = /(^|\s)webauthn(\s|$)/i
const USERISH = /user|login|email|e-mail|mail|identifier|account|phone|логин|почт/i

function visible(el: FormControl): boolean {
  if (el.disabled || ('readOnly' in el && el.readOnly) || el.hidden) return false
  const r = el.getBoundingClientRect()
  if (r.width < 4 || r.height < 4) return false
  const cs = getComputedStyle(el)
  return cs.visibility !== 'hidden' && cs.display !== 'none' && Number(cs.opacity) > 0.05
}

const isPass = (i: HTMLInputElement): boolean => i.type === 'password'
const isTexty = (i: HTMLInputElement): boolean => TEXTY.has(i.type)
const inputsIn = (scope: ParentNode): HTMLInputElement[] => [...scope.querySelectorAll('input')].filter(visible)

function looksUser(i: HTMLInputElement): boolean {
  const ac = (i.autocomplete || '').toLowerCase()
  if (/username|email/.test(ac) || i.type === 'email') return true
  return USERISH.test(`${i.name} ${i.id} ${i.placeholder} ${i.getAttribute('aria-label') ?? ''}`)
}

/** Поле логина — последнее текстовое поле перед первым полем пароля. */
function userBefore(all: HTMLInputElement[], pass: HTMLInputElement): HTMLInputElement | null {
  return all.slice(0, all.indexOf(pass)).reverse().find(isTexty) ?? null
}

function fieldsFor(t: HTMLInputElement): Fields | null {
  const all = inputsIn(t.form ?? document)
  const passes = all.filter(isPass)
  if (isPass(t)) {
    // Новый пароль (регистрация, смена пароля) не подставляем.
    if (/new-password/i.test(t.autocomplete)) return null
    return { user: userBefore(all, passes[0] ?? t), pass: t, focus: t }
  }
  if (!isTexty(t)) return null
  if (passes.length) {
    return userBefore(all, passes[0]) === t ? { user: t, pass: passes[0], focus: t } : null
  }
  // Вход в несколько шагов (сначала почта, потом пароль): на странице только поле логина.
  return looksUser(t) ? { user: t, pass: null, focus: t } : null
}

function loadItems(): Promise<Item[]> {
  if (items) return Promise.resolve(items)
  loading ??= ipcRenderer
    .invoke('pw:logins')
    .then((r: Item[]) => (items = Array.isArray(r) ? r : []))
    .catch(() => (items = []))
    .finally(() => (loading = null))
  return loading
}

ipcRenderer.on('pw:changed', () => {
  items = null
})
// Ключ из списка выбран — страница получила вход, список больше не нужен.
ipcRenderer.on('pk:used', () => {
  keys = []
  hide()
})

function hide(): void {
  focusRequest++
  clearTimeout(hideTimer)
  if (!shown) return
  shown = false
  ipcRenderer.sendToHost('pw:hide')
}

/** Сколько строк в показанном списке и какая выбрана стрелками (-1 — ни одной). */
let shownCount = 0
let picked = -1

function show(f: Fields, list: Item[]): void {
  // Пока печатают логин — только подходящие аккаунты, как в Chrome.
  const typed = f.focus === f.user ? f.focus.value.trim().toLowerCase() : ''
  const all = [...keys, ...list]
  const fit = typed ? all.filter((x) => x.username.toLowerCase().startsWith(typed) && x.username.toLowerCase() !== typed) : all
  if (!fit.length) return hide()
  clearTimeout(hideTimer)
  const r = f.focus.getBoundingClientRect()
  shown = true
  shownCount = fit.length
  picked = -1
  const request = {
    rect: { x: r.left, y: r.top, w: r.width, h: r.height },
    dpr: window.devicePixelRatio,
    items: fit,
    role: f.focus === f.pass ? 'password' : 'username'
  }
  const revision = focusRequest
  void ipcRenderer.invoke('form:register', request).then((token: string | null) => {
    if (!token || !shown || revision !== focusRequest) return
    projectForm({ token, rect: request.rect, dpr: request.dpr })
  })
}

type FormPosition = { token: string; rect: { x: number; y: number; w: number; h: number }; dpr: number }
function projectForm(data: FormPosition): void {
  if (!TOP) {
    contextBridge.executeInMainWorld({ func: (position: FormPosition) => window.parent.postMessage({ masakiFormPosition: position }, '*'), args: [data] })
    return
  }
  void ipcRenderer.invoke('form:project', data.token, data.rect, data.dpr).then((request) => {
    if (request) ipcRenderer.sendToHost('pw:show', request)
  })
}
// Через границы origin передаём только геометрию и непрозрачный токен; аккаунты остаются в main.
window.addEventListener('message', (event) => {
  const d = event.data?.masakiFormPosition as FormPosition | undefined
  if (!d || typeof d.token !== 'string' || !d.rect) return
  const frame = [...document.querySelectorAll<HTMLIFrameElement>('iframe, frame')].find((f) => f.contentWindow === event.source)
  if (!frame) return
  const r = frame.getBoundingClientRect()
  const sx = r.width / (frame.offsetWidth || r.width)
  const sy = r.height / (frame.offsetHeight || r.height)
  projectForm({ token: d.token, dpr: devicePixelRatio, rect: { x: r.left + (frame.clientLeft + d.rect.x) * sx, y: r.top + (frame.clientTop + d.rect.y) * sy, w: d.rect.w * sx, h: d.rect.h * sy } })
})

function offerFor(t: HTMLInputElement, explicit = false): void {
  if (filling || (!explicit && filledValues.get(t) === t.value)) return
  // Поле входа по ключу доступа (autocomplete="username webauthn") — ключи сайта в том же списке.
  const webauthn = WEBAUTHN.test(t.getAttribute('autocomplete') ?? '')
  const f = fieldsFor(t) ?? (webauthn && isTexty(t) ? { user: t, pass: null, focus: t } : null)
  if (!f) return
  const pk: Promise<Item[]> = webauthn ? ipcRenderer.invoke('pk:conditional').catch(() => []) : Promise.resolve([])
  const request = ++focusRequest
  void Promise.all([loadItems(), pk]).then(([list, ks]) => {
    if (request !== focusRequest || filling || !t.isConnected || document.activeElement !== t) return
    keys = Array.isArray(ks) ? ks : []
    addressItems = null
    if (!list.length && !keys.length) return hide()
    active = f
    show(f, list)
  })
}

document.addEventListener('focusin', (e) => {
  const t = e.target
  if (isFormControl(t) && wantsAddress(t)) offerAf(t)
  else if (t instanceof HTMLInputElement) offerFor(t)
  else hide()
}, true)
document.addEventListener('pointerdown', (e) => {
  const t = e.target
  if (isFormControl(t) && wantsAddress(t)) {
    setTimeout(() => { if (document.activeElement === t) offerAf(t) }, 0)
    return
  }
  if (!(t instanceof HTMLInputElement) || !fieldsFor(t)) return hide()
  // Повторный щелчок по уже заполненному полю позволяет выбрать другой аккаунт.
  // Ждём штатного фокуса, но не открываем ничего при программном focus() после заполнения.
  setTimeout(() => { if (document.activeElement === t) offerFor(t, true) }, 0)
}, true)
ipcRenderer.on('pk:conditional-changed', () => {
  const t = document.activeElement
  if (t instanceof HTMLInputElement && WEBAUTHN.test(t.autocomplete)) offerFor(t)
})

document.addEventListener(
  'input',
  (e) => {
    if (!filling && active && e.target === active.focus && (addressItems?.length || items?.length || keys.length)) {
      filledValues.delete(active.focus)
      show(active, addressItems ?? items ?? [])
    }
  },
  true
)

document.addEventListener(
  'focusout',
  () => {
    focusRequest++
    // Клик по списку в интерфейсе тоже уводит фокус со страницы — даём ему успеть.
    clearTimeout(hideTimer)
    hideTimer = setTimeout(hide, 250)
  },
  true
)
window.addEventListener('scroll', hide, { capture: true, passive: true })
window.addEventListener('resize', hide)
window.addEventListener('pagehide', hide)

/** Значение ставим нативным сеттером и шлём input/change — так его видят и React, и обычные формы. */
function setValue(input: FormControl, value: string): void {
  const proto = input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : input instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
  input.focus()
  if (setter) setter.call(input, value)
  else input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.dispatchEvent(new Event('change', { bubbles: true }))
}

ipcRenderer.on('pw:fill', (_e, d: { username: string; password: string }) => {
  const f = active
  hide()
  if (!f) return
  filling = true
  try {
    if (f.user && d.username) {
      filledValues.set(f.user, d.username)
      setValue(f.user, d.username)
    }
    if (f.pass) {
      filledValues.set(f.pass, d.password)
      setValue(f.pass, d.password)
    }
  } finally {
    filling = false
  }
})

// 3б. Адреса и карты: поле с autocomplete «name|tel|postal-code|cc-number|…» показывает список записей,
// выбор заполняет ВСЮ форму сразу (адрес — улицу, город, индекс; карту — номер, срок, держателя).
const AF_AUTOS = /^(name|given-name|additional-name|family-name|fname|lname|email|tel|organization|street-address|address-line[123]|address-level[123]|postal-code|country|country-name|cc-name|cc-given-name|cc-family-name|cc-number|cc-exp|cc-exp-month|cc-exp-year)$/
const isFormControl = (t: unknown): t is FormControl => t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement
const afTokens = (t: FormControl): { field: string; section: string } => {
  const tokens = (t.getAttribute('autocomplete') || '').toLowerCase().trim().split(/\s+/)
  return { field: tokens[tokens.length - 1] ?? '', section: tokens.filter((v) => v.startsWith('section-') || v === 'shipping' || v === 'billing').join(' ') }
}
function wantsAddress(t: FormControl): boolean {
  const { field } = afTokens(t)
  if (!AF_AUTOS.test(field)) return false
  if (field !== 'email') return true
  const scope = t.form ?? document
  // Поле почты на экране входа остаётся у менеджера паролей, даже с пустой адресной книгой.
  return !scope.querySelector('input[type="password"]') && [...scope.querySelectorAll('input, textarea, select')].some((el) => isFormControl(el) && /^(name|given-name|street-address|address-line1|postal-code|tel)$/.test(afTokens(el).field))
}

async function offerAf(t: FormControl): Promise<void> {
  const ac = afTokens(t).field
  if (filling || !AF_AUTOS.test(ac) || t.disabled || ('readOnly' in t && t.readOnly)) return
  const kind = /^cc-/.test(ac) ? 'card' : 'address'
  const request = ++focusRequest
  const items = (await ipcRenderer.invoke('af:list', kind).catch(() => [])) as Item[]
  if (request !== focusRequest || filling || !t.isConnected || document.activeElement !== t) return
  if (!Array.isArray(items) || !items.length) return
  keys = []
  addressItems = items
  const f: Fields = { user: null, pass: null, focus: t }
  active = f
  show(f, items)
}

/** Заполнить всю форму значениями выбранной записи (autocomplete поля ↔ ключ значения, иначе name/id). */
ipcRenderer.on('af:fill', (_e, values: Record<string, string>) => {
  const scope: ParentNode = active?.focus ? (active.focus.form ?? document) : document
  const section = active ? afTokens(active.focus).section : ''
  hide()
  filling = true
  try {
    for (const input of [...scope.querySelectorAll('input, textarea, select')].filter(isFormControl).filter(visible)) {
      const info = afTokens(input)
      if (info.section !== section || input instanceof HTMLInputElement && input.type === 'password') continue
      const ac = info.field
      const key = values[ac] !== undefined ? ac : (input.name || input.id || '').toLowerCase()
      let v = key ? values[key] : undefined
      if (v && input instanceof HTMLSelectElement) {
        const option = [...input.options].find((o) => o.value.toLowerCase() === v!.toLowerCase() || o.text.trim().toLowerCase() === v!.toLowerCase() || ac === 'cc-exp-month' && /^\d+$/.test(o.value) && Number(o.value) === Number(v))
        if (!option) continue
        v = option.value
      }
      if (v && input.value !== v) {
        filledValues.set(input, v)
        setValue(input, v)
      }
    }
  } finally {
    filling = false
  }
})

// ---------- После отправки формы: предложить сохранить ----------

function collect(from: Element | null): void {
  const scope: ParentNode = (from instanceof HTMLFormElement ? from : from?.closest('form')) ?? document
  const all = inputsIn(scope)
  const filled = all.filter((i) => isPass(i) && i.value)
  if (filled.length) {
    // Регистрация и смена пароля: сохраняем новый пароль, а не старый.
    const pass = filled.find((p) => /new-password/i.test(p.autocomplete)) ?? filled[filled.length - 1]
    const first = all.find(isPass)
    const user = first ? userBefore(all, first) : null
    ipcRenderer.send('pw:submit', { username: user?.value.trim() ?? '', password: pass.value })
    return
  }
  const u = all.find((i) => isTexty(i) && i.value.trim() && looksUser(i))
  if (u) ipcRenderer.send('pw:username', u.value.trim())
}

document.addEventListener('submit', (e) => collect(e.target as Element), true)
document.addEventListener(
  'click',
  (e) => {
    const b = (e.target as Element | null)?.closest?.('button, input[type=submit], input[type=button], [role=button]')
    if (b) collect(b)
  },
  true
)
// Список аккаунтов у поля — стрелками и Enter, как в Chrome. Фокус остаётся в поле страницы, поэтому клавиши
// ловим здесь, раньше страницы (окно, перехват): пока список открыт, они его, а не формы и не сайта.
window.addEventListener(
  'keydown',
  (e) => {
    if (!shown || !active || e.target !== active.focus || e.altKey || e.ctrlKey || e.metaKey) return
    const own = (): void => {
      e.preventDefault()
      e.stopImmediatePropagation()
    }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      own()
      picked = e.key === 'ArrowDown' ? (picked + 1) % shownCount : picked <= 0 ? shownCount - 1 : picked - 1
      ipcRenderer.sendToHost('pw:sel', picked)
    } else if (e.key === 'Enter' && picked >= 0) {
      // Выбранный аккаунт подставляем, а форму не отправляем — как в Chrome.
      own()
      ipcRenderer.sendToHost('pw:pick', picked)
    } else if (e.key === 'Escape') {
      own()
      hide()
    }
  },
  true
)
document.addEventListener(
  'keydown',
  (e) => {
    if (e.key === 'Escape') hide()
    else if (e.key === 'Enter' && e.target instanceof HTMLInputElement) collect(e.target)
  },
  true
)

// 3в. Обработчики протоколов: сайт просит navigator.registerProtocolHandler('web+…', '…?%s') —
// записываем в список Masaki (управление в настройках). Обёртка живёт в мире страницы: сайт
// видит свой navigator, а не изолированный мир preload'а. Нативную регистрацию тоже зовём:
// в Electron она никуда не пишет, но пусть поведение совпадает с Chrome.
contextBridge.executeInMainWorld({
  func: (register: (d: { scheme: string; url: string; title: string }) => Promise<unknown>) => {
    if (!navigator.registerProtocolHandler) return
    const orig = navigator.registerProtocolHandler.bind(navigator) as (s: string, u: string | URL, t?: string) => void
    navigator.registerProtocolHandler = function registerProtocolHandler(scheme: string, url: string | URL, title?: string): void {
      void register({ scheme: String(scheme), url: String(url), title: String(title ?? '') }).catch(() => undefined)
      try {
        orig(scheme, url, title)
      } catch {
        // в Electron нативной регистрации нет — сайту не мешаем
      }
    }
  },
  args: [
    (d: { scheme: string; url: string; title: string }): Promise<unknown> => ipcRenderer.invoke('ph:register', d)
  ]
})

// 4. «Взгляд»: Alt+клик по ссылке открывает её карточкой поверх страницы, без новой вкладки.
document.addEventListener(
  'click',
  (e) => {
    if (!TOP || !e.altKey || e.ctrlKey || e.shiftKey || e.metaKey || e.button !== 0) return
    const a = (e.target as Element | null)?.closest?.('a[href]') as HTMLAnchorElement | null
    if (!a || !/^https?:/i.test(a.href)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    ipcRenderer.sendToHost('glance', a.href)
  },
  true
)

// 5. Куда листают страницу: в свёрнутом режиме капсула сжимается, пока читают вниз.
// Проверки от дребезга. Худеющий док делает страницу выше, и браузер сам сдвигает прокрутку: у низа
// страницы — вверх, у вёрстки на vh — куда придётся. Это не чтение: сразу после смены размера положение
// только запоминаем, иначе док качался бы «маленький — большой» без конца. И слушаем лишь главную прокрутку
// страницы: списки, карусели и чаты внутри неё направление чтения не задают.
const scrollTops = new WeakMap<EventTarget, number>()
let scrollDir = ''
let resizedAt = -Infinity
// Док слушает только главный фрейм: прокрутка внутри iframe страницу не читает.
window.addEventListener('resize', () => {
  if (!TOP) return
  resizedAt = performance.now()
})
window.addEventListener(
  'scroll',
  (e) => {
    if (!TOP) return
    const t = e.target
    const doc = t === document || t === document.documentElement || t === document.body
    if (!doc && ((t as Element).clientHeight < innerHeight * 0.5 || (t as Element).clientWidth < innerWidth * 0.4)) return
    const y = doc ? window.scrollY : (t as Element).scrollTop
    const key = doc ? document : (t as EventTarget)
    if (performance.now() - resizedAt < 400) {
      scrollTops.set(key, y)
      return
    }
    const last = scrollTops.get(key) ?? 0
    if (Math.abs(y - last) < 24 && y > 8) return
    scrollTops.set(key, y)
    const dir = y <= 8 || y < last ? 'up' : 'down'
    if (dir === scrollDir) return
    scrollDir = dir
    ipcRenderer.sendToHost('scroll', dir)
  },
  { passive: true, capture: true }
)

// 6. Свайп двумя пальцами по тачпаду — назад/вперёд, как в Chrome. Жест — серия событий колеса без паузы
// дольше 140 мс. Что это — свайп или прокрутка, решаем по первым пикселям и до конца серии не меняем:
// прокрутка, ушедшая вбок, «назад» не станет. Жест принадлежит странице, если под пальцами есть что листать
// вбок (карусель, таблица), если страница сама забрала колесо (preventDefault — Google Таблицы, карты,
// редакторы листают себя сами) или если за время жеста что-то на странице уехало вбок (своя полоса
// прокрутки рядом с сеткой). Щелчки колёсика мыши вбок не считаем.
function canScrollX(from: Element | null, dir: number): boolean {
  for (let n = from; n && n !== document.documentElement; n = n.parentElement) {
    if (n.scrollWidth <= n.clientWidth + 1) continue
    if (!/(auto|scroll)/.test(getComputedStyle(n).overflowX)) continue
    if (dir < 0 ? n.scrollLeft > 0 : n.scrollLeft + n.clientWidth < n.scrollWidth - 1) return true
  }
  const se = document.scrollingElement
  if (se && se.scrollWidth > se.clientWidth + 1) {
    if (dir < 0 ? se.scrollLeft > 0 : se.scrollLeft + se.clientWidth < se.scrollWidth - 1) return true
  }
  return false
}

/** undecided — пальцы ещё не сдвинулись настолько, чтобы понять; other — прокрутка или жест страницы. */
let gesture: null | 'undecided' | 'swipe' | 'other' = null
/** Было ли что листать назад/вперёд там, где жест начался, — до того, как страница успела сдвинуться. */
let swipeRoom = { back: false, fwd: false }
let swipeDx = 0
let swipeDy = 0
let swipeEnd: ReturnType<typeof setTimeout> | undefined
let swipeFrame = 0

function endGesture(): void {
  cancelAnimationFrame(swipeFrame)
  swipeFrame = 0
  if (gesture === 'swipe') ipcRenderer.sendToHost('swipe-end', swipeDx)
  gesture = null
}

/** Жест оказался страничным: стрелку убираем без перехода, до конца серии больше не вмешиваемся. */
function dropSwipe(): void {
  if (gesture === 'swipe') {
    cancelAnimationFrame(swipeFrame)
    swipeFrame = 0
    ipcRenderer.sendToHost('swipe-end', 0)
  }
  if (gesture) gesture = 'other'
}

window.addEventListener(
  'wheel',
  (e) => {
    if (!TOP || !e.isTrusted) return
    clearTimeout(swipeEnd)
    swipeEnd = setTimeout(endGesture, 140)
    if (!gesture) {
      gesture = 'undecided'
      swipeDx = swipeDy = 0
      const from = e.target as Element | null
      swipeRoom = { back: canScrollX(from, -1), fwd: canScrollX(from, 1) }
    }
    if (gesture === 'other') return
    const ax = Math.abs(e.deltaX)
    // Ctrl — масштаб, Shift — прокрутка колесом вбок, строки и страницы — колесо мыши, кратное 120 — его наклон.
    if (e.ctrlKey || e.shiftKey || e.deltaMode !== 0 || (ax >= 100 && ax % 120 === 0)) return dropSwipe()
    swipeDx += e.deltaX
    swipeDy += e.deltaY
    if (gesture === 'undecided' && Math.abs(swipeDx) + Math.abs(swipeDy) >= 4) {
      const sideways = Math.abs(swipeDx) >= Math.abs(swipeDy) * 1.5
      gesture = sideways && !(swipeDx < 0 ? swipeRoom.back : swipeRoom.fwd) ? 'swipe' : 'other'
    }
    // Наш слушатель стоит раньше страничных: об отмене узнаём, когда событие обойдёт всех.
    setTimeout(() => {
      if (e.defaultPrevented) dropSwipe()
    })
    if (gesture === 'swipe' && !swipeFrame) {
      swipeFrame = requestAnimationFrame(() => {
        swipeFrame = 0
        if (gesture === 'swipe') ipcRenderer.sendToHost('swipe', swipeDx)
      })
    }
  },
  { passive: true, capture: true }
)

// Что-то уехало вбок, пока идёт жест, — значит, пальцы листают страницу, а не историю.
const scrollLefts = new WeakMap<object, number>()
window.addEventListener(
  'scroll',
  (e) => {
    const el = e.target === document ? document.scrollingElement : (e.target as Element)
    if (!el) return
    const left = el.scrollLeft
    if (left !== (scrollLefts.get(el) ?? 0)) dropSwipe()
    scrollLefts.set(el, left)
  },
  { passive: true, capture: true }
)

// 6а. Боковые кнопки мыши («назад», «вперёд»). Chromium сам разбирает WM_XBUTTON* и отдаёт их странице как
// mouseup с button 3/4, а WM_APPCOMMAND до окна уже не доходит — поэтому win.on('app-command') их не слышит.
// Если страница отменила событие (preventDefault), кнопка ей нужна (карты, редакторы) — не трогаем, как Chrome.
// Предзагрузка идёт только в главном фрейме вкладки: нажатие над iframe сюда не попадёт.
// Наш слушатель поставлен раньше страничных, поэтому об отмене узнаём, когда событие обойдёт всех.
}
window.addEventListener('mouseup', (e) => {
  if (!TOP || !e.isTrusted || (e.button !== 3 && e.button !== 4)) return
  const dir = e.button === 3 ? 'back' : 'forward'
  setTimeout(() => {
    if (!e.defaultPrevented) ipcRenderer.send('nav:mouse', dir)
  })
})
// Перенос в гостевой странице: сообщаем main для страховки от зависшего DoDragDrop,
// а окну интерфейса — чтобы снять подсветку зоны сброса (оно не получает гостевой dragend).
window.addEventListener('dragstart', (e) => {
  if (!e.isTrusted) return
  setTimeout(() => {
    if (!e.defaultPrevented) ipcRenderer.send('dnd:start')
  })
})
const notifyDragEnd = (e: DragEvent): void => {
  if (!e.isTrusted) return
  if (e.type === 'dragend') ipcRenderer.send('dnd:end')
  ipcRenderer.sendToHost('drag-end')
}
window.addEventListener('dragend', notifyDragEnd, true)
window.addEventListener('drop', notifyDragEnd, true)

if (!IS_EXTENSION_PAGE) {
// 6б. Окна страницы — alert / confirm / prompt — окном Masaki, а не системным окном Windows. Как и настоящие,
// они останавливают код страницы до ответа: вопрос уходит в main синхронно (sendSync). Ответ null — main
// отказался (не главный фрейм и т. п.): тогда обычное окно браузера.
type JsAnswer = { ok: boolean; value?: string } | null
contextBridge.executeInMainWorld({
  func: (ask: (type: string, message: string, value?: string) => JsAnswer) => {
    const native = { alert: window.alert, confirm: window.confirm, prompt: window.prompt }
    const text = (m: unknown): string => (m === undefined ? '' : String(m))
    window.alert = function alert(message?: unknown): void {
      if (ask('alert', text(message)) === null) native.alert.call(window, message)
    }
    window.confirm = function confirm(message?: unknown): boolean {
      const r = ask('confirm', text(message))
      return r === null ? native.confirm.call(window, text(message)) : r.ok
    }
    window.prompt = function prompt(message?: unknown, value?: unknown): string | null {
      const r = ask('prompt', text(message), text(value))
      if (r === null) return native.prompt.call(window, text(message), text(value))
      return r.ok ? (r.value ?? '') : null
    }
  },
  args: [(type: string, message: string, value?: string): JsAnswer => ipcRenderer.sendSync('js:dialog', { type, message, value }) as JsAnswer]
})

// 6в. Копирование: Masaki показывает плашку «Скопировано» с тем, что легло в буфер. Сам буфер читает
// главный процесс (сайт мог подменить текст в обработчике copy), отсюда — «скопировали» и что было
// выделено: Chromium пишет в буфер не сразу, и по подсказке главный процесс понимает, что запись дошла.
// Кнопки «Копировать» на сайтах пишут через navigator.clipboard — без события copy, их видно только
// из мира страницы.
function selectedText(): string {
  const el = document.activeElement
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    try {
      return el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
    } catch {
      // у полей вроде email выделения нет
    }
  }
  return window.getSelection()?.toString() ?? ''
}
for (const kind of ['copy', 'cut'] as const) {
  window.addEventListener(
    kind,
    (e) => {
      if (!e.isTrusted) return
      const hint = selectedText().slice(0, 2000)
      setTimeout(() => ipcRenderer.send('clip:page', kind, hint))
    },
    true
  )
}
contextBridge.executeInMainWorld({
  func: (report: (hint: string) => void) => {
    const proto = window.Clipboard?.prototype as unknown as Record<string, unknown> | undefined
    if (!proto) return
    for (const name of ['writeText', 'write']) {
      const orig = proto[name]
      if (typeof orig !== 'function') continue
      // Имя функции — как у настоящей: некоторые сайты сверяют его.
      const wrapped = {
        [name](this: unknown, ...args: unknown[]): unknown {
          const p = (orig as (...a: unknown[]) => Promise<void>).apply(this, args)
          p.then(
            () => report(name === 'writeText' && typeof args[0] === 'string' ? args[0].slice(0, 2000) : ''),
            () => {}
          )
          return p
        }
      }[name]
      Object.defineProperty(proto, name, { value: wrapped, writable: true, configurable: true, enumerable: true })
    }
  },
  args: [(hint: string): void => ipcRenderer.send('clip:page', 'copy', String(hint ?? '').slice(0, 2000))]
})

// 7. Что играет: Media Session сайта — в мини-плеер Masaki (обложка, название, «следующий»).
// Команды мини-плеера приходят сюда (webview.send) и зовут обработчики сайта, как медиаклавиши.
let mediaRun: ((action: string, time: number) => void) | null = null
if (TOP) contextBridge.executeInMainWorld({
  func: installMediaHook,
  args: [
    (json: string): void => ipcRenderer.sendToHost('media', String(json).slice(0, 8000)),
    (run: (action: string, time: number) => void): void => {
      mediaRun = run
    }
  ]
})
const MEDIA_ACTIONS = new Set(['play', 'pause', 'previoustrack', 'nexttrack', 'seekto', 'seekbackward', 'seekforward'])
ipcRenderer.on('media:action', (_e, action: string, time: number) => {
  if (TOP && MEDIA_ACTIONS.has(action)) mediaRun?.(action, Number(time) || 0)
})

// 7б. Видео под курсором при правом клике: ловим <video> даже под прозрачными оверлеями и ссылками
// (Pinterest, Instagram, X, Reddit, TikTok…) и в iframe, чтобы показать «Скачать видео» в меню.
const VIDEO_POST_LINK = /\/(pin|reel|reels|p|status|shorts|video|videos|clip|clips|comments|v|tv|watch)\b|[?&]v=[\w-]{6,}/i

/**
 * Поиск <video> под курсором со спуском в открытые ShadowRoot.
 * В Chromium `shadowRoot.elementsFromPoint(x, y)` возвращает в списке и самого shadow host,
 * поэтому обязательно отслеживаем уже посещённые корни (`seen`) и глубину, чтобы не уйти в бесконечную рекурсию.
 */
function deepVideoAt(
  root: Document | ShadowRoot,
  x: number,
  y: number,
  seen = new Set<Document | ShadowRoot>(),
  depth = 0
): HTMLVideoElement | null {
  if (depth > 6 || seen.has(root)) return null
  seen.add(root)
  let list: Element[]
  try {
    list = root.elementsFromPoint(x, y)
  } catch {
    return null
  }
  for (const el of list) {
    if (el instanceof HTMLVideoElement) return el
    const sr = (el as HTMLElement).shadowRoot
    if (sr && !seen.has(sr)) {
      const hit = deepVideoAt(sr, x, y, seen, depth + 1)
      if (hit) return hit
    }
  }
  return null
}

function findVideoAt(x: number, y: number): HTMLVideoElement | null {
  const direct = deepVideoAt(document, x, y)
  if (direct) return direct
  const videos = document.querySelectorAll('video')
  if (!videos.length) return null
  let best: HTMLVideoElement | null = null
  let bestArea = Infinity
  for (const v of videos) {
    const r = v.getBoundingClientRect()
    if (r.width < 20 || r.height < 20) continue
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue
    const cs = getComputedStyle(v)
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) < 0.05) continue
    const area = r.width * r.height
    if (area < bestArea) {
      bestArea = area
      best = v
    }
  }
  return best
}

function videoLinkFor(target: EventTarget | null, video: HTMLVideoElement): string {
  const direct = (target instanceof Element ? target.closest<HTMLAnchorElement>('a[href]') : null) ?? video.closest<HTMLAnchorElement>('a[href]')
  if (direct && /^https?:/i.test(direct.href)) return direct.href
  let cur: Element | null = video.parentElement
  for (let depth = 0; cur && depth < 6; depth++, cur = cur.parentElement) {
    if (cur === document.body || cur === document.documentElement) break
    if (cur.querySelectorAll('video').length > 1) break
    for (const a of cur.querySelectorAll<HTMLAnchorElement>('a[href]')) {
      if (/^https?:/i.test(a.href) && VIDEO_POST_LINK.test(a.href)) return a.href
    }
  }
  return ''
}

function videoTitleFor(video: HTMLVideoElement): string {
  const pick = (s: string | null | undefined): string => (s ?? '').replace(/\s+/g, ' ').trim().slice(0, 120)
  const own = pick(video.getAttribute('aria-label')) || pick(video.title)
  if (own) return own
  let cur: Element | null = video.parentElement
  for (let depth = 0; cur && depth < 5; depth++, cur = cur.parentElement) {
    if (cur === document.body || cur === document.documentElement) break
    if (cur.querySelectorAll('video').length > 1) break
    const heading = cur.querySelector('h1, h2, [data-test-id="pinTitle"]')
    const ht = pick(heading?.textContent)
    if (ht) return ht
    const imgAlt = pick(cur.querySelector<HTMLImageElement>('img[alt]')?.alt)
    if (imgAlt && imgAlt.length >= 3) return imgAlt
  }
  return pick(document.title)
}

function reportVideoHint(e: MouseEvent): void {
  try {
    const v = findVideoAt(e.clientX, e.clientY)
    if (!v) {
      ipcRenderer.send('page:video-hint', null)
      return
    }
    const sources = [...v.querySelectorAll('source')]
      .map((s) => s.src)
      .filter((u): u is string => typeof u === 'string' && u.length > 0)
    const src = v.currentSrc || v.src || sources[0] || ''
    ipcRenderer.send('page:video-hint', {
      src: src.slice(0, 4000),
      sources: sources.slice(0, 8).map((s) => s.slice(0, 4000)),
      poster: (v.poster || '').slice(0, 4000),
      pageUrl: location.href.slice(0, 4000),
      linkUrl: videoLinkFor(e.target, v).slice(0, 4000),
      title: videoTitleFor(v),
      paused: v.paused,
      muted: v.muted,
      loop: v.loop,
      controls: v.controls,
      width: v.videoWidth || 0,
      height: v.videoHeight || 0,
      cx: Math.round(e.clientX),
      cy: Math.round(e.clientY)
    })
  } catch {
    try {
      ipcRenderer.send('page:video-hint', null)
    } catch {
      // не мешаем открытию контекстного меню при любом сбое DOM
    }
  }
}

window.addEventListener(
  'mousedown',
  (e) => {
    if (e.button === 2) reportVideoHint(e)
  },
  true
)
window.addEventListener('contextmenu', reportVideoHint, true)

// 8. YouCloud: мост вместо расширения (main/youcloud.ts). Говорит с сайтом языком bridge.js
// расширения — сообщениями window с меткой yc; сайт узнаёт, что он в Masaki, по host.
const YOUCLOUD = ['https://youcloud.inkerror67.workers.dev', 'http://localhost:5190']
if (YOUCLOUD.includes(location.origin)) {
  let transparent = ipcRenderer.sendSync('yc:appearance', location.host.replace(/^www\./, '')) !== false
  // Сразу, до первой отрисовки: сайт знает, что он в Masaki, и не рисует своего фона.
  const mark = (): void => {
    if (!document.documentElement) return
    document.documentElement.dataset.host = 'masaki'
    document.documentElement.dataset.masakiBackground = transparent ? 'transparent' : 'original'
  }
  if (document.documentElement) mark()
  else
    new MutationObserver((_, o) => {
      if (!document.documentElement) return
      mark()
      o.disconnect()
    }).observe(document, { childList: true })
  const opaque = document.createElement('style')
  opaque.textContent = ':root[data-host="masaki"] { background: var(--surface, Canvas) !important; }'
  const appearance = (on: boolean): void => {
    transparent = on
    mark()
    if (transparent) opaque.remove()
    else if (document.documentElement && !opaque.isConnected) document.documentElement.appendChild(opaque)
  }
  if (document.documentElement) appearance(transparent)
  else new MutationObserver((_, observer) => {
    if (!document.documentElement) return
    appearance(transparent)
    observer.disconnect()
  }).observe(document, { childList: true })
  type Theme = { seed: string; dark: boolean; transparent?: boolean }
  let theme: Theme | null = null
  type HelloToken = { kind: string; token: string; expiresIn?: number; clientToken?: string; expiresAt?: number }
  type Hello = { version: string; capabilities?: string[]; tokens?: HelloToken[] } | null
  const reply = (data: Record<string, unknown>): void => window.postMessage({ yc: 'ext', ...data }, location.origin)
  const hello = (): void => {
    void ipcRenderer.invoke('yc:hello').then((h: Hello) => {
      if (!h) return
      reply({ kind: 'hello', version: h.version, host: 'masaki', capabilities: h.capabilities ?? [] })
      if (theme) reply({ kind: 'event', event: 'theme', ...theme })
      for (const t of h.tokens ?? []) reply({ kind: t.kind, token: t.token, expiresIn: t.expiresIn, clientToken: t.clientToken, expiresAt: t.expiresAt })
    })
  }
  const answer = (id: unknown, ask: Promise<Record<string, unknown>>): void => {
    ask.then(
      (a) => reply({ kind: 'response', id, ...(a ?? { error: 'no answer' }) }),
      (e) => reply({ kind: 'response', id, error: String(e?.message ?? e) })
    )
  }
  window.addEventListener('message', (event) => {
    if (event.source !== window || event.origin !== location.origin) return
    const d = event.data
    if (!d || typeof d !== 'object' || d.yc !== 'page') return
    if (d.kind === 'ping') hello()
    else if (d.kind === 'glass' && transparent && Array.isArray(d.panels) && d.panels.length <= 64) {
      ipcRenderer.sendToHost('yc:glass', { width: d.width, height: d.height, panels: d.panels })
    }
    else if (d.kind === 'fetch') answer(d.id, ipcRenderer.invoke('yc:fetch', d.request))
    else if (d.kind === 'call') answer(d.id, ipcRenderer.invoke('yc:call', String(d.name), d.args && typeof d.args === 'object' ? { ...d.args } : undefined))
    else if (d.kind === 'yt-stream') answer(d.id, ipcRenderer.invoke('yc:yt-stream', String(d.videoId), !!d.fresh, !!d.live, !!d.video))
  })
  ipcRenderer.on('yc:token', (_e, t: { kind: string; token: string; expiresIn?: number; clientToken?: string; expiresAt?: number }) =>
    reply({ kind: t.kind, token: t.token, expiresIn: t.expiresIn, clientToken: t.clientToken, expiresAt: t.expiresAt })
  )
  ipcRenderer.on('yc:event', (_e, ev: Record<string, unknown>) => reply({ ...ev, event: ev.kind, kind: 'event' }))
  // Тема браузера: сайт берёт её цвет и светлоту (шлёт интерфейс Masaki).
  ipcRenderer.on('yc:theme', (_e, t: Theme) => {
    if (!t || typeof t.seed !== 'string') return
    theme = { seed: t.seed.slice(0, 32), dark: !!t.dark, transparent: t.transparent !== false }
    appearance(t.transparent !== false)
    reply({ kind: 'event', event: 'theme', ...theme })
  })
  hello()
}
}
