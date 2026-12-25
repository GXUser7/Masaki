// Аудит Wave 2 (main-core): безопасность IPC, allowlist команд, защита от дедлоков и гонок.
// Запуск: node scripts/main-security-deadlocks-test.mjs (unit + E2E; --unit-only для быстрой проверки без сборки).
import { _electron as electron } from 'playwright'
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
const unitOnly = process.argv.includes('--unit-only')

async function loadTs(relative, customRequire) {
  const filename = path.join(root, 'src', relative + '.ts')
  const code = (await transformWithEsbuild(fs.readFileSync(filename, 'utf8'), filename, { format: 'cjs', target: 'es2022' })).code
  const mod = { exports: {} }
  vm.runInNewContext(
    code,
    {
      module: mod,
      exports: mod.exports,
      Buffer,
      URL,
      URLSearchParams,
      process,
      console,
      setTimeout,
      clearTimeout,
      setImmediate,
      clearImmediate,
      AbortController,
      AbortSignal,
      ReadableStream,
      ByteLengthQueuingStrategy,
      require(id) {
        const hit = customRequire?.(id)
        if (hit !== undefined) return hit
        return require(id)
      }
    },
    { filename }
  )
  return mod.exports
}

// =====================================================================
// ЧАСТЬ 1: Юнит-тесты модулей (downloads, externalProtocols, chromeImport, devices, tabMemory)
// =====================================================================

