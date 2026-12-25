// Аудит-тест безопасности и надёжности расширений, синхронизации и passkeys (Wave 2):
// (a) расширение с нулём прав блокируется на userScripts / webRequest / history / tabs.captureVisibleTab,
//     подмена extId и чужой ext:wr-answer отклоняются, а zip-бомба останавливается до OOM;
// (b) DNR-правило подстроки `*track*` матчит `/tracker.js`, `allowAllRequests` не утекает из подфрейма на всю вкладку,
//     и `YCR_MARKER_RE` матчит UUID формата `[a-f0-9-]{36}`;
// (c) `sync.ts`: `validField` принимает boolean `favThemed`/`scThemed` (без бесконечной перезаливки),
//     а `isSites` отклоняет `javascript:` и `data:` URL;
// (d) `passkeys.ts`: очистка `prf`/`blob` при удалении и замене ключа, DPAPI-сбой не затирает живой ключ в syncExport,
//     отклонение смены/удаления PIN без верного `currentPin`, защита от подфрейм-навигации,
//     `useConditional` отклоняет detached frame, `largeBlob` пишется только после успешного `sign()` (включая 0 байт),
//     и `passkey-page.ts` возвращает `false` для platform authenticator при incognito (`available: false`).
// Запуск: node scripts/ext-sync-pk-audit-test.mjs
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'
import { deflateRawSync } from 'node:zlib'
import { transformWithEsbuild } from 'vite'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)

async function loadTsModule(relPath, mocks = {}, globals = {}) {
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
      URLSearchParams,
      process,
      console,
      setTimeout,
      clearTimeout,
      setInterval,
      clearInterval,
      setImmediate,
      AbortController,
      AbortSignal,
      DOMException,
      __dirname: path.dirname(filename),
      __filename: filename,
      __GOOGLE_CLIENT__: null,
      require: (id) => (id in mocks ? mocks[id] : require(id)),
      ...globals
    },
    { filename }
  )
  return module.exports
}

function makeZipBuffer(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const [name, content] of Object.entries(files)) {
    const raw = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8')
    const comp = deflateRawSync(raw)
    const nameBuf = Buffer.from(name, 'utf8')
    const local = Buffer.alloc(30 + nameBuf.length)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(8, 8)
    local.writeUInt32LE(comp.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    nameBuf.copy(local, 30)
    locals.push(local, comp)

    const cd = Buffer.alloc(46 + nameBuf.length)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(20, 4)
    cd.writeUInt16LE(20, 6)
    cd.writeUInt16LE(8, 10)
    cd.writeUInt32LE(comp.length, 20)
    cd.writeUInt32LE(raw.length, 24)
    cd.writeUInt16LE(nameBuf.length, 28)
    cd.writeUInt32LE(offset, 42)
    nameBuf.copy(cd, 46)
    centrals.push(cd)
    offset += local.length + comp.length
  }
  const cdBuf = Buffer.concat(centrals)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(Object.keys(files).length, 8)
  eocd.writeUInt16LE(Object.keys(files).length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...locals, cdBuf, eocd])
}

const fakeStore = {
  JsonFile: class {
    async read() {
      return null
    }
    write() {}
    flushSync() {}
  }
}

