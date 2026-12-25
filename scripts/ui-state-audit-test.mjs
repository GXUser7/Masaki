// Wave 2 UI/State Audit Suite: unit + real Electron E2E checks for:
// (a) Google URL spoof rejection (google.attacker.com/search?q=bank.com)
// (b) malformed https:// + Palette '>' / SiteInfo never crashes UI
// (c) htmlFullscreen exits cleanly on Ctrl+W / Ctrl+Tab
// (d) single-item history delete persists across title update + Incognito records 0 history
// (e) SiteInfo «Очистить данные сайта» clears localStorage while keeping cookies
// (f) Tab Group integrity (middle-tab remove doesn't duplicate headers, 1-tab group move survives)
// (g) Escape closes Popover / PrintModal / Glance
// (h) Ctrl+Shift+F passes through to web page (not hijacked by FindBar)
// (i) TopDragHandle doesn't stick open on fast mouse sweep
//
// Run after build: node scripts/ui-state-audit-test.mjs
import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { transformWithEsbuild } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

async function loadTs(relative, customRequire) {
  const filename = path.join(root, 'src', relative)
  const code = (await transformWithEsbuild(fs.readFileSync(filename, 'utf8'), filename, { format: 'cjs', target: 'es2022' })).code
  const module = { exports: {} }
  vm.runInNewContext(
    code,
    {
      module,
      exports: module.exports,
      URL,
      URLSearchParams,
      console,
      Date,
      Intl,
      Math,
      Number,
      String,
      Set,
      Map,
      Array,
      Object,
      RegExp,
      Error,
      require: (id) => (customRequire ? customRequire(id) : require(id))
    },
    { filename }
  )
  return module.exports
}

// =========================================================================
// PART 1: Pure unit checks (fast, deterministic, no Electron needed)
// =========================================================================
console.log('--- Part 1: Unit checks ---')

const plain = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)))

// (a) Google URL spoof rejection + malformed URL safety
const urlMod = await loadTs('renderer/src/lib/url.ts')
assert.equal(urlMod.searchQueryOf('https://google.attacker.com/search?q=bank.com&udm=50'), null, 'spoofed google.attacker.com must not render query')
assert.equal(urlMod.searchQueryOf('https://x.google.evil.org/search?q=bank.com'), null, 'spoofed x.google.evil.org must not render query')
assert.equal(urlMod.searchQueryOf('http://www.google.com/search?q=bank.com'), null, 'plain http google.com must not spoof search label')
assert.equal(urlMod.searchQueryOf('https://google.github.io/search?q=bank.com'), null, 'private PSL google.github.io must not spoof')
assert.deepEqual(plain(urlMod.searchQueryOf('https://www.google.com/search?q=masaki')), { q: 'masaki', ai: false }, 'legit google.com search works')
assert.deepEqual(plain(urlMod.searchQueryOf('https://www.google.co.uk/search?q=ai&udm=50')), { q: 'ai', ai: true }, 'legit google.co.uk AI Mode works')
assert.equal(urlMod.originOf('https://'), '', 'originOf handles malformed https:// safely')
assert.equal(urlMod.originOf('http://foo:bar'), '', 'originOf handles malformed port safely')
assert.equal(urlMod.originOf('https://example.com/path'), 'https://example.com', 'originOf returns valid origin')
assert.ok(urlMod.resolveInput('https://', false).startsWith('https://www.google.com/search?q='), 'malformed https:// falls back to search')
console.log('OK (a/b-unit): Google spoof rejected & malformed URLs safely handled')

// (h-unit) Shortcuts: Ctrl+Shift+F/K/E/L/U/Digit1..9 must return null so web apps keep them
const scMod = await loadTs('shared/shortcuts.ts')
const baseKey = { ctrl: true, shift: true, alt: false, meta: false }
for (const code of ['KeyF', 'KeyK', 'KeyE', 'KeyL', 'KeyU', 'Digit1', 'Digit5', 'Digit9']) {
  assert.equal(scMod.commandFor({ ...baseKey, code }), null, `Ctrl+Shift+${code} must pass through`)
}
assert.deepEqual(plain(scMod.commandFor({ ctrl: true, shift: false, alt: false, meta: false, code: 'KeyF' })), { type: 'find' }, 'Ctrl+F opens find')
assert.deepEqual(plain(scMod.commandFor({ ctrl: true, shift: false, alt: false, meta: false, code: 'Digit1' })), { type: 'tab-index', index: 0 }, 'Ctrl+1 switches tab')
console.log('OK (h-unit): Ctrl+Shift+F/K/E/L/U/1..9 pass through to web apps')

