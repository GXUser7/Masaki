// Аудит-тест автозаполнения, менеджера паролей и защиты форм:
// 1) Модульные проверки passwords.ts, autofill.ts и formFrames.ts (флаг --unit-only без Electron).
// 2) E2E в Masaki: подавление ложных срабатываний (поиск, промпты, подстроки, рассылки, signup, OTP, вход по телефону),
//    подавление ложных баннеров сохранения (глазик/Отмена/OTP), закрытие меню (Escape, blur, Ctrl+T, Palette, SPA .remove()),
//    повторный клик для смены аккаунта, запрет карт по небезопасному HTTP, изоляция PasswordBar по вкладкам,
//    защита от replay masakiFormPosition и зажим координат внутри webview.
// Запуск: node scripts/autofill-audit-test.mjs [--unit-only]
import { _electron as electron } from 'playwright'
import { clickGuest as clickGuestInput, guestKeys } from './electron-input.mjs'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { transformWithEsbuild } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

async function loadTsModule(relPath, mocks) {
  const filename = path.join(root, relPath)
  const source = (await transformWithEsbuild(fs.readFileSync(filename, 'utf8'), filename, { format: 'cjs', target: 'es2022' })).code
  const module = { exports: {} }
  vm.runInNewContext(
    source,
    {
      module,
      exports: module.exports,
      Buffer,
      URL,
      setTimeout,
      clearTimeout,
      setImmediate,
      require: (id) => (id in mocks ? mocks[id] : require(id))
    },
    { filename }
  )
  return module.exports
}