async function runUnitTests() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-main-sec-unit-'))
  try {
    // --- (c) listDownloads concurrent mutation safety ---
    {
      const dlDir = path.join(tmp, 'downloads')
      const extDir = path.join(tmp, 'external')
      fs.mkdirSync(dlDir, { recursive: true })
      fs.mkdirSync(extDir, { recursive: true })
      const f1 = path.join(extDir, 'a.bin')
      const f2 = path.join(extDir, 'b.bin')
      fs.writeFileSync(f1, '1')
      fs.writeFileSync(f2, '2')

      const origAccess = fs.promises.access.bind(fs.promises)
      let triggerMutation = null
      const patchedFs = {
        ...fs,
        promises: {
          ...fs.promises,
          access: async (p, mode) => {
            if (triggerMutation) {
              const fn = triggerMutation
              triggerMutation = null
              fn()
            }
            return origAccess(p, mode)
          }
        }
      }
      const savedDownloads = [
        { id: 'd1', filename: 'a.bin', url: 'https://example.test/a.bin', path: f1, state: 'completed', canCancel: false, paused: false, canResume: false, received: 1, total: 1, startedAt: 10 },
        { id: 'd2', filename: 'b.bin', url: 'https://example.test/b.bin', path: f2, state: 'completed', canCancel: false, paused: false, canResume: false, received: 1, total: 1, startedAt: 20 }
      ]
      const dl = await loadTs('main/downloads', (id) => {
        if (id === 'electron') return { app: { getPath: () => dlDir }, nativeImage: {} }
        if (id === 'fs') return patchedFs
        if (id === './store') return { JsonFile: class { async read() { return savedDownloads } write() {} flushSync() {} } }
      })
      await dl.initDownloads({ send() {}, completed() {} })
      // Во время await fs.promises.access очищаем и переписываем live-массив `list` — listDownloads не должен упасть.
      triggerMutation = () => {
        dl.clearDownloads()
        dl.startCustomDownload({ filename: 'live.bin', url: 'https://example.test/live.bin', onCancel() {} })
      }
      const listed = await dl.listDownloads()
      assert.equal(listed.length, 2)
      assert.equal(listed[0].id, 'd1')
      assert.equal(listed[0].exists, true)
      assert.equal(listed[1].id, 'd2')
      assert.equal(listed[1].exists, true)
      console.log('OK [unit (c)]: listDownloads устойчив к конкурентным мутациям list через await')
    }

    // --- (d) externalProtocols blocks ms-officecmd:, ms-appinstaller:, leading-whitespace bypass ---
    {
      const emitted = []
      const ep = await loadTs('main/externalProtocols', (id) => {
        if (id === 'electron') return { app: { getApplicationNameForProtocol: () => 'App' }, shell: { openExternal: async () => {} } }
        if (id === './apps') return { webHandlerFor: () => null }
      })
      ep.initExternalProtocols((ch, payload) => emitted.push([ch, payload]))
      const fakeWc = Object.assign(new EventEmitter(), {
        id: 55,
        isDestroyed: () => false,
        mainFrame: { origin: 'https://example.test' },
        hostWebContents: null
      })

      for (const dangerous of [
        'ms-officecmd:ofe|u|https://evil.test/x.docx',
        'ms-appinstaller:?source=https://evil.test/app.appinstaller',
        'ms-word:ofe|u|https://evil.test/x.docx',
        'ms-excel:ofe|u|https://evil.test/x.xlsx',
        'ms-powerpoint:ofe|u|https://evil.test/x.pptx',
        'ms-windows-store://pdp/?productid=1',
        'ms-settings:windowsupdate',
        'ms-cxh://foo',
        'search:query=test',
        'mhtml:http://evil.test/x',
        'hcp://services/subsite',
        'smb://evil.test/share',
        'ldap://evil.test/dc=x',
        'ftp://evil.test/file',
        '   ms-officecmd:ofe|u|https://evil.test/space.docx',
        '\t\nms-appinstaller:?source=https://evil.test/ws',
        '  \t tg://resolve?domain=obfuscated'
      ]) {
        assert.equal(ep.externalScheme(dangerous), null, `externalScheme должен отклонять ${JSON.stringify(dangerous)}`)
        const blocked = ep.requestExternal(fakeWc, dangerous)
        assert.equal(blocked, true, `requestExternal должен перехватывать и блокировать ${JSON.stringify(dangerous)}`)
      }
      assert.equal(emitted.length, 0, 'заблокированные и пробельные схемы не должны показывать плашку запуска ОС')

      // Нормальная внешняя схема с iframe origin показывает origin самого iframe, а render-process-gone её закрывает.
      const iframe = { detached: false, origin: 'https://sub.example.test' }
      assert.equal(ep.requestExternal(fakeWc, 'tg://resolve?domain=ok', iframe), true)
      assert.equal(emitted.length, 1)
      assert.equal(emitted[0][0], 'permission')
      assert.equal(emitted[0][1].origin, 'https://sub.example.test')
      fakeWc.emit('render-process-gone')
      assert.equal(emitted.length, 2)
      assert.equal(emitted[1][0], 'permission-dismiss')
      console.log('OK [unit (d)]: externalProtocols блокирует опасные схемы Windows и пробельные обходы, показывает origin фрейма и чистится на crash')
    }

    // --- (e) chromeImport rejects ../ traversal ---
    {
      const chromeRoot = path.join(tmp, 'chrome-root')
      const outside = path.join(tmp, 'secret-outside')
      fs.mkdirSync(path.join(chromeRoot, 'Default'), { recursive: true })
      fs.mkdirSync(outside, { recursive: true })
      fs.writeFileSync(
        path.join(outside, 'Bookmarks'),
        JSON.stringify({ roots: { bookmark_bar: { children: [{ type: 'url', name: 'Leak', url: 'https://secret.test/' }] } } })
      )
      fs.writeFileSync(
        path.join(outside, 'Preferences'),
        JSON.stringify({ custom_links: { list: [{ title: 'Leak', url: 'https://secret.test/' }] } })
      )
      fs.writeFileSync(path.join(outside, 'History'), 'not-a-db')

      const prevEnv = process.env.MASAKI_CHROME_DIR
      process.env.MASAKI_CHROME_DIR = chromeRoot
      try {
        const ci = await loadTs('main/chromeImport')
        for (const bad of ['../secret-outside', '..\\secret-outside', 'Default/../secret-outside', '.', '..', '', 'a/b', 'a\\b']) {
          assert.equal(ci.safeChromeProfileDir(bad), null, `safeChromeProfileDir должен отклонить ${JSON.stringify(bad)}`)
          assert.equal(ci.chromeBookmarks(bad).length, 0, `chromeBookmarks не должен читать ${JSON.stringify(bad)}`)
          assert.equal(ci.chromeShortcuts(bad).length, 0, `chromeShortcuts не должен читать ${JSON.stringify(bad)}`)
          await assert.rejects(() => ci.chromeHistory(bad, 10), /Некорректный профиль Chrome/)
        }
        assert.equal(ci.safeChromeProfileDir('Default'), path.resolve(chromeRoot, 'Default'))
      } finally {
        if (prevEnv === undefined) delete process.env.MASAKI_CHROME_DIR
        else process.env.MASAKI_CHROME_DIR = prevEnv
      }
      console.log('OK [unit (e)]: chromeImport отклоняет ../ и любые многосегментные пути')
    }

    // --- (f) devices.ts popup window answer succeeds & closed-tab cleanup emits dismiss ---
    {
      const ses = new EventEmitter()
      ses.setDisplayMediaRequestHandler = (fn) => { ses._displayHandler = fn }
      const appBus = new EventEmitter()
      const handlers = new Map()
      const listeners = new Map()
      const uiSent = []
      const mainFrame = {}
      const mainUi = Object.assign(new EventEmitter(), {
        id: 1,
        mainFrame,
        isDestroyed: () => false,
        send: (ch, payload) => uiSent.push([ch, payload])
      })
      const wcMap = new Map()
      const devices = await loadTs('main/devices', (id) => {
        if (id === 'electron') {
          return {
            app: appBus,
            session: { fromPartition: () => ses },
            ipcMain: {
              handle: (ch, fn) => handlers.set(ch, fn),
              on: (ch, fn) => listeners.set(ch, fn)
            },
            webContents: {
              fromId: (id) => wcMap.get(id),
              fromFrame: (f) => f?._wc
            },
            desktopCapturer: { getSources: async () => [{ id: 'screen:0:0', name: 'Screen 1', display_id: '1', thumbnail: { isEmpty: () => true } }] },
            screen: { getAllDisplays: () => [{ id: 1, label: 'Main', bounds: { width: 1920, height: 1080 }, scaleFactor: 1 }], getPrimaryDisplay: () => ({ id: 1 }) }
          }
        }
      })
      devices.initDevices('test-part', {
        ui: (ch, payload) => uiSent.push([ch, payload]),
        defaultUi: () => mainUi,
        hasWindow: () => true,
        isInTray: () => false,
        isUi: (s) => s === mainUi
      })

      // 1) Popup window (hostWebContents === undefined) HTTP auth answer must succeed!
      const popupWc = Object.assign(new EventEmitter(), {
        id: 201,
        session: ses,
        hostWebContents: undefined,
        isDestroyed: () => false,
        getURL: () => 'https://popup.example.test/'
      })
      wcMap.set(201, popupWc)
      let authResult = null
      let authPrevented = false
      appBus.emit(
        'login',
        { preventDefault: () => { authPrevented = true } },
        popupWc,
        {},
        { host: 'popup.example.test', port: 443, realm: 'Popup', isProxy: false },
        (u, p) => { authResult = { u, p } }
      )
      assert.equal(authPrevented, true)
      const askMsg = uiSent.find(([ch]) => ch === 'auth-ask')
      assert.equal(askMsg[0], 'auth-ask', 'popup auth-ask доставлен mainUi')
      listeners.get('auth:answer')({ sender: mainUi, senderFrame: mainFrame }, askMsg[1].id, 'alice', 'pw123')
      assert.equal(authResult?.u, 'alice', 'ответ на HTTP-вход в popup-окне должен дойти до callback (user)')
      assert.equal(authResult?.p, 'pw123', 'ответ на HTTP-вход в popup-окне должен дойти до callback (pass)')

      // 2) Closed tab emits auth-dismiss and invokes callback() without hanging!
      const tabWc = Object.assign(new EventEmitter(), {
        id: 202,
        session: ses,
        hostWebContents: mainUi,
        isDestroyed: () => false,
        getURL: () => 'https://tab.example.test/'
      })
      wcMap.set(202, tabWc)
      let closedAuthCalls = 0
      appBus.emit(
        'login',
        { preventDefault() {} },
        tabWc,
        {},
        { host: 'tab.example.test', port: 443, realm: 'Tab', isProxy: false },
        (u, p) => { closedAuthCalls++; assert.equal(u, undefined); assert.equal(p, undefined) }
      )
      const tabAsk = uiSent.findLast(([ch]) => ch === 'auth-ask')
      tabWc.emit('destroyed')
      assert.equal(closedAuthCalls, 1, 'закрытие вкладки вызывает callback отказа ровно 1 раз')
      assert.ok(uiSent.some(([ch, id]) => ch === 'auth-dismiss' && id === tabAsk[1].id), 'закрытие вкладки шлёт auth-dismiss')

      // 3) Bluetooth: 0 devices on tick 1 must NOT abort; tick 2 updates single ask in-place!
      const btWc = Object.assign(new EventEmitter(), {
        id: 203,
        session: ses,
        hostWebContents: mainUi,
        isDestroyed: () => false,
        getURL: () => 'https://ble.example.test/'
      })
      wcMap.set(203, btWc)
      appBus.emit('web-contents-created', {}, btWc)
      let cb1Called = false
      let cb2Choice = null
      btWc.emit('select-bluetooth-device', { preventDefault() {} }, [], () => { cb1Called = true })
      assert.equal(cb1Called, false, '0 устройств на 1-м тике Bluetooth не должно обрывать скан')
      const btAsk1 = uiSent.findLast(([ch]) => ch === 'device-ask')[1]
      btWc.emit('select-bluetooth-device', { preventDefault() {} }, [{ deviceId: 'ble-1', deviceName: 'Headset' }], (id) => { cb2Choice = id })
      const btAsk2 = uiSent.findLast(([ch]) => ch === 'device-ask')[1]
      assert.equal(btAsk2.id, btAsk1.id, 'повторный тик Bluetooth обновляет то же окно на месте, без шторма модалок')
      listeners.get('device:answer')({ sender: mainUi, senderFrame: mainFrame }, btAsk2.id, 'ble-1')
      assert.equal(cb2Choice, 'ble-1')

      // 4) Display capture emits display-dismiss on guest crash
      const dispWc = Object.assign(new EventEmitter(), {
        id: 204,
        session: ses,
        hostWebContents: mainUi,
        isDestroyed: () => false
      })
      wcMap.set(204, dispWc)
      let dispRes = 'unset'
      ses._displayHandler({ securityOrigin: 'https://meet.test', audioRequested: false, frame: { _wc: dispWc } }, (r) => { dispRes = r })
      await new Promise((r) => setTimeout(r, 20))
      const dispAsk = uiSent.findLast(([ch]) => ch === 'display-ask')[1]
      dispWc.emit('render-process-gone')
      assert.equal(dispRes, null)
      assert.ok(uiSent.some(([ch, id]) => ch === 'display-dismiss' && id === dispAsk.id), 'краш вкладки шлёт display-dismiss')
      console.log('OK [unit (f)]: devices.ts отвечает popup-окнам, шлёт dismiss при закрытии/краше и обновляет Bluetooth на месте')
    }

    // --- (h) tabMemory concurrent attach queue doesn't clobber two simultaneous waking tabs ---
    {
      const restoredCalls = []
      const tm = await loadTs('main/tabMemory', (id) => {
        if (id === 'electron') return { ipcMain: { on() {}, handle() {} }, webContents: { fromId: () => null } }
        if (id === './downloads') return { tabHasDownload: () => false }
      })
      const makeHost = () => ({ id: Math.random() })
      const hostA = makeHost()
      const hostB = makeHost()
      const makeGuest = (host) => {
        const rec = { hostWebContents: host, restored: null, scroll: null, fallback: null }
        return Object.assign(rec, {
          isDestroyed: () => false,
          getURL: () => '',
          navigationHistory: {
            restore: async (arg) => { rec.restored = arg; restoredCalls.push(arg) }
          },
          executeJavaScript: async (code) => { rec.scroll = code },
          loadURL: async (u) => { rec.fallback = u }
        })
      }

      // Имитируем initTabMemory и сохраняем два снимка через preserveForHibernation с одинаковым URL и разные ключи.
      const savedHandlers = new Map()
      const tm2 = await loadTs('main/tabMemory', (id) => {
        if (id === 'electron') {
          return {
            ipcMain: { on() {}, handle: (ch, fn) => savedHandlers.set(ch, fn) },
            webContents: { fromId: (n) => fakeTabs.get(n) }
          }
        }
        if (id === './downloads') return { tabHasDownload: () => false }
      })
      const fakeTabs = new Map()
      const makeFakeTab = (id, url, scrollY) => ({
        id,
        hostWebContents: hostA,
        getType: () => 'webview',
        isDestroyed: () => false,
        isLoading: () => false,
        isCurrentlyAudible: () => false,
        getURL: () => url,
        mainFrame: {
          framesInSubtree: [{ processId: 1, routingId: id, executeJavaScript: async () => ({ blocked: false, scroll: [0, scrollY] }) }]
        },
        navigationHistory: {
          getAllEntries: () => [{ url, title: 'T' + id }],
          getActiveIndex: () => 0
        }
      })
      fakeTabs.set(1, makeFakeTab(1, 'https://split.test/a', 111))
      fakeTabs.set(2, makeFakeTab(2, 'https://split.test/b', 222))
      tm2.initTabMemory(() => ({ webContents: hostA }))
      const key1 = await savedHandlers.get('tab-memory:save')({ sender: hostA }, 1)
      const key2 = await savedHandlers.get('tab-memory:save')({ sender: hostA }, 2)
      assert.ok(key1 && key2 && key1 !== key2)

      // Оба will-attach-webview происходят подряд ДО создания/привязки первого гостя (Split View / двойное пробуждение).
      const p1 = { src: 'about:blank#masaki-resume=' + key1 }
      const p2 = { src: 'about:blank#masaki-resume=' + key2 }
      tm2.prepareTabRestore(hostA, p1)
      tm2.prepareTabRestore(hostA, p2)
      assert.equal(p1.src, '')
      assert.equal(p2.src, '')

      const g1 = makeGuest(hostA)
      const g2 = makeGuest(hostA)
      tm2.noteTabCreation(g1)
      tm2.noteTabCreation(g2)
      tm2.restoreAttachedTab(g1)
      tm2.restoreAttachedTab(g2)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(g1.restored?.entries?.[0]?.url, 'https://split.test/a', 'первая вкладка получила свой снимок')
      assert.equal(g2.restored?.entries?.[0]?.url, 'https://split.test/b', 'вторая вкладка получила свой снимок без затирания')
      assert.equal(g1.scroll, 'scrollTo(0, 111)')
      assert.equal(g2.scroll, 'scrollTo(0, 222)')

      // preserveForHibernation чистит saved и поддерживает 2 вкладки с ОДИНАКОВЫМ URL.
      fakeTabs.set(3, makeFakeTab(3, 'https://dup.test/same', 333))
      fakeTabs.set(4, makeFakeTab(4, 'https://dup.test/same', 444))
      await savedHandlers.get('tab-memory:save')({ sender: hostA }, 3)
      await savedHandlers.get('tab-memory:save')({ sender: hostA }, 4)
      tm2.preserveForHibernation()
      const q1 = { src: 'https://dup.test/same' }
      const q2 = { src: 'https://dup.test/same' }
      tm2.prepareTabRestore(hostB, q1)
      tm2.prepareTabRestore(hostB, q2)
      const d1 = makeGuest(hostB)
      const d2 = makeGuest(hostB)
      tm2.noteTabAttach(hostB, d1)
      tm2.noteTabAttach(hostB, d2)
      tm2.restoreAttachedTab(d1)
      tm2.restoreAttachedTab(d2)
      await new Promise((r) => setTimeout(r, 30))
      assert.equal(d1.scroll, 'scrollTo(0, 333)', 'первая дублирующаяся вкладка после гибернации восстановила свой scroll')
      assert.equal(d2.scroll, 'scrollTo(0, 444)', 'вторая дублирующаяся вкладка после гибернации восстановила свой scroll')
      // Suppress unused tm lint
      assert.ok(typeof tm.clearSavedTabSnapshots === 'function')
      console.log('OK [unit (h)]: tabMemory очередь по hostWebContents не затирает одновременное пробуждение и чистит saved')
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true })
  }
}