// Extra unit checks: favoriteFolders trim normalization + feed DST-safe calendar yesterday
const favMod = await loadTs('renderer/src/lib/favoriteFolders.ts', (id) => {
  if (id === './shapes') return { shapeCycle: ['cookie9', 'sunny8', 'clover4', 'flower6'] }
  if (id === './reorder') return { tileKeys: (items) => items.map((_, i) => 'k' + i) }
  return require(id)
})
const messyFavs = [
  { title: 'A', url: 'https://a.test/', folder: '  Работа  ' },
  { title: 'B', url: 'https://b.test/', folder: 'Работа' },
  { title: 'C', url: 'https://c.test/', folder: '   ' }
]
assert.deepEqual(plain(favMod.folderNames(messyFavs)), ['Работа'])
const groups = favMod.favoriteGroups(messyFavs)
assert.equal(groups.length, 2, 'trimmed folder groups together and whitespace-only is ungrouped')
assert.equal(groups[0].entries.length, 2)
assert.equal(groups[1].folder, undefined)
assert.equal(favMod.renameFavoriteFolder(messyFavs, 'Работа', 'Дела').filter((x) => x.folder === 'Дела').length, 2)
assert.equal(favMod.deleteFavoriteFolder(messyFavs, 'Работа').length, 1)
assert.equal(favMod.ungroupFavoriteFolder(messyFavs, 'Работа').filter((x) => x.folder === 'Работа').length, 0)

const feedMod = await loadTs('renderer/src/lib/feed.ts')
const todayStart = feedMod.startOfDay(Date.now())
const calYesterday = new Date(todayStart)
calYesterday.setDate(calYesterday.getDate() - 1)
calYesterday.setHours(0, 0, 0, 0)
assert.equal(feedMod.dayLabel(calYesterday.getTime(), todayStart)[0], 'Вчера')
assert.equal(feedMod.periodRange('yesterday', Date.now())[0], calYesterday.getTime())
console.log('OK (extra-unit): favoriteFolders normalization & feed.ts calendar yesterday')
if (process.argv.includes('--unit-only')) process.exit(0)

// =========================================================================
// PART 2: Real Electron E2E checks (a)-(i)
// =========================================================================
console.log('--- Part 2: Electron E2E checks ---')

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-ui-state-audit-'))
const incogProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-ui-state-incog-'))
const server = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://127.0.0.1')
  const p = u.pathname
  res.setHeader('content-type', 'text/html; charset=utf-8')
  res.setHeader('cache-control', 'no-store')
  if (p === '/title-change') {
    return res.end(`<!doctype html><meta charset="utf-8"><title>Initial Title</title>
      <body style="background:#152221;color:#e2f1e9;font:18px sans-serif;padding:30px">
        <h1>History Title Update</h1>
        <script>setTimeout(() => { document.title = 'Updated Title After Load' }, 250)</script>
      </body>`)
  }
  if (p === '/site-data') {
    res.setHeader('set-cookie', 'keepme=still_here; Path=/; Max-Age=3600')
    return res.end(`<!doctype html><meta charset="utf-8"><title>Site Data Test</title>
      <body style="background:#152221;color:#e2f1e9;font:18px sans-serif;padding:30px">
        <h1>Site Data</h1>
        <script>localStorage.setItem('lsKey', 'should-be-cleared')</script>
      </body>`)
  }
  if (p === '/shortcuts') {
    return res.end(`<!doctype html><meta charset="utf-8"><title>Shortcuts Pass-through</title>
      <body style="background:#152221;color:#e2f1e9;font:18px sans-serif;padding:30px">
        <h1>Shortcuts</h1>
        <input id="box" autofocus value="ready">
        <script>
          window.__keys = []
          window.addEventListener('keydown', (e) => {
            window.__keys.push({ code: e.code, ctrl: e.ctrlKey, shift: e.shiftKey })
          })
        </script>
      </body>`)
  }
  if (p === '/fullscreen') {
    return res.end(`<!doctype html><meta charset="utf-8"><title>FS Page</title>
      <body style="background:#152221;color:#e2f1e9;font:18px sans-serif;padding:30px">
        <div id="fsbox" style="width:200px;height:120px;background:#2a4">Fullscreen target</div>
      </body>`)
  }
  if (p === '/glance-host') {
    return res.end(`<!doctype html><meta charset="utf-8"><title>Glance Host</title>
      <body style="background:#152221;color:#e2f1e9;font:18px sans-serif;padding:30px">
        <a id="glink" href="/tab-a">Open in Glance</a>
      </body>`)
  }
  return res.end(`<!doctype html><meta charset="utf-8"><title>Page ${p.slice(1) || 'root'}</title>
    <body style="background:#152221;color:#e2f1e9;font:18px sans-serif;padding:30px"><h1>${p}</h1></body>`)
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const baseLocalhost = `http://localhost:${server.address().port}`