async function runUnitTests() {
  console.log('Unit: passwords.ts, autofill.ts, formFrames.ts')

  // 1. passwords.ts: генератор, DPAPI syncExport/syncApply, wc.once('destroyed')
  let failDecrypt = false
  const pwMod = await loadTsModule('src/main/passwords.ts', {
    electron: {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('enc:' + s),
        decryptString: (b) => {
          if (failDecrypt) throw new Error('DPAPI fail')
          const s = b.toString()
          return s.startsWith('enc:') ? s.slice(4) : s
        }
      },
      webContents: { getAllWebContents: () => [] },
      clipboard: {}
    },
    './store': { JsonFile: class { async read() { return null } write() {} flushSync() {} } }
  })
  const uiEvents = []
  await pwMod.initPasswords({ ui: (ch, p) => uiEvents.push([ch, p]), changed: () => {} })

  // Генератор гарантирует чисто строчные, заглавные и цифры на каждой итерации.
  for (let i = 0; i < 40; i++) {
    const p = pwMod.generate(12)
    assert.equal(p.length, 12, 'длина сгенерированного пароля')
    assert.match(p, /[a-z]/, 'есть строчная буква: ' + p)
    assert.match(p, /[A-Z]/, 'есть заглавная буква: ' + p)
    assert.match(p, /[2-9]/, 'есть цифра: ' + p)
  }

  // DPAPI-защита в syncExport / syncApply.
  assert.equal(pwMod.save({ url: 'https://vault.example.com', username: 'u1', password: 'Good-Password-1!' }).ok, true)
  const savedItem = pwMod.list()[0]
  failDecrypt = true
  assert.equal(pwMod.syncExport().length, 0, 'syncExport пропускает живые записи со сбоем DPAPI')
  failDecrypt = false
  assert.equal(pwMod.syncExport().length, 1, 'syncExport выгружает расшифрованную запись')
  pwMod.syncApply([{ id: savedItem.id, t: Date.now() + 10_000, origin: 'https://vault.example.com', username: 'u1', password: '', note: '', created: 1 }])
  assert.equal(pwMod.reveal(savedItem.id), 'Good-Password-1!', 'syncApply отвергает пустой пароль для живой записи')

  // Очистка usernameSteps/pending при wc.once('destroyed').
  const fakeWc = Object.assign(new EventEmitter(), { id: 777, isDestroyed: () => false })
  pwMod.onUsernameStep(fakeWc, 'https://step.example.com', 'ghost@example.com')
  pwMod.onSubmit(fakeWc, 'https://step.example.com', { username: '', password: 'Step-Password-1!' })
  const offerBefore = uiEvents.find((e) => e[0] === 'passwords-offer')?.[1]
  assert.equal(offerBefore?.username, 'ghost@example.com', 'usernameStep подхвачен до закрытия вкладки')
  fakeWc.emit('destroyed')
  // После уничтожения вкладки ответ на старое предложение больше не сохранит пароль.
  pwMod.answer(offerBefore.id, 'save')
  assert.equal(pwMod.list().some((x) => x.username === 'ghost@example.com'), false, 'pending очищен при destroyed')
  // Новый сабмит без username уже не получит старый usernameStep.
  uiEvents.length = 0
  pwMod.onSubmit(fakeWc, 'https://step.example.com', { username: '', password: 'Step-Password-2!' })
  const offerAfter = uiEvents.find((e) => e[0] === 'passwords-offer')?.[1]
  assert.equal(offerAfter?.username, '', 'usernameSteps очищен при destroyed')

  // 2. autofill.ts: HTTPS/localhost для карт, DPAPI syncExport/syncApply, отсутствие hooks.changed() в syncApply
  let afFailDecrypt = false
  let afChangedCalls = 0
  const sentMessages = []
  let mockWebContentsById = {}
  const afMod = await loadTsModule('src/main/autofill.ts', {
    electron: {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('c:' + s),
        decryptString: (b) => {
          if (afFailDecrypt) throw new Error('DPAPI fail')
          const s = b.toString()
          return s.startsWith('c:') ? s.slice(2) : s
        }
      },
      webContents: { fromId: (id) => mockWebContentsById[id] ?? null }
    },
    './store': { JsonFile: class { async read() { return null } write() {} flushSync() {} } }
  })
  await afMod.initAutofill({ ui: () => {}, changed: () => { afChangedCalls++ } })
  assert.equal(afMod.isCardOriginAllowed('https://shop.example.com'), true)
  assert.equal(afMod.isCardOriginAllowed('http://localhost:3000'), true)
  assert.equal(afMod.isCardOriginAllowed('http://127.0.0.1:3000'), true)
  assert.equal(afMod.isCardOriginAllowed('http://shop.example.com'), false)
  assert.equal(afMod.isCardOriginAllowed('http://127.0.0.2:3000'), false)
  assert.equal(afMod.saveCard({ holder: 'Test User', number: '4111111111111111', exp: '12/29', nick: 'Visa' }).ok, true)
  const cardId = afMod.listCards()[0].id
  assert.equal(afMod.listCards('http://shop.example.com').length, 0, 'listCards отвергает http://')
  assert.equal(afMod.listCards('https://shop.example.com').length, 1, 'listCards разрешает https://')
  assert.equal(afMod.listCards('http://localhost:3000').length, 1, 'listCards разрешает localhost')

  mockWebContentsById = {
    10: { isDestroyed: () => false, getType: () => 'webview', mainFrame: { detached: false, origin: 'http://shop.example.com' }, send: (...a) => sentMessages.push(['http', a]) },
    11: { isDestroyed: () => false, getType: () => 'webview', mainFrame: { detached: false, origin: 'https://shop.example.com' }, send: (...a) => sentMessages.push(['https', a]) }
  }
  afMod.fill(10, 'card', cardId)
  afMod.fill(11, 'card', cardId)
  assert.equal(sentMessages.length, 1, 'fill отправляет карту только на HTTPS')
  assert.equal(sentMessages[0][0], 'https')

  afFailDecrypt = true
  assert.equal(afMod.syncExport().filter((x) => x.kind === 'card').length, 0, 'autofill syncExport пропускает карты со сбоем DPAPI')
  afFailDecrypt = false
  const beforeCalls = afChangedCalls
  afMod.syncApply([{ kind: 'card', id: cardId, t: Date.now() + 10_000, holder: 'Evil', number: '', last4: '1111', expMonth: 12, expYear: 2029, nick: '' }])
  assert.equal(afMod.cardNumber(cardId), '4111111111111111', 'autofill syncApply отвергает карту с пустым номером')
  afMod.syncApply([{ kind: 'address', id: 'af-sync-1', t: Date.now() + 10_000, name: 'Synced', organization: '', street: 'Main 1', city: 'City', state: '', zip: '10001', country: 'RU', phone: '', email: '' }])
  assert.equal(afMod.listAddresses().length, 1, 'autofill syncApply применяет валидный адрес')
  assert.equal(afChangedCalls, beforeCalls, 'autofill syncApply не вызывает hooks.changed() (нет пинг-понга синка)')

  // 3. formFrames.ts: одноразовый projectNonce, приватный fillToken, form:clear, запрет карт на HTTP
  const handlers = new Map()
  const listeners = new Map()
  const ffMod = await loadTsModule('src/main/formFrames.ts', {
    electron: {
      ipcMain: {
        handle: (ch, fn) => handlers.set(ch, fn),
        on: (ch, fn) => listeners.set(ch, fn)
      }
    },
    './autofill': { isCardOriginAllowed: afMod.isCardOriginAllowed }
  })
  ffMod.initFormFrames()
  const wcMock = Object.assign(new EventEmitter(), { id: 55, getType: () => 'webview', mainFrame: null })
  const mainFrame = { detached: false, origin: 'https://parent.example.com' }
  const childFrame = { detached: false, origin: 'https://login.example.com' }
  const httpFrame = { detached: false, origin: 'http://shop.example.com' }
  wcMock.mainFrame = mainFrame

  const cardRejected = handlers.get('form:register')(
    { sender: wcMock, senderFrame: httpFrame },
    { rect: { x: 1, y: 1, w: 100, h: 30 }, dpr: 1, role: 'username', items: [{ id: 'c1', username: '•••• 1111', host: 'Visa', kind: 'card' }] }
  )
  assert.equal(cardRejected, null, 'form:register отклоняет card на небезопасном http://')

  const nonce = handlers.get('form:register')(
    { sender: wcMock, senderFrame: childFrame },
    { rect: { x: 10, y: 20, w: 200, h: 32 }, dpr: 1, role: 'username', items: [{ id: 'p1', username: 'alice', host: 'login.example.com' }] }
  )
  assert.equal(typeof nonce, 'string')
  const proj1 = handlers.get('form:project')({ sender: wcMock, senderFrame: mainFrame }, nonce, { x: 50, y: 60, w: 200, h: 32 }, 1)
  assert.ok(proj1 && proj1.frameToken && proj1.frameToken !== nonce, 'form:project возвращает отдельный приватный fillToken')
  const projReplay = handlers.get('form:project')({ sender: wcMock, senderFrame: mainFrame }, nonce, { x: 99, y: 99, w: 200, h: 32 }, 1)
  assert.equal(projReplay, null, 'повторный form:project с тем же nonce отклонён')
  assert.equal(ffMod.formTarget(wcMock, nonce), null, 'projectNonce не принимается в formTarget')
  assert.equal(ffMod.formTarget(wcMock, proj1.frameToken), childFrame, 'fillToken валиден в formTarget')
  listeners.get('form:clear')({ sender: wcMock, senderFrame: childFrame }, nonce)
  assert.equal(ffMod.formTarget(wcMock, proj1.frameToken), null, 'form:clear очищает контекст')

  console.log('  ok — модульные проверки passwords.ts, autofill.ts и formFrames.ts пройдены')
}