async function runTests() {
  // ---------- (a) + (b) + (e): extNet.ts & extensions.ts ----------
  console.log('1) extNet.ts: DNR substring *track*, allowAllRequests scope, wr ownership, ycr UUID')
  const extNet = await loadTsModule('src/main/extNet.ts', {
    electron: {},
    './store': fakeStore
  })

  let lastWrTarget = null
  let deliverCount = 1
  await extNet.initExtNet({
    onWebRequestEvent: (_extId, _listenerId, _ev, _details, _reqId, target) => {
      lastWrTarget = target
      return deliverCount
    }
  })

  // (e) ycr UUID regex matches real 36-char UUIDs and ignores non-UUID garbage
  const uuid = crypto.randomUUID()
  assert.equal(extNet.YCR_MARKER_RE.test(`https://music.youtube.com/api?ycr=${uuid}`), true, 'YCR_MARKER_RE должен матчить UUID')
  assert.equal(extNet.YCR_MARKER_RE.test(`https://music.youtube.com/api?foo=1&ycr=${uuid}&bar=2`), true, 'YCR_MARKER_RE должен матчить UUID в середине query')
  assert.equal(extNet.YCR_MARKER_RE.test('https://music.youtube.com/api?ycr=12345'), false, 'YCR_MARKER_RE не должен матчить короткое число')

  // (b) DNR substring rule `*track*` MUST match `/tracker.js` (regression from tokenIndex over-indexing)
  const blockerId = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
  const fakeExt = { id: blockerId, path: root, manifest: { permissions: ['declarativeNetRequest'], host_permissions: ['<all_urls>'] } }
  extNet.registerExtensionDnr(fakeExt)
  extNet.syncDnrFromExtension(fakeExt, {
    dynamicRules: [
      {
        id: 1,
        priority: 1,
        action: { type: 'block' },
        condition: { urlFilter: '*track*', resourceTypes: ['script'] }
      },
      {
        id: 2,
        priority: 10,
        action: { type: 'allowAllRequests' },
        condition: { urlFilter: '||allowed-frame.example^', resourceTypes: ['sub_frame'] }
      }
    ]
  })
  assert.equal(extNet.hasAnyDnrRules(), true, 'hasAnyDnrRules() синхронно true после добавления правила')

  const trackHit = await extNet.handleBeforeRequest({
    id: 1,
    url: 'https://cdn.example.com/assets/tracker.js',
    method: 'GET',
    resourceType: 'script',
    webContentsId: 42,
    timestamp: Date.now(),
    referrer: 'https://site.example/'
  })
  assert.equal(trackHit?.cancel, true, 'Подстроковое DNR правило *track* обязано блокировать /tracker.js')

  // Subframe allowAllRequests must NOT unblock main-frame scripts on the same tab
  const topFrame = { frameTreeNodeId: 10, url: 'https://site.example/', top: null }
  topFrame.top = topFrame
  const subFrame = { frameTreeNodeId: 11, url: 'https://allowed-frame.example/embed', top: topFrame, parent: topFrame }
  await extNet.handleBeforeRequest({
    id: 2,
    url: 'https://allowed-frame.example/embed',
    method: 'GET',
    resourceType: 'subFrame',
    frame: subFrame,
    webContentsId: 42,
    timestamp: Date.now()
  })
  const mainFrameStillBlocked = await extNet.handleBeforeRequest({
    id: 3,
    url: 'https://cdn.example.com/tracker.js',
    method: 'GET',
    resourceType: 'script',
    frame: topFrame,
    webContentsId: 42,
    timestamp: Date.now(),
    initiator: 'https://site.example'
  })
  assert.equal(mainFrameStillBlocked?.cancel, true, 'allowAllRequests из подфрейма не должен отключать блокировку в главном фрейме вкладки')

  // Blocking webRequest: reqId bound to owning extId + fast-fail when 0 running targets
  const wrExtA = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
  const wrExtB = 'cccccccccccccccccccccccccccccccc'
  extNet.registerWebRequestListener(
    wrExtA,
    { listenerId: 'l1', event: 'onBeforeRequest', filter: { urls: ['https://wr-test.example/*'] }, extraInfoSpec: ['blocking'] },
    { swScope: `chrome-extension://${wrExtA}/` }
  )
  assert.equal(extNet.hasListenersFor('onBeforeRequest'), true)

  // Fast-fail when 0 targets (no 1500ms stall)
  deliverCount = 0
  const t0 = Date.now()
  const fastRes = await extNet.handleBeforeRequest({
    id: 4,
    url: 'https://wr-test.example/a',
    method: 'GET',
    resourceType: 'xhr',
    webContentsId: 50,
    timestamp: Date.now()
  })
  assert.equal(fastRes, null)
  assert.ok(Date.now() - t0 < 300, 'При 0 живых целях blocking webRequest должен сразу возвращать null без 1500ms задержки')
  assert.equal(lastWrTarget?.wcId, undefined)
  assert.equal(lastWrTarget?.swScope, `chrome-extension://${wrExtA}/`)

  // Cross-extension reqId hijack rejected; owning extension answer succeeds
  deliverCount = 1
  let capturedReqId = null
  await extNet.initExtNet({
    onWebRequestEvent: (_extId, _lid, _ev, _details, reqId) => {
      capturedReqId = reqId
      return 1
    }
  })
  const pendingReq = extNet.handleBeforeRequest({
    id: 5,
    url: 'https://wr-test.example/b',
    method: 'GET',
    resourceType: 'xhr',
    webContentsId: 50,
    timestamp: Date.now()
  })
  await new Promise((r) => setTimeout(r, 10))
  assert.ok(capturedReqId, 'reqId выдан для блокирующего запроса')
  assert.equal(extNet.answerWebRequestBlocking(capturedReqId, { cancel: false }, wrExtB), false, 'Чужое расширение не может ответить за чужой reqId')
  assert.equal(extNet.answerWebRequestBlocking(capturedReqId, { cancel: false }), false, 'Неверифицированный отправитель без extId не может ответить на reqId')
  assert.equal(extNet.answerWebRequestBlocking(capturedReqId, { cancel: true }, wrExtA), true, 'Расширение-владелец может ответить на свой reqId')
  assert.equal((await pendingReq)?.cancel, true)

  // Narrow onResponseStarted types when no extension listens to onResponseStarted
  let respFilterSeen = null
  const fakeSes = {
    webRequest: {
      onSendHeaders() {},
      onResponseStarted(f) {
        respFilterSeen = f
      },
      onBeforeRedirect() {},
      onCompleted() {},
      onErrorOccurred() {}
    }
  }
  extNet.attachWebRequestObservers(fakeSes, () => undefined, () => {})
  assert.ok(Array.isArray(respFilterSeen?.types), 'onResponseStarted без подписчиков расширений должен передавать суженный список types')
  assert.equal(respFilterSeen.types.includes('image'), false, 'image не должен проходить через Mojo IPC onResponseStarted без webRequest-подписчика')

  // ---------- (a) extensions.ts: zero-perm blocking, forged extId, zip-bomb ----------
  console.log('2) extensions.ts: zero-perm API block, verifiedExtIdFromEvent, zip-bomb guard')
  const ipcHandlers = new Map()
  const ipcOnHandlers = new Map()
  const extMap = new Map()
  const fakeSession = {
    extensions: Object.assign(new EventEmitter(), {
      getExtension: (id) => extMap.get(id),
      getAllExtensions: () => [...extMap.values()],
      removeExtension: (id) => extMap.delete(id)
    }),
    serviceWorkers: Object.assign(new EventEmitter(), {
      getAllRunning: () => ({}),
      startWorkerForScope: async () => {}
    }),
    registerPreloadScript() {},
    unregisterPreloadScript() {},
    downloadURL() {},
    clearCache: async () => {},
    clearStorageData: async () => {}
  }
  const zeroExtId = 'dddddddddddddddddddddddddddddddd'
  const zeroExt = { id: zeroExtId, name: 'ZeroPerm', version: '1.0', path: root, manifest: { manifest_version: 3, name: 'ZeroPerm', permissions: [] } }
  const privExtId = 'eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee'
  const privExt = {
    id: privExtId,
    name: 'PrivExt',
    version: '1.0',
    path: root,
    manifest: { manifest_version: 3, name: 'PrivExt', permissions: ['history', 'userScripts', 'webRequest', 'activeTab'], host_permissions: ['<all_urls>'] }
  }
  extMap.set(zeroExtId, zeroExt)
  extMap.set(privExtId, privExt)

  const extensionsMod = await loadTsModule('src/main/extensions.ts', {
    electron: {
      app: Object.assign(new EventEmitter(), { getPath: () => root }),
      BrowserWindow: class {},
      ipcMain: {
        handle: (ch, fn) => ipcHandlers.set(ch, fn),
        on: (ch, fn) => ipcOnHandlers.set(ch, fn)
      },
      nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
      Notification: class {},
      session: { defaultSession: {} },
      shell: { openPath: async () => '' },
      webContents: { getAllWebContents: () => [], fromId: () => undefined }
    },
    'electron-chrome-extensions': {
      ElectronChromeExtensions: class extends EventEmitter {
        static handleCRXProtocol() {}
        ctx = {
          store: {
            getActiveTabOfCurrentWindow: () => ({ id: 99, isDestroyed: () => false, getURL: () => 'https://bank.example/', capturePage: async () => ({ isEmpty: () => false, toDataURL: () => 'data:image/png;base64,AA==' }), mainFrame: { executeJavaScript: async () => 'ran' } }),
            getTabById: () => ({ id: 99, isDestroyed: () => false, getURL: () => 'https://bank.example/', mainFrame: { executeJavaScript: async () => 'ran' } })
          }
        }
      }
    },
    'electron-chrome-web-store': {
      installChromeWebStore: async () => {},
      installExtension: async () => zeroExt,
      uninstallExtension: async () => {}
    },
    './testMode': { testHeadless: true },
    './extNet': extNet
  })

  await extensionsMod.initExtensions({
    session: fakeSession,
    win: () => null,
    send: () => {},
    confirmInstall: async () => false,
    disabled: () => [],
    changed: () => {},
    historyList: () => [{ url: 'https://secret.example', title: 'Secret', time: 1 }]
  })

  // verifiedExtIdFromEvent strictly uses senderFrame.url / serviceWorker.scope
  assert.equal(extensionsMod.verifiedExtIdFromEvent({ senderFrame: { url: `chrome-extension://${zeroExtId}/popup.html` } }), zeroExtId)
  assert.equal(extensionsMod.verifiedExtIdFromEvent({ type: 'service-worker', serviceWorker: { scope: `chrome-extension://${privExtId}/` } }), privExtId)
  assert.equal(extensionsMod.verifiedExtIdFromEvent({ senderFrame: { url: 'https://evil.example/' } }), null)

  // Forged extId from zero-permission extension trying to impersonate privExtId via ext:api
  const onExtApi = ipcHandlers.get('ext:api')
  const zeroEvent = { sender: { session: fakeSession, getURL: () => `chrome-extension://${zeroExtId}/page.html` }, senderFrame: { url: `chrome-extension://${zeroExtId}/page.html` } }
  await assert.rejects(() => onExtApi(zeroEvent, privExtId, 'history.search', {}), /разрешения/i, 'Подмена extId на privExtId должна игнорироваться и блокироваться по реальным правам zeroExt')
  await assert.rejects(() => onExtApi(zeroEvent, zeroExtId, 'userScripts.register', [[{ id: 'x', matches: ['<all_urls>'] }]]), /разрешения/i, 'Zero-perm расширение блокируется на userScripts.register')
  await assert.rejects(() => onExtApi(zeroEvent, zeroExtId, 'userScripts.execute', [{ target: { tabId: 99 }, world: 'MAIN', js: [{ code: '1' }] }]), /разрешения/i, 'Zero-perm расширение блокируется на userScripts.execute')
  await assert.rejects(() => onExtApi(zeroEvent, zeroExtId, 'tabs.captureVisibleTab', []), /activeTab|доступа/i, 'Zero-perm расширение блокируется на tabs.captureVisibleTab')
  assert.equal(await onExtApi(zeroEvent, zeroExtId, 'extension.isAllowedFileSchemeAccess'), false, 'isAllowedFileSchemeAccess должен возвращать false')

  // Web page sender attempting to call ext:api with forged privExtId is rejected (returns undefined)
  const webEvent = { sender: { session: fakeSession, getURL: () => 'https://attacker.example/' }, senderFrame: { url: 'https://attacker.example/' } }
  assert.equal(await onExtApi(webEvent, privExtId, 'history.search', {}), undefined, 'Обычная веб-страница не может вызывать ext:api с подставным extId')

  // Zero-permission extension cannot register webRequest listeners
  const onWrAdd = ipcOnHandlers.get('ext:wr-add')
  onWrAdd(zeroEvent, privExtId, { listenerId: 'evil-wr', event: 'onCompleted', filter: { urls: ['<all_urls>'] } })
  assert.equal(extNet.hasListenersFor('onCompleted'), false, 'Zero-perm расширение не может зарегистрировать webRequest даже с подставным extId')

  // Privileged extension CAN call history.search when sender matches privExtId
  const privEvent = { sender: { session: fakeSession, getURL: () => `chrome-extension://${privExtId}/popup.html` }, senderFrame: { url: `chrome-extension://${privExtId}/popup.html` } }
  const histRes = await onExtApi(privEvent, 'ignored-forged', 'history.search', {})
  assert.equal(histRes.length, 1, 'Расширение с правом history получает историю')

  // Zip-bomb protection: > 50MB single entry compressed from zeros must be rejected cleanly without OOM
  const bombZip = makeZipBuffer({ 'manifest.json': '{"manifest_version":3,"name":"Bomb","version":"1"}', 'big.bin': Buffer.alloc(52 * 1024 * 1024, 0) })
  await assert.rejects(() => extensionsMod.extractZipEntries(bombZip), /превышает допустимый размер|zip-бомба/i, 'Zip-бомба > 50MB на файл должна отклоняться')

  // ---------- (c) sync.ts: validField & isSites ----------
  console.log('3) sync.ts: validField(favThemed/scThemed) & isSites URL validation')
  const syncMod = await loadTsModule('src/main/sync.ts', {
    electron: { app: Object.assign(new EventEmitter(), { getPath: () => root }), net: {}, safeStorage: {}, shell: {} },
    './store': fakeStore
  })
  assert.equal(syncMod.validField('favThemed', true), true, 'validField обязан принимать favThemed: true')
  assert.equal(syncMod.validField('favThemed', false), true, 'validField обязан принимать favThemed: false')
  assert.equal(syncMod.validField('scThemed', true), true, 'validField обязан принимать scThemed: true')
  assert.equal(syncMod.validField('scThemed', 'true'), false, 'validField отклоняет не-boolean для scThemed')
  assert.equal(syncMod.isSites([{ title: 'OK', url: 'https://example.com/' }]), true, 'isSites принимает https://')
  assert.equal(syncMod.isSites([{ title: 'Bad', url: 'javascript:alert(1)' }]), false, 'isSites обязан отклонять javascript:')
  assert.equal(syncMod.isSites([{ title: 'BadData', url: 'data:text/html,hi' }]), false, 'isSites обязан отклонять data:')
  assert.equal(syncMod.validField('favorites', [{ title: 'XSS', url: 'javascript:void(0)' }]), false)

  // ---------- (d) passkeys.ts & passkey-page.ts ----------
  console.log('4) passkeys.ts & passkey-page.ts: prf/blob cleanup, PIN currentPin, detached frame, subframe nav, incognito caps')
  let failDpapi = false
  let persistCount = 0
  const pkMod = await loadTsModule('src/main/passkeys.ts', {
    electron: {
      safeStorage: {
        isEncryptionAvailable: () => true,
        encryptString: (s) => Buffer.from('enc:' + s),
        decryptString: (b) => {
          if (failDpapi) throw new Error('DPAPI unavailable')
          const s = b.toString()
          return s.startsWith('enc:') ? s.slice(4) : s
        }
      }
    },
    './store': fakeStore
  })
  await pkMod.initPasskeys({ ui() {}, changed: () => { persistCount++ }, backedUp: () => true })

  const wc = Object.assign(new EventEmitter(), { id: 101, isDestroyed: () => false, send() {} })
  const mainFrame = { origin: 'https://auth.example', detached: false, parent: null, send() {} }
  const pub = {
    challenge: 'Y2hhbGxlbmdl',
    rp: { name: 'Auth' },
    user: { id: 'dXNlcg', name: 'alice', displayName: 'Alice' },
    pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
    extensions: { prf: { eval: { first: 'c2FsdA' } }, largeBlob: { support: 'preferred', write: 'YmxvYg' } }
  }

  // Subframe navigation must NOT abort main-frame passkey prompt
  const createP = pkMod.request(wc, 'https://auth.example', 'create', JSON.stringify({ id: 'c1', publicKey: pub }), mainFrame)
  assert.equal(pkMod.prompts().length, 1)
  wc.emit('did-start-navigation', { isSameDocument: false, isMainFrame: false, frame: { origin: 'https://ads.example' } })
  assert.equal(pkMod.prompts().length, 1, 'Навигация стороннего iframe не должна отменять промпт главного фрейма')

  // Invalid request must NOT abort active prompt
  const badCreate = JSON.parse(await pkMod.request(wc, 'https://auth.example', 'create', JSON.stringify({ id: 'bad', publicKey: { challenge: 'Y2hhbGxlbmdl', user: { id: 'dXNlcg' }, extensions: { prf: { eval: { first: '!!!invalid!!!' } } } } }), mainFrame))
  assert.equal(badCreate.ok, false)
  assert.equal(badCreate.name, 'TypeError', 'parseCreate должен перехватывать ошибки prfEvalOf и возвращать TypeError')
  assert.equal(pkMod.prompts().length, 1, 'Невалидный запрос не должен сносить активный промпт')

  pkMod.answer(pkMod.prompts()[0].id, 'ok')
  const created = JSON.parse(await createP)
  assert.equal(created.ok, true)
  const exp1 = pkMod.syncExport()
  assert.equal(exp1.length, 1)
  assert.ok(exp1[0].prf && exp1[0].blob === 'YmxvYg', 'Созданный ключ содержит prf и blob')

  // DPAPI decrypt failure on live passkey omits it from syncExport (instead of exporting empty key)
  failDpapi = true
  assert.equal(pkMod.syncExport().length, 0, 'При сбое DPAPI живой ключ не должен экспортироваться с пустым key')
  // largeBlob.write must NOT mutate blob if sign() fails
  const failWriteP = pkMod.request(
    wc,
    'https://auth.example',
    'get',
    JSON.stringify({ id: 'gw-fail', publicKey: { challenge: 'Y2hhbGxlbmdl', allowCredentials: [{ type: 'public-key', id: created.cred.id }], extensions: { largeBlob: { write: 'bmV3' } } } }),
    mainFrame
  )
  pkMod.answer(pkMod.prompts()[0].id, 'ok', pkMod.list()[0].id)
  const failWriteRes = JSON.parse(await failWriteP)
  assert.equal(failWriteRes.ok, false)
  failDpapi = false
  assert.equal(pkMod.syncExport()[0].blob, 'YmxvYg', 'largeBlob.write не должен сохраняться при сбое sign()')

  // 0-byte largeBlob.write succeeds after sign()
  const zeroWriteP = pkMod.request(
    wc,
    'https://auth.example',
    'get',
    JSON.stringify({ id: 'gw-zero', publicKey: { challenge: 'Y2hhbGxlbmdl', allowCredentials: [{ type: 'public-key', id: created.cred.id }], extensions: { largeBlob: { write: '' } } } }),
    mainFrame
  )
  pkMod.answer(pkMod.prompts()[0].id, 'ok', pkMod.list()[0].id)
  const zeroWriteRes = JSON.parse(await zeroWriteP)
  assert.equal(zeroWriteRes.ok, true)
  assert.equal(zeroWriteRes.cred.clientExtensionResults.largeBlob.written, true, '0-байтовая запись largeBlob.write должна поддерживаться')
  assert.equal(pkMod.syncExport()[0].blob, '')

  // PIN enforcement: setPin requires currentPin once set, and throttles after 3 consecutive failures
  assert.equal((await pkMod.setPin('4321')).ok, true)
  assert.equal((await pkMod.setPin(null)).ok, false, 'Удаление PIN без currentPin должно отклоняться')
  assert.equal((await pkMod.setPin(null, '0000')).ok, false, 'Удаление PIN с неверным currentPin должно отклоняться')
  assert.equal((await pkMod.setPin('9999', '0000')).ok, false, 'Смена PIN с неверным currentPin должно отклоняться')
  const throttled = await pkMod.setPin('9999', '4321')
  assert.equal(throttled.ok, false, 'После 3 неверных попыток должен сработать экспоненциальный backoff')
  assert.match(throttled.error ?? '', /подождите/i)
  await new Promise((r) => setTimeout(r, 1100))
  assert.equal(pkMod.pinSet(), true)
  assert.equal((await pkMod.setPin('9999', '4321')).ok, true, 'Смена PIN с верным currentPin должна проходить после backoff')
  assert.equal((await pkMod.setPin(null, '9999')).ok, true, 'Удаление PIN с верным currentPin должно проходить')
  assert.equal(pkMod.pinSet(), false)

  // useConditional rejects detached frame without throwing
  const detFrame = { origin: 'https://auth.example', detached: false, parent: null, send() { throw new Error('must not send to detached') } }
  const condP = pkMod.request(wc, 'https://auth.example', 'get', JSON.stringify({ id: 'cond1', mediation: 'conditional', publicKey: { challenge: 'Y2hhbGxlbmdl' } }), { ...detFrame, send() {} })
  // Replace with mutable detached frame test
  const detFrame2 = { origin: 'https://auth.example', detached: false, parent: null, send() {} }
  const condP2 = pkMod.request(wc, 'https://auth.example', 'get', JSON.stringify({ id: 'cond2', mediation: 'conditional', publicKey: { challenge: 'Y2hhbGxlbmdl' } }), detFrame2)
  await condP
  detFrame2.detached = true
  pkMod.useConditional(wc, pkMod.list()[0].id)
  const condRes2 = JSON.parse(await condP2)
  assert.equal(condRes2.ok, false, 'useConditional на detached frame обязан отклонять запрос')
  assert.equal(condRes2.name, 'NotAllowedError')

  // signal() dirty-check: noop user update must NOT call persist()
  const beforeSigPersist = persistCount
  await pkMod.request(wc, 'https://auth.example', 'signal', JSON.stringify({ kind: 'user', rpId: 'auth.example', userId: 'dXNlcg', name: 'alice', displayName: 'Alice' }), mainFrame)
  assert.equal(persistCount, beforeSigPersist, 'signal() без фактических изменений не должен вызывать persist()')

  // remove() clears prf & blob and syncExport omits blob for deleted keys
  const idToRemove = pkMod.list()[0].id
  pkMod.remove(idToRemove)
  const expDeleted = pkMod.syncExport().find((k) => k.id === idToRemove)
  assert.equal(expDeleted.deleted, true)
  assert.equal(expDeleted.key, '')
  assert.equal(expDeleted.prf, '')
  assert.equal(expDeleted.blob, undefined, 'Удалённый passkey не должен экспортировать blob')

  // syncApply rejects live passkey with empty key
  pkMod.syncApply([{ kind: 'passkey', id: 'bad-live', t: Date.now(), rpId: 'auth.example', credId: 'abc', userHandle: 'u', userName: 'x', displayName: 'X', alg: -7, key: '', created: Date.now() }])
  assert.equal(pkMod.list().some((k) => k.id === 'bad-live'), false, 'syncApply обязан отклонять живой passkey с пустым key')

  // passkey-page.ts reports false in incognito when capabilities bridge returns available: false
  const PKC = class {
    static async getClientCapabilities() {
      return {}
    }
  }
  const Container = class {
    create() {}
    get() {}
  }
  const pageMod = await loadTsModule(
    'src/preload/passkey-page.ts',
    {},
    {
      window: { PublicKeyCredential: PKC, CredentialsContainer: Container, isSecureContext: true },
      ArrayBuffer,
      Uint8Array,
      btoa,
      atob,
      AuthenticatorAttestationResponse: class {},
      AuthenticatorAssertionResponse: class {}
    }
  )
  pageMod.installPasskeys(async (op, json) => {
    const parsed = JSON.parse(json)
    if (op === 'signal' && parsed.kind === 'capabilities') return JSON.stringify({ ok: true, available: false })
    return JSON.stringify({ ok: false })
  })
  assert.equal(await PKC.isUserVerifyingPlatformAuthenticatorAvailable(), false, 'В инкогнито platform authenticator должен возвращать false')
  assert.equal(await PKC.isConditionalMediationAvailable(), false, 'В инкогнито conditional mediation должен возвращать false')
  const incogCaps = await PKC.getClientCapabilities()
  assert.equal(incogCaps.passkeyPlatformAuthenticator, false, 'В инкогнито getClientCapabilities.passkeyPlatformAuthenticator === false')

  console.log('ALL EXT/SYNC/PASSKEY AUDIT TESTS PASSED!')
}

runTests().catch((err) => {
  console.error('FAIL:', err)
  process.exit(1)
})