fs.writeFileSync(
  path.join(profile, 'settings.json'),
  JSON.stringify({ sidebarCollapsed: false, sleepAfter: 0, addons: { adblock: { enabled: false } } })
)

let app
let page
let mainId
let incogApp
const errors = []
const watchdog = setTimeout(() => {
  console.error('TIMEOUT: ui-state-audit-test exceeded 150s')
  app?.process().kill()
  incogApp?.process().kill()
  process.exit(1)
}, 150_000)

async function waitFor(fn, label, ms = 12_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 70))
  }
  throw new Error('Timed out waiting for: ' + label)
}

async function launchMain() {
  const env = { ...process.env, MASAKI_PROFILE: profile, MASAKI_TEST_HEADLESS: '1', MASAKI_TEST_INACTIVE: '1' }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: [root], cwd: root, env, colorScheme: null, timeout: 60_000 })
  page = await app.firstWindow()
  page.on('pageerror', (e) => errors.push(e.message))
  mainId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id)
  await page.waitForSelector('.tablist', { timeout: 20_000 })
}

const command = (c) => app.evaluate(({ BrowserWindow }, [id, c]) => BrowserWindow.fromId(id).webContents.send('command', c), [mainId, c])
const activeWcId = () => page.evaluate(() => document.querySelector('webview.wv.on')?.getWebContentsId())
const inGuest = async (code) => app.evaluate(({ webContents }, [id, code]) => webContents.fromId(id).executeJavaScript(code, true), [await activeWcId(), code])

async function openUrl(url) {
  await command({ type: 'open-url', url })
  await waitFor(async () => {
    try {
      return (await inGuest('location.href')) === url && (await inGuest('document.readyState')) === 'complete'
    } catch {
      return false
    }
  }, 'open ' + url)
}