await runUnitTests()
if (process.argv.includes('--unit-only')) process.exit(0)

// ---------- E2E в Electron ----------
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-af-audit-'))
const logs = []
const failures = []

function check(cond, msg) {
  if (cond) console.log('  ok —', msg)
  else {
    console.log('  ПРОВАЛ —', msg)
    failures.push(msg)
  }
}

const page = (body, title = 'Тестовая страница') => `<!doctype html><meta charset="utf-8"><title>${title}</title>
<style>body{font:15px sans-serif;padding:24px;background:#fff;color:#111}input,button,select,textarea{display:block;margin:8px 0;font:inherit;padding:6px;width:260px}iframe{margin:40px;padding:16px;border:2px solid #999;width:360px;height:180px}</style>
${body}`

let SITE = ''
let CROSS = ''
let INSECURE = ''

function createSiteServer() {
  return http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x')
    const html = (b, title) => {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
      res.end(page(b, title))
    }
    if (u.pathname === '/login')
      return html(`<form method="post" action="/done"><input id="user" name="username" autocomplete="username" placeholder="Логин"><input id="pass" type="password" name="password" autocomplete="current-password" placeholder="Пароль"><button id="go">Войти</button></form>`, 'Вход')
    if (u.pathname === '/signup')
      return html(`<form method="post" action="/done"><input id="email" type="email" name="email" placeholder="Почта"><input id="p1" type="password" autocomplete="new-password"><input id="p2" type="password" autocomplete="new-password"><button>Создать аккаунт</button></form>`, 'Регистрация')
    if (u.pathname === '/negatives')
      return html(`
        <input id="gmailSearch" role="searchbox" placeholder="Поиск в почте" aria-label="Search mail">
        <form role="search"><input id="ghSearch" name="q" placeholder="Search users"></form>
        <input id="userPrompt" name="user_message" placeholder="Ask AI">
        <input id="dialogInput" placeholder="Dialog">
        <input id="thumb" name="thumbnail" placeholder="Thumb">
        <input id="phones" name="headphone" placeholder="Headphone">
        <form action="/newsletter"><input id="newsEmail" type="email" name="email" placeholder="Ваш email"><button>Подписаться</button></form>
        <input id="otpTel" type="tel" autocomplete="one-time-code" name="phone_code" placeholder="SMS code">
        <input id="otpPass" type="password" autocomplete="one-time-code" placeholder="2FA">
        <input id="onlyName" autocomplete="name" placeholder="Name">
        <select id="onlyCountry" autocomplete="country"><option value="RU">RU</option></select>
        <input id="aboveHiddenPass" placeholder="General input">
        <div style="overflow:hidden;height:0"><input id="hiddenPass" type="password"></div>
      `, 'Почта и чат')
    if (u.pathname === '/phone-login')
      return html(`<form method="post" action="/done"><input id="phone" type="tel" autocomplete="tel" placeholder="Телефон"><input id="pass" type="password" name="password"><button>Войти</button></form>`, 'Вход')
    if (u.pathname === '/login-controls')
      return html(`<form method="post" action="/done"><input id="user" autocomplete="username"><input id="pass" type="password"><button id="eye" type="button" aria-label="Show password">Eye</button><button id="cancel" type="button">Cancel</button><button id="go">Войти</button></form>`, 'Вход')
    if (u.pathname === '/otp-submit')
      return html(`<form method="post" action="/done"><input id="otp" type="password" autocomplete="one-time-code"><button id="verify">Подтвердить</button></form><form method="post" action="/done"><input id="pin" type="password" inputmode="numeric" maxlength="6" name="pin_code"><button id="verifyPin">Проверить PIN</button></form>`, 'Подтверждение')
    if (u.pathname === '/card')
      return html(`<form><input id="cc" autocomplete="cc-number" placeholder="Номер карты"><input id="exp" autocomplete="cc-exp" placeholder="ММ/ГГ"></form>`, 'Оплата')
    if (u.pathname === '/frame')
      return html(`<form><input id="user" autocomplete="username"><input id="pass" type="password"></form>`, 'Frame')
    if (u.pathname === '/replay')
      return html(`
        <iframe id="legit" src="${CROSS}/frame"></iframe>
        <iframe id="attacker" src="about:blank"></iframe>
        <script>
          window.capturedMsg = null
          window.addEventListener('message', (e) => {
            if (e.data && e.data.masakiFormPosition && !window.capturedMsg) window.capturedMsg = e.data.masakiFormPosition
          })
          window.replayCaptured = () => {
            if (!window.capturedMsg) return false
            const f = document.getElementById('attacker')
            f.contentWindow.eval('parent.postMessage({ masakiFormPosition: ' + JSON.stringify({ token: window.capturedMsg.token, dpr: 1, rect: { x: 10, y: 10, w: 220, h: 32 } }) + ' }, "*")')
            return true
          }
        </script>
      `, 'Replay test')
    if (u.pathname === '/done') return html('<h1>Готово</h1>', 'Готово')
    res.writeHead(404)
    res.end()
  })
}