// =====================================================================
// ЧАСТЬ 2: E2E-тесты в реальном Electron (a, b, g, i)
// =====================================================================

async function runE2eTests() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-main-sec-e2e-'))
  const site = http.createServer((req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8')
    if (req.url === '/dialog') {
      return res.end(`<!doctype html><meta charset="utf-8"><title>DialogTest</title><body><h1>Dialog</h1>
        <script>
          window.runConfirm = () => { window.dlgRes = confirm('Тест диалога'); return window.dlgRes }
        </script></body>`)
    }
    if (req.url === '/storage') {
      res.setHeader('set-cookie', 'keepme=still_here; Path=/; Max-Age=3600')
      return res.end(`<!doctype html><meta charset="utf-8"><title>StorageTest</title><body><h1>Storage</h1>
        <script>localStorage.setItem('wipe_me', 'gone_soon')</script></body>`)
    }
    res.end('<!doctype html><meta charset="utf-8"><title>Base</title><body><h1 id="h">Hello</h1></body>')
  })
  await new Promise((r) => site.listen(0, '127.0.0.1', r))
  const base = `http://localhost:${site.address().port}`
  fs.writeFileSync(path.join(profile, 'settings.json'), JSON.stringify({ sidebarCollapsed: false, sleepAfter: 0, addons: { adblock: { enabled: false } } }))

  let app
  const watchdog = setTimeout(() => {
    console.error('Превышен лимит 90 секунд в E2E main-security-deadlocks-test')
    app?.process().kill()
    process.exit(1)
  }, 90_000)

  const waitFor = async (fn, label, ms = 12_000) => {
    const end = Date.now() + ms
    while (Date.now() < end) {
      if (await fn()) return
      await new Promise((r) => setTimeout(r, 80))
    }
    throw new Error('Не дождались: ' + label)
  }

  try {
    const env = { ...process.env, MASAKI_PROFILE: profile, MASAKI_TEST_HEADLESS: '1', MASAKI_TEST_INACTIVE: '1', MASAKI_TEST_PLAIN_STORAGE: '1' }
    delete env.ELECTRON_RUN_AS_NODE
    app = await electron.launch({ args: [root], cwd: root, env, colorScheme: null, timeout: 60_000 })
    const page = await app.firstWindow()
    await page.waitForSelector('.stage', { timeout: 25_000 })
    const mainId = await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].id)
    const command = (c) => app.evaluate(({ BrowserWindow }, [id, c]) => BrowserWindow.fromId(id).webContents.send('command', c), [mainId, c])

    // Подготовим сохранённый пароль и открытую вкладку.
    assert.equal((await page.evaluate((u) => window.masaki.passwords.save({ url: u, username: 'alice', password: 'TopSecretPassword123!' }), base)).ok, true)
    const savedList = await page.evaluate(() => window.masaki.passwords.list())
    const pwId = savedList[0].id
    assert.equal(await page.evaluate((id) => window.masaki.passwords.reveal(id), pwId), 'TopSecretPassword123!')

    await command({ type: 'open-url', url: base + '/storage' })
    await page.waitForSelector('webview.wv.on', { timeout: 15_000 })
    const tabWcId = await page.evaluate(() => document.querySelector('webview.wv.on').getWebContentsId())
    await waitFor(
      () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.getURL().endsWith('/storage'), tabWcId),
      'загрузка /storage'
    )
    await waitFor(
      () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.executeJavaScript('document.readyState === "complete"'), tabWcId),
      'готовность /storage'
    )

    // --- (a) & (b) Non-UI sender rejected on passwords:reveal / settings:set / ui:edit / page:action + command allowlist ---
    const probe = await app.evaluate(async ({ BrowserWindow, webContents }, [pwId, tabWcId]) => {
      const foreign = new BrowserWindow({ show: false, webPreferences: { nodeIntegration: true, contextIsolation: false } })
      const mainWin = BrowserWindow.getAllWindows().find((w) => w.id !== foreign.id)
      let mainClosedByUntrustedEdit = false
      let guestClosedByAllowlist = false
      const origMainClose = mainWin.webContents.close.bind(mainWin.webContents)
      const guest = webContents.fromId(tabWcId)
      const origGuestClose = guest.close.bind(guest)
      mainWin.webContents.close = (...args) => { mainClosedByUntrustedEdit = true; return origMainClose(...args) }
      guest.close = (...args) => { guestClosedByAllowlist = true; return origGuestClose(...args) }
      try {
        await foreign.loadURL('about:blank')
        const out = await foreign.webContents.executeJavaScript(`(async () => {
          const ipc = require('electron').ipcRenderer
          const revealed = await ipc.invoke('passwords:reveal', ${JSON.stringify(pwId)})
          const list = await ipc.invoke('passwords:list')
          const hist = await ipc.invoke('history:list')
          const captured = await ipc.invoke('tab:capture', ${tabWcId})
          ipc.send('settings:set', { palette: 'hijacked', scheme: 'light', aiControl: true })
          ipc.send('ui:edit', 'close')
          ipc.send('page:action', ${tabWcId}, { type: 'edit', cmd: 'close' })
          return { revealed, listLen: list.length, histLen: hist.length, captured }
        })()`)
        // Также проверяем allowlist от ДОВЕРЕННОГО UI: cmd: 'close' / 'loadURL' должны быть проигнорированы.
        await mainWin.webContents.executeJavaScript(`(() => {
          window.masaki.uiEdit('close')
          window.masaki.pageAction(${tabWcId}, { type: 'edit', cmd: 'close' })
        })()`)
        await new Promise((r) => setTimeout(r, 150))
        return { ...out, mainClosedByUntrustedEdit, guestClosedByAllowlist, guestAlive: !guest.isDestroyed() }
      } finally {
        mainWin.webContents.close = origMainClose
        guest.close = origGuestClose
        foreign.destroy()
      }
    }, [pwId, tabWcId])

    assert.equal(probe.revealed, null, 'чужой renderer не получает passwords:reveal')
    assert.equal(probe.listLen, 0, 'чужой renderer не получает passwords:list')
    assert.equal(probe.histLen, 0, 'чужой renderer не получает history:list')
    assert.equal(probe.captured, null, 'чужой renderer не получает tab:capture')
    assert.equal(probe.mainClosedByUntrustedEdit, false, 'ui:edit отклоняет не-allowlist методы (close)')
    assert.equal(probe.guestClosedByAllowlist, false, 'page:action отклоняет не-allowlist методы (close)')
    assert.equal(probe.guestAlive, true)
    const curSettings = await page.evaluate(() => window.masaki.settings.get())
    assert.notEqual(curSettings.palette, 'hijacked', 'чужой renderer не может менять settings:set')
    assert.equal(curSettings.aiControl, false)
    console.log('OK [E2E (a)+(b)]: trustedUi блокирует чужой IPC, allowlist ui:edit и page:action защищён')

    // --- (i) site:clear-data with { keepCookies: true } keeps cookies while clearing localStorage ---
    const beforeStorage = await app.evaluate(
      ({ webContents }, id) => webContents.fromId(id).executeJavaScript('({ ls: localStorage.getItem("wipe_me"), cookie: document.cookie })'),
      tabWcId
    )
    assert.equal(beforeStorage.ls, 'gone_soon')
    assert.ok(beforeStorage.cookie.includes('keepme=still_here'))

    await page.evaluate((origin) => window.masaki.site.clearData(origin, { keepCookies: true }), base)
    const afterStorage = await app.evaluate(
      ({ webContents }, id) => webContents.fromId(id).executeJavaScript('({ ls: localStorage.getItem("wipe_me"), cookie: document.cookie })'),
      tabWcId
    )
    assert.equal(afterStorage.ls, null, 'localStorage очищен при clearData(..., { keepCookies: true })')
    assert.ok(afterStorage.cookie.includes('keepme=still_here'), 'куки сохранены при clearData(..., { keepCookies: true })')
    console.log('OK [E2E (i)]: site:clear-data({ keepCookies: true }) чистит localStorage и сохраняет куки')

    // --- (g) Glance AND appWindow js:dialog do not hang ---
    // 1) Glance: открываем Glance с /dialog, вызываем confirm(), видим диалог и отвечаем -> не зависает!
    await page.evaluate((u) => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
      // Открываем Glance через внутренний Zustand store, если ссылка не на странице; проще кликнуть Shift+Click по ссылке в текущей вкладке.
      void u
    }, base + '/dialog')
    await app.evaluate(
      ({ webContents }, [id, dlgUrl]) =>
        webContents.fromId(id).executeJavaScript(`(() => {
          const a = document.createElement('a');
          a.id = 'glance-link';
          a.href = ${JSON.stringify(dlgUrl)};
          a.textContent = 'Open Glance';
          document.body.append(a);
        })()`),
      [tabWcId, base + '/dialog']
    )
    // Имитируем открытие Glance напрямую тем же путём, что делает guest.ts (Alt+Click -> sendToHost('glance', href)).
    const glanceWcId = await app.evaluate(
      async ({ webContents }, [tabId]) => {
        const guest = webContents.fromId(tabId)
        await guest.executeJavaScript(`(() => {
          const a = document.getElementById('glance-link');
          a.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, altKey: true, button: 0 }));
        })()`, true)
        for (let i = 0; i < 60; i++) {
          const g = webContents.getAllWebContents().find((w) => w.getType() === 'webview' && w.id !== tabId && w.getURL().endsWith('/dialog'))
          if (g) return g.id
          await new Promise((r) => setTimeout(r, 100))
        }
        return null
      },
      [tabWcId]
    )
    assert.ok(glanceWcId, 'Glance webview должен открыться по Alt+клику')
    await waitFor(
      () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.executeJavaScript('document.readyState === "complete"'), glanceWcId),
      'готовность /dialog в Glance'
    )
    const glanceDlg = app.evaluate(({ webContents }, id) => webContents.fromId(id).executeJavaScript('window.runConfirm()'), glanceWcId)
    await page.locator('.pk-card .perm-btn.primary').waitFor({ timeout: 5000 })
    await page.locator('.pk-card .perm-btn.primary').click()
    const glanceOutcome = await Promise.race([
      glanceDlg,
      new Promise((r) => setTimeout(() => r('TIMEOUT_HANG'), 5000))
    ])
    assert.equal(glanceOutcome, true, 'js:dialog в Glance должен показываться и отвечать без зависания')
    await page.locator('.gl-layer .ib[aria-label="Закрыть (Esc)"]').click()
    await page.locator('.gl-layer').waitFor({ state: 'detached', timeout: 5000 })
    console.log('OK [E2E (g1)]: Glance js:dialog показывается и отвечает без зависания')

    // 2) appWindow: js:dialog does not hang on appWindow reload / crash
    const installRes = await page.evaluate((u) => window.masaki.apps.install(u, 'DialogApp'), base + '/dialog')
    assert.equal(installRes.ok, true)
    await waitFor(
      () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length >= 2),
      'открытие PWA-окна'
    )
    const appWinId = await app.evaluate(({ BrowserWindow }, mainId) => BrowserWindow.getAllWindows().find((w) => w.id !== mainId).id, mainId)
    await waitFor(
      () =>
        app.evaluate(
          ({ webContents, BrowserWindow }, appWinId) => {
            const owner = BrowserWindow.fromId(appWinId)?.webContents
            const guest = webContents.getAllWebContents().find((w) => w.getType() === 'webview' && w.hostWebContents === owner)
            return guest && guest.getURL().endsWith('/dialog')
          },
          appWinId
        ),
      'webview внутри appWindow'
    )
    const appGuestId = await app.evaluate(
      ({ webContents, BrowserWindow }, appWinId) => {
        const owner = BrowserWindow.fromId(appWinId)?.webContents
        return webContents.getAllWebContents().find((w) => w.getType() === 'webview' && w.hostWebContents === owner).id
      },
      appWinId
    )
    await waitFor(
      () => app.evaluate(({ webContents }, id) => webContents.fromId(id)?.executeJavaScript('document.readyState === "complete"'), appGuestId),
      'готовность /dialog в appWindow'
    )
    // Запускаем синхронный confirm() в госте appWindow, затем перезагружаем сам appWindow UI —
    // dropUiPending(appUi) должен немедленно разблокировать sendSync и не вешать процесс.
    const dlgPromise = app.evaluate(
      ({ webContents }, id) => webContents.fromId(id).executeJavaScript('window.runConfirm()').catch(() => 'unloaded'),
      appGuestId
    )
    await new Promise((r) => setTimeout(r, 250))
    await app.evaluate(({ BrowserWindow }, appWinId) => {
      BrowserWindow.fromId(appWinId)?.webContents.reload()
    }, appWinId)
    const dlgOutcome = await Promise.race([
      dlgPromise,
      new Promise((r) => setTimeout(() => r('TIMEOUT_HANG'), 5000))
    ])
    assert.notEqual(dlgOutcome, 'TIMEOUT_HANG', 'js:dialog в appWindow не должен зависать при перезагрузке appWindow')
    await app.evaluate(({ BrowserWindow }, appWinId) => BrowserWindow.fromId(appWinId)?.close(), appWinId)
    console.log('OK [E2E (g)]: appWindow js:dialog корректно снимается при перезагрузке без дедлока')
  } finally {
    clearTimeout(watchdog)
    if (app) await app.close().catch(() => {})
    site.closeAllConnections()
    await new Promise((r) => site.close(r))
    fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 })
  }
}

await runUnitTests()
if (!unitOnly) {
  await runE2eTests()
}
console.log('ALL main-security-deadlocks checks PASSED')