try {
  await launchMain()

  // (a) E2E: Spoofed Google URL displays real host in AddressLabel, never attacker's q param
  await app.evaluate(({ session }) => {
    session.fromPartition('persist:frost').protocol.handle('https', (req) => {
      const u = new URL(req.url)
      if (u.hostname === 'google.attacker.com') {
        return new Response('<!doctype html><meta charset="utf-8"><title>Spoof</title><h1>Spoof</h1>', {
          headers: { 'content-type': 'text/html; charset=utf-8' }
        })
      }
      return fetch(req)
    })
  })
  await openUrl('https://google.attacker.com/search?q=bank.com&udm=50')
  await waitFor(async () => (await page.locator('.abar-side .addr-t').innerText()).includes('google.attacker.com'), 'spoofed host shown in address bar')
  const shownAddr = await page.locator('.abar-side .addr-t').innerText()
  assert.ok(shownAddr.includes('google.attacker.com'), 'real hostname shown: ' + shownAddr)
  console.log('OK (a-e2e): google.attacker.com/search?q=bank.com shows real host in AddressBar')

  // (b) E2E: Malformed 'https://' in Palette + '>' command mode + SiteInfo never crashes React UI
  const palInput = page.locator('.cmd input:not([type="file"])')
  await command({ type: 'palette', withUrl: false })
  await palInput.waitFor()
  await palInput.fill('https://')
  await page.keyboard.press('Enter')
  await page.waitForTimeout(400)
  await command({ type: 'palette', withUrl: false })
  await palInput.waitFor()
  await palInput.fill('>')
  await page.waitForTimeout(300)
  assert.ok((await page.locator('.cmd .row').count()) > 0, 'Palette command mode renders without crashing')
  await page.keyboard.press('Escape')
  await waitFor(() => page.locator('.cmd').count().then((n) => n === 0), 'palette closed')
  assert.equal(errors.length, 0, 'no pageerror after malformed URL + palette >')
  console.log('OK (b-e2e): malformed https:// + Palette > does not crash UI')

  // (c) E2E: htmlFullscreen exits cleanly on Ctrl+Tab and Ctrl+W
  await openUrl(base + '/fullscreen')
  await openUrl(base + '/tab-b')
  await page.locator('.tab-main').filter({ hasText: 'FS Page' }).first().click()
  await waitFor(async () => (await inGuest('location.pathname')) === '/fullscreen', 'back to FS tab')
  await inGuest('document.getElementById("fsbox").requestFullscreen().catch(() => {})')
  await waitFor(() => page.locator('.app.htmlfs').count().then((n) => n === 1), 'entered htmlFullscreen')
  await command({ type: 'next-tab' })
  await waitFor(() => page.locator('.app.htmlfs').count().then((n) => n === 0), 'htmlFullscreen cleared on tab switch')
  await page.locator('.tab-main').filter({ hasText: 'FS Page' }).first().click()
  await inGuest('document.getElementById("fsbox").requestFullscreen().catch(() => {})')
  await waitFor(() => page.locator('.app.htmlfs').count().then((n) => n === 1), 're-entered htmlFullscreen')
  await command({ type: 'close-tab' })
  await waitFor(() => page.locator('.app.htmlfs').count().then((n) => n === 0), 'htmlFullscreen cleared on Ctrl+W close')
  console.log('OK (c-e2e): htmlFullscreen exits cleanly on tab switch and tab close')

  // (e) E2E: SiteInfo «Очистить данные сайта» clears localStorage while keeping cookies
  await openUrl(baseLocalhost + '/site-data')
  assert.equal(await inGuest('localStorage.getItem("lsKey")'), 'should-be-cleared', 'localStorage seeded')
  const cookiesBefore = await app.evaluate(({ session }) => session.fromPartition('persist:frost').cookies.get({ name: 'keepme' }))
  assert.equal(cookiesBefore.length, 1, 'cookie seeded')
  await page.locator('.abar-side .a-lock').click()
  await page.waitForSelector('.site-info')
  await page.locator('.site-info button').filter({ hasText: 'Очистить данные сайта' }).click()
  await waitFor(
    () => page.locator('.site-info button').filter({ hasText: 'Данные сайта очищены' }).count().then((n) => n === 1),
    'site data cleared state'
  )
  await waitFor(async () => (await inGuest('localStorage.getItem("lsKey")')) === null, 'localStorage cleared')
  const cookiesAfter = await app.evaluate(({ session }) => session.fromPartition('persist:frost').cookies.get({ name: 'keepme' }))
  assert.equal(cookiesAfter.length, 1, 'cookie preserved after Очистить данные сайта')
  await page.keyboard.press('Escape')
  await waitFor(() => page.locator('.site-info').count().then((n) => n === 0), 'SiteInfo closed by Escape')
  console.log('OK (e-e2e): SiteInfo clears localStorage while preserving cookies')

  // (f) E2E: Tab Group integrity — middle tab remove doesn't duplicate headers; 1-tab group move survives
  await openUrl(base + '/grp-a')
  await openUrl(base + '/grp-b')
  await openUrl(base + '/grp-c')
  const tabByTitle = (t) => page.locator('.side .tab').filter({ hasText: t }).first()
  await tabByTitle('Page grp-a').click({ button: 'right' })
  await page.locator('.cmenu .cm-item', { hasText: 'В новую группу' }).click()
  await page.waitForSelector('.side .grp')
  await tabByTitle('Page grp-b').click({ button: 'right' })
  await page.locator('.cmenu .cm-item', { hasText: 'В группу «Группа 1»' }).click()
  await tabByTitle('Page grp-c').click({ button: 'right' })
  await page.locator('.cmenu .cm-item', { hasText: 'В группу «Группа 1»' }).click()
  assert.equal(await page.locator('.side .grp').count(), 1, 'one header for 3-tab group')
  // Remove middle tab B from group -> still exactly ONE header for Group 1!
  await tabByTitle('Page grp-b').click({ button: 'right' })
  await page.locator('.cmenu .cm-item', { hasText: 'Убрать из группы' }).click()
  await page.waitForTimeout(200)
  assert.equal(await page.locator('.side .grp').count(), 1, 'removing middle tab must not split group into 2 duplicate headers')
  // 1-tab group move via Ctrl+Shift+PageDown / PageUp past an ungrouped tab survives
  await openUrl(base + '/grp-d')
  await tabByTitle('Page grp-b').click({ button: 'right' })
  await page.locator('.cmenu .cm-item', { hasText: 'В новую группу' }).click()
  await waitFor(() => page.locator('.side .grp').count().then((n) => n === 2), 'second 1-tab group created')
  await tabByTitle('Page grp-b').click()
  await command({ type: 'move-tab', delta: 1 })
  await page.waitForTimeout(200)
  assert.equal(await page.locator('.side .grp').count(), 2, '1-tab group survives move-tab past ungrouped tab')
  console.log('OK (f-e2e): Tab Group integrity preserved on middle removal & 1-tab group move')

  // (g) E2E: Escape closes Popover, PrintModal, and Glance even when focus is in renderer UI
  await page.locator('.side .ib[aria-label="Меню"]').click()
  await page.waitForSelector('.pop.menu')
  await page.keyboard.press('Escape')
  await waitFor(() => page.locator('.pop.menu').count().then((n) => n === 0), 'Escape closed Popover')

  await openUrl(base + '/glance-host')
  await command({ type: 'print' })
  await page.waitForSelector('.pr-modal')
  await page.locator('.pr-modal').click({ position: { x: 20, y: 20 } })
  await page.keyboard.press('Escape')
  await waitFor(() => page.locator('.pr-modal').count().then((n) => n === 0), 'Escape closed PrintModal')

  await inGuest(`document.getElementById('glink').dispatchEvent(new MouseEvent('click', { altKey: true, bubbles: true, cancelable: true }))`)
  await page.waitForSelector('.gl-card')
  await page.locator('.gl-bar .gl-open').focus()
  await page.keyboard.press('Escape')
  await waitFor(() => page.locator('.gl-card').count().then((n) => n === 0), 'Escape closed Glance from header focus')
  console.log('OK (g-e2e): Escape closes Popover, PrintModal, and Glance')

  // (h) E2E: Ctrl+Shift+F passes through to web page without opening FindBar
  await openUrl(base + '/shortcuts')
  const scWcId = await activeWcId()
  await app.evaluate(async ({ webContents }, id) => {
    const wc = webContents.fromId(id)
    wc.focus()
    const d = wc.debugger
    d.attach('1.3')
    try {
      // modifiers: 2 (Ctrl) | 8 (Shift) = 10
      const ev = { key: 'F', code: 'KeyF', windowsVirtualKeyCode: 70, nativeVirtualKeyCode: 70, modifiers: 10 }
      await d.sendCommand('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...ev })
      await d.sendCommand('Input.dispatchKeyEvent', { type: 'keyUp', ...ev })
    } finally {
      d.detach()
    }
  }, scWcId)
  await page.waitForTimeout(300)
  assert.equal(await page.locator('.findbar').count(), 0, 'Ctrl+Shift+F must NOT open FindBar')
  const receivedKeys = await inGuest('window.__keys')
  assert.ok(receivedKeys.some((k) => k.code === 'KeyF' && k.ctrl && k.shift), 'Ctrl+Shift+F reached web page: ' + JSON.stringify(receivedKeys))
  console.log('OK (h-e2e): Ctrl+Shift+F passes through to web page')

  // (i) E2E: TopDragHandle does not stick open when mouse sweeps fast into webview
  // ContextBridge exposes window.masaki frozen, so intercept the main-process 'cursor' IPC instead.
  await app.evaluate(({ ipcMain }) => {
    ipcMain.removeHandler('cursor')
    ipcMain.handle('cursor', () => ({ x: 500, y: 400 }))
  })
  await page.locator('.top-drag-hit').dispatchEvent('pointerenter')
  await page.waitForTimeout(250)
  await waitFor(() => page.locator('.top-drag.open').count().then((n) => n === 0), 'TopDragHandle auto-closes when OS cursor is outside bar', 3000)
  console.log('OK (i-e2e): TopDragHandle closes immediately instead of sticking open')

  // (d) E2E: Single-item history deletion persists across title update AND restart
  await openUrl(base + '/title-change')
  await waitFor(async () => (await inGuest('document.title')) === 'Updated Title After Load', 'page title updated')
  await page.waitForTimeout(500)
  await command({ type: 'history' })
  await page.waitForSelector('.dlp-row')
  const targetRow = page.locator('.dlp-row').filter({ hasText: 'Updated Title After Load' }).first()
  await targetRow.waitFor()
  await targetRow.locator('button[aria-label="Убрать из истории"]').click()
  await waitFor(
    () => page.locator('.dlp-row').filter({ hasText: 'Updated Title After Load' }).count().then((n) => n === 0),
    'history row removed in UI'
  )
  await page.waitForTimeout(400)
  // Restart Masaki on the same profile and confirm deleted item does NOT resurrect
  await app.close()
  app = null
  await launchMain()
  const histAfterRestart = await page.evaluate(() => window.masaki.history.list())
  assert.equal(
    histAfterRestart.some((h) => h.url === base + '/title-change'),
    false,
    'deleted history entry must not resurrect after restart: ' + JSON.stringify(histAfterRestart)
  )
  await app.close()
  app = null

  // (d-incognito) Incognito records 0 history entries in renderer store & main
  const incogEnv = { ...process.env, MASAKI_PROFILE: incogProfile, MASAKI_TEST_HEADLESS: '1', MASAKI_TEST_INACTIVE: '1' }
  delete incogEnv.ELECTRON_RUN_AS_NODE
  incogApp = await electron.launch({ args: [root, '--incognito', base + '/title-change'], cwd: root, env: incogEnv, colorScheme: null, timeout: 60_000 })
  const incogPage = await incogApp.firstWindow()
  incogPage.on('pageerror', (e) => errors.push('incog: ' + e.message))
  await incogPage.waitForSelector('webview.wv.on', { timeout: 20_000 })
  await incogPage.waitForTimeout(1200)
  const incogMainHist = await incogPage.evaluate(() => window.masaki.history.list())
  assert.equal(incogMainHist.length, 0, 'Incognito main history must be empty')
  await incogApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.send('command', { type: 'history' }))
  await incogPage.waitForSelector('.dlp')
  assert.equal(await incogPage.locator('.dlp-row').count(), 0, 'Incognito renderer history page must show 0 entries')
  await incogApp.close()
  incogApp = null
  console.log('OK (d-e2e): single-item history delete persists across title update & restart; Incognito records 0 history')

  assert.deepEqual(errors, [], 'zero UI pageerrors across all scenarios')
  console.log('ui-state-audit-test: ALL CHECKS PASSED')
} finally {
  clearTimeout(watchdog)
  await app?.close().catch(() => {})
  await incogApp?.close().catch(() => {})
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  fs.rmSync(incogProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
}