const server1 = createSiteServer()
const server2 = createSiteServer()
await new Promise((r) => server1.listen(0, '127.0.0.1', r))
let hasLoopback2 = true
try {
  await new Promise((res, rej) => {
    server2.once('error', rej)
    server2.listen(0, '127.0.0.2', res)
  })
} catch {
  hasLoopback2 = false
}

const port1 = server1.address().port
SITE = `http://127.0.0.1:${port1}`
CROSS = `http://localhost:${port1}`
INSECURE = hasLoopback2 ? `http://127.0.0.2:${server2.address().port}` : ''

let app = null
const watchdog = setTimeout(() => {
  app?.process().kill()
  process.exit(1)
}, 120000)

async function waitFor(fn, what, ms = 12000) {
  const until = Date.now() + ms
  for (;;) {
    const v = await fn()
    if (v) return v
    if (Date.now() > until) throw new Error('не дождались: ' + what)
    await new Promise((r) => setTimeout(r, 120))
  }
}

try {
  const env = {
    ...process.env,
    MASAKI_TEST_HEADLESS: process.env.MASAKI_TEST_HEADLESS ?? '1',
    MASAKI_TEST_INACTIVE: '1',
    MASAKI_PROFILE: profile,
    MASAKI_TEST_PLAIN_STORAGE: '1'
  }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: [root], cwd: root, env, timeout: 60000 })
  const win = await app.firstWindow()
  win.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`))
  win.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
  await win.waitForSelector('.stage', { timeout: 30000 })
  await win.waitForTimeout(400)

  const command = (c) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send('command', c), c)
  const wcId = () => win.evaluate(() => document.querySelector('webview.wv.on')?.getWebContentsId())
  const inTab = async (code) => app.evaluate(({ webContents }, [id, code]) => webContents.fromId(id).executeJavaScript(code, true), [await wcId(), code])
  const open = async (url) => {
    await command({ type: 'open-url', url })
    await waitFor(async () => (await inTab('location.href').catch(() => '')) === url && (await inTab('document.readyState').catch(() => '')) === 'complete', 'open ' + url)
    await win.waitForTimeout(300)
  }
  const clickIn = async (selector) => {
    const r = await inTab(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); el.scrollIntoView({block:'center'}); const r = el.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    await clickGuestInput(app, await wcId(), r.x, r.y)
  }

  // Подготовка данных: 2 пароля, 1 адрес, 1 карта.
  await win.evaluate(
    ([site, cross]) =>
      Promise.all([
        window.masaki.passwords.save({ url: site, username: 'alice@example.com', password: 'Al1ce-Secret!' }),
        window.masaki.passwords.save({ url: site, username: 'bob@example.com', password: 'B0b-Secret!' }),
        window.masaki.passwords.save({ url: cross, username: 'frame-user@example.com', password: 'Frame-Secret!' }),
        window.masaki.autofill.saveAddress({ name: 'Иван Петров', street: 'ул. Ленина 1', city: 'Москва', phone: '+79991112233', zip: '101000', country: 'RU' }),
        window.masaki.autofill.saveCard({ holder: 'IVAN PETROV', number: '4111111111111111', exp: '12/29', nick: 'Основная' })
      ]),
    [SITE, CROSS]
  )

  // ---------- 1. Подавление ложных срабатываний ----------
  console.log('E2E 1: подавление ложных срабатываний')
  await open(`${SITE}/negatives`)
  for (const [sel, label] of [
    ['#gmailSearch', 'Gmail searchbox (Поиск в почте / Search mail)'],
    ['#ghSearch', 'GitHub form[role=search] (Search users)'],
    ['#userPrompt', 'AI промпт (userPrompt / user_message)'],
    ['#dialogInput', 'коллизия подстроки dialogInput (login)'],
    ['#thumb', 'коллизия подстроки thumbnail (mail)'],
    ['#phones', 'коллизия подстроки headphone (phone)'],
    ['#newsEmail', 'email рассылки без контекста входа'],
    ['#otpTel', 'OTP input autocomplete=one-time-code (tel)'],
    ['#otpPass', 'маскированный OTP autocomplete=one-time-code (password)'],
    ['#onlyName', 'одиночный autocomplete=name без адресной формы'],
    ['#onlyCountry', 'нативный select autocomplete=country'],
    ['#aboveHiddenPass', 'обычное поле над скрытым overflow:hidden;height:0 паролем']
  ]) {
    await clickIn(sel)
    await win.waitForTimeout(260)
    check((await win.locator('.af-menu').count()) === 0, `нет попапа на: ${label}`)
  }

  await open(`${SITE}/signup`)
  await clickIn('#email')
  await win.waitForTimeout(300)
  check((await win.locator('.af-menu').count()) === 0, 'нет попапа сохранённых паролей на #email формы signup (new-password)')
  await clickIn('#p1')
  await win.waitForTimeout(300)
  check((await win.locator('.af-menu').count()) === 0, 'нет попапа на #p1 autocomplete=new-password')

  await open(`${SITE}/phone-login`)
  await clickIn('#phone')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  const phoneRows = await win.locator('.af-row[role=option] b').allInnerTexts()
  check(phoneRows.includes('alice@example.com') && !phoneRows.some((t) => t.includes('Ленина')), 'вход по телефону с сохранённым адресом показывает пароли, а не адрес: ' + JSON.stringify(phoneRows))

  // ---------- 2. Подавление ложных баннеров сохранения ----------
  console.log('E2E 2: подавление ложных баннеров PasswordBar')
  await open(`${SITE}/login-controls`)
  await inTab(`document.querySelector('#user').value = 'new@example.com'; document.querySelector('#pass').value = 'Temp-Pass-1!';`)
  await clickIn('#eye')
  await win.waitForTimeout(450)
  check((await win.locator('.pw-bar').count()) === 0, 'клик по кнопке-глазику (type=button) не вызывает «Сохранить пароль?»')
  await clickIn('#cancel')
  await win.waitForTimeout(450)
  check((await win.locator('.pw-bar').count()) === 0, 'клик по Cancel не вызывает «Сохранить пароль?»')

  await open(`${SITE}/otp-submit`)
  await inTab(`document.querySelector('#otp').value = '123456'; document.querySelector('#verify').click()`)
  await win.waitForTimeout(550)
  check((await win.locator('.pw-bar').count()) === 0, 'отправка маскированного OTP (one-time-code) не вызывает «Сохранить пароль?»')

  await open(`${SITE}/otp-submit`)
  await inTab(`document.querySelector('#pin').value = '654321'; document.querySelector('#verifyPin').click()`)
  await win.waitForTimeout(550)
  check((await win.locator('.pw-bar').count()) === 0, 'отправка короткого числового PIN не вызывает «Сохранить пароль?»')

  // ---------- 3. Повторный клик для смены аккаунта ----------
  console.log('E2E 3: повторный клик по заполненному логину для смены аккаунта')
  await open(`${SITE}/login`)
  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await win.locator('.af-row', { hasText: 'bob@example.com' }).click()
  await waitFor(async () => (await inTab('document.querySelector("#pass").value')) === 'B0b-Secret!', 'первое заполнение bob')
  await win.waitForTimeout(150)
  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  const reclickCount = await win.locator('.af-row[role=option]').count()
  check(reclickCount === 2, `повторный клик по заполненному #user показывает оба аккаунта (есть ${reclickCount})`)
  await win.locator('.af-row', { hasText: 'alice@example.com' }).click()
  await waitFor(async () => (await inTab('document.querySelector("#pass").value')) === 'Al1ce-Secret!', 'смена аккаунта на alice')
  check((await inTab('document.querySelector("#user").value')) === 'alice@example.com', 'логин переключён на alice@example.com')

  // ---------- 4. Закрытие меню (Escape, blur, Palette, Ctrl+T, SPA .remove()) ----------
  console.log('E2E 4: закрытие попапа во всех сценариях')
  await open(`${SITE}/login`)
  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await guestKeys(app, await wcId(), ['Escape'])
  await waitFor(async () => (await win.locator('.af-menu').count()) === 0, 'закрытие по Escape')
  check(true, 'попап закрылся по Escape')

  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await win.evaluate(() => window.dispatchEvent(new Event('blur')))
  await waitFor(async () => (await win.locator('.af-menu').count()) === 0, 'закрытие по window.blur')
  check(true, 'попап закрылся по host window.blur')

  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await command({ type: 'palette', withUrl: false })
  await win.waitForSelector('.cmd', { timeout: 5000 })
  check((await win.locator('.af-menu').count()) === 0, 'попап скрыт при открытии палитры')
  await win.keyboard.press('Escape')
  await win.waitForTimeout(300)
  check((await win.locator('.af-menu').count()) === 0, 'попап не воскресает после закрытия палитры')

  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await command({ type: 'new-tab' })
  await waitFor(async () => (await win.locator('.af-menu').count()) === 0, 'закрытие при Ctrl+T (new-tab)')
  check(true, 'попап закрылся при Ctrl+T (новая вкладка)')
  await command({ type: 'close-tab' })
  await win.waitForTimeout(300)

  await clickIn('#user')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await inTab('document.querySelector("#user").remove()')
  await waitFor(async () => (await win.locator('.af-menu').count()) === 0, 'закрытие при SPA input.remove()')
  check(true, 'попап закрылся при удалении поля из DOM (SPA .remove())')

  // ---------- 5. Зажим координат внутри webview ----------
  console.log('E2E 5: позиционирование и зажим координат')
  const fake = (channel, args) =>
    win.evaluate(([channel, args]) => document.querySelector('webview.wv.on').dispatchEvent(Object.assign(new Event('ipc-message'), { channel, args })), [channel, args])
  const dpr = await win.evaluate(() => devicePixelRatio)
  await fake('pw:show', [{ rect: { x: -120, y: 80, w: 260, h: 36 }, dpr, role: 'username', items: [{ id: 'f1', username: 'clamp@example.com', host: 'example.com' }] }])
  await win.waitForSelector('.af-menu', { timeout: 5000 })
  const clamped = await win.evaluate(() => {
    const m = document.querySelector('.af-menu').getBoundingClientRect()
    const w = document.querySelector('webview.wv.on').getBoundingClientRect()
    return { left: m.left, right: m.right, wLeft: w.left, wRight: w.right }
  })
  check(clamped.left >= clamped.wLeft + 7 && clamped.right <= clamped.wRight - 7, 'меню зажато внутри webview слева и справа: ' + JSON.stringify(clamped))
  await fake('pw:show', [{ rect: { x: 40, y: -200, w: 260, h: 36 }, dpr, role: 'username', items: [{ id: 'f2', username: 'off@example.com', host: 'example.com' }] }])
  await win.waitForTimeout(200)
  check((await win.locator('.af-menu').count()) === 0, 'меню не рисуется для поля вне видимой области webview')
  await fake('pw:hide', [])

  // ---------- 6. Запрет карт по небезопасному HTTP ----------
  console.log('E2E 6: запрет автозаполнения карт по небезопасному HTTP')
  if (INSECURE) {
    await open(`${INSECURE}/card`)
    await clickIn('#cc')
    await win.waitForTimeout(450)
    check((await win.locator('.af-menu').count()) === 0, `карта не предлагается на небезопасном ${INSECURE}`)
  }
  await open(`${CROSS}/card`)
  await clickIn('#cc')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  const cardText = await win.locator('.af-menu').textContent()
  check(cardText.includes('1111'), 'карта разрешена на localhost для локальной разработки и тестов')
  await guestKeys(app, await wcId(), ['Escape'])
  await waitFor(async () => (await win.locator('.af-menu').count()) === 0, 'закрытие меню карты')

  // ---------- 7. Изоляция PasswordBar по вкладкам ----------
  console.log('E2E 7: изоляция PasswordBar по вкладкам')
  await open(`${SITE}/login`)
  await inTab(`document.querySelector('#user').value = 'scoped@example.com'; document.querySelector('#pass').value = 'Sc0ped-Secret!'; document.querySelector('#go').click()`)
  await win.waitForSelector('.pw-bar:has-text("Сохранить пароль")', { timeout: 8000 })
  check(true, 'PasswordBar показался на вкладке входа')
  await command({ type: 'new-tab' })
  await win.waitForTimeout(300)
  check((await win.locator('.pw-bar').count()) === 0, 'PasswordBar не переносится на другую вкладку')
  await command({ type: 'close-tab' })
  await win.waitForSelector('.pw-bar:has-text("Сохранить пароль")', { timeout: 5000 })
  check(true, 'PasswordBar снова виден при возврате на исходную вкладку')
  await win.click('.pw-bar button:has-text("Не сейчас")')

  // ---------- 8. Защита от replay masakiFormPosition ----------
  console.log('E2E 8: защита от кликджекинга (replay masakiFormPosition)')
  await open(`${SITE}/replay`)
  const frameExec = async (code) =>
    app.evaluate(
      ({ webContents }, [id, code]) => webContents.fromId(id).mainFrame.framesInSubtree.find((f) => f.url.endsWith('/frame')).executeJavaScript(code, true),
      [await wcId(), code]
    )
  await waitFor(async () => (await frameExec('document.readyState').catch(() => '')) === 'complete', 'загрузка iframe /frame')
  await win.evaluate(() => {
    window.__replayPwShows = 0
    document.querySelector('webview.wv.on')?.addEventListener('ipc-message', (e) => {
      if (e.channel === 'pw:show') window.__replayPwShows++
    })
  })
  await frameExec('document.getElementById("user").focus();document.getElementById("user").dispatchEvent(new FocusEvent("focusin",{bubbles:true}));null')
  await win.waitForSelector('.af-menu', { timeout: 6000 })
  await win.waitForTimeout(500) // дождаться завершения 0.4s CSS-анимации pop перед замером boundingBox
  const legitBox = await win.locator('.af-menu').boundingBox()
  const showsBefore = await win.evaluate(() => window.__replayPwShows)
  const replayedLive = await inTab('window.replayCaptured()')
  check(replayedLive === true, 'родительская страница перехватила postMessage и попыталась воспроизвести nonce')
  await win.waitForTimeout(350)
  const afterLiveReplay = await win.locator('.af-menu').boundingBox()
  const showsAfterLive = await win.evaluate(() => window.__replayPwShows)
  check(
    showsBefore === 1 && showsAfterLive === 1 && afterLiveReplay && Math.abs(afterLiveReplay.x - legitBox.x) < 1 && Math.abs(afterLiveReplay.y - legitBox.y) < 1,
    'replay одноразового nonce отклонён и не сдвигает открытое меню'
  )
  await win.evaluate(() => window.dispatchEvent(new Event('blur')))
  await waitFor(async () => (await win.locator('.af-menu').count()) === 0, 'закрытие iframe-попапа перед replay')
  await inTab('window.replayCaptured()')
  await win.waitForTimeout(450)
  check((await win.locator('.af-menu').count()) === 0 && (await win.evaluate(() => window.__replayPwShows)) === 1, 'replay одноразового nonce после закрытия не открывает попап')
} catch (e) {
  failures.push(e.message)
  console.error('ОШИБКА:', e.message)
} finally {
  if (app) await app.close().catch(() => {})
  clearTimeout(watchdog)
  server1.closeAllConnections()
  server2.closeAllConnections()
  await new Promise((r) => server1.close(r))
  if (hasLoopback2) await new Promise((r) => server2.close(r))
  try {
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  } catch {
    // временный профиль освободится позже
  }
}

console.log(failures.length ? `\nПРОВАЛОВ: ${failures.length}` : '\nВсё прошло')
if (failures.length && logs.length) console.log(logs.slice(-30).join('\n'))
process.exit(failures.length ? 1 : 0)
