// Регрессия по ишьюсам #2 и #3:
// 1) Точка-индикатор на кнопке загрузок (панель + док) после завершения файла, очистка при открытии.
// 2) Восстановление интерфейса после неудачных / сорванных Drag-and-Drop во всех зонах.
import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const out = path.join(root, 'test-output')
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-issues-'))
const profile = path.join(temp, 'profile')
const downloads = path.join(temp, 'downloads')
for (const dir of [out, profile, downloads]) fs.mkdirSync(dir, { recursive: true })

const logs = []
const chunk = Buffer.alloc(16 * 1024, 0x41)
const site = http.createServer((req, res) => {
  const name = req.url.slice(1)
  if (name === 'fast.bin' || name === 'fast2.bin' || name === 'fast3.bin') {
    const body = Buffer.alloc(64 * 1024, 0x42)
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${name}"`,
      'content-length': body.length,
      'cache-control': 'no-store'
    })
    return res.end(body)
  }
  if (name === 'slow.bin' || name === 'cancel.bin') {
    const total = 8 * 1024 * 1024
    let sent = 0
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename="${name}"`,
      'content-length': total,
      'cache-control': 'no-store'
    })
    const timer = setInterval(() => {
      sent += chunk.length
      res.write(chunk)
      if (sent >= total) {
        clearInterval(timer)
        res.end()
      }
    }, 100)
    res.once('close', () => clearInterval(timer))
    return
  }
  if (name === 'page-a' || name === 'page-b') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    return res.end(`<!doctype html><meta charset="utf-8"><title>${name}</title><body style="font:18px sans-serif;padding:32px;background:#111;color:#eee"><h1>${name}</h1><p id="p">drag text</p></body>`)
  }
  res.writeHead(404)
  res.end()
})
await new Promise((resolve) => site.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${site.address().port}`

let app
let win

async function waitFor(fn, what, ms = 15000) {
  const until = Date.now() + ms
  for (;;) {
    const value = await fn()
    if (value) return value
    if (Date.now() >= until) throw new Error('Не дождались: ' + what)
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

async function shot(name) {
  await win.waitForTimeout(450)
  const b64 = await app.evaluate(async ({ BrowserWindow }) => (await BrowserWindow.getAllWindows()[0].capturePage()).toPNG().toString('base64'))
  fs.writeFileSync(path.join(out, name + '.png'), Buffer.from(b64, 'base64'))
}

const command = (c) => app.evaluate(({ BrowserWindow }, c) => BrowserWindow.getAllWindows()[0].webContents.send('command', c), c)
const latest = (filename) => win.evaluate((name) => window.__dlEvents.findLast((d) => d.filename === name), filename)

try {
  const env = {
    ...process.env,
    MASAKI_TEST_INACTIVE: '1',
    MASAKI_TEST_HEADLESS: process.env.MASAKI_TEST_HEADLESS ?? '1',
    MASAKI_PROFILE: profile,
    MASAKI_DOWNLOADS: downloads
  }
  delete env.ELECTRON_RUN_AS_NODE
  app = await electron.launch({ args: [root], cwd: root, env, colorScheme: null, timeout: 60000 })
  win = await app.firstWindow()
  win.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`))
  win.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
  await win.waitForSelector('.stage', { timeout: 30000 })
  await win.evaluate(() => {
    window.__dlEvents = []
    window.masaki.downloads.onUpdate((d) => window.__dlEvents.push(d))
  })

  // ===== Ишьюс #2: Точка-индикатор по завершению загрузки файла =====
  assert.equal(await win.locator('.side .dl-btn.has-done').count(), 0, 'при старте без загрузок точки нет')

  // Отменённая загрузка НЕ должна зажигать точку.
  await app.evaluate(({ session }, u) => session.fromPartition('persist:frost').downloadURL(u), `${base}/cancel.bin`)
  const cancelling = await waitFor(async () => {
    const d = await latest('cancel.bin')
    return d?.state === 'progressing' && d.canCancel && d
  }, 'начало cancel.bin')
  await win.evaluate((id) => window.masaki.downloads.cancel(id), cancelling.id)
  await waitFor(async () => (await latest('cancel.bin'))?.state === 'cancelled', 'отмена cancel.bin')
  assert.equal(await win.locator('.side .dl-btn.has-done').count(), 0, 'отменённая загрузка не зажигает точку')

  // Завершённая загрузка при закрытом списке загрузок зажигает точку в панели и в доке.
  await app.evaluate(({ session }, u) => session.fromPartition('persist:frost').downloadURL(u), `${base}/fast.bin`)
  await waitFor(async () => (await latest('fast.bin'))?.state === 'completed', 'завершение fast.bin')
  await win.waitForSelector('.side .dl-btn.has-done')
  const dotStyle = await win.locator('.side .dl-btn.has-done').evaluate((el) => {
    const s = getComputedStyle(el, '::after')
    return { content: s.content, w: parseFloat(s.width), h: parseFloat(s.height), radius: s.borderRadius }
  })
  assert.ok(dotStyle.w === 8 && dotStyle.h === 8 && dotStyle.content !== 'none', 'точка должна рисоваться 8x8: ' + JSON.stringify(dotStyle))
  await shot('issue2-01-sidebar-dot')

  // Сворачиваем панель в док — точка видна и на кнопке в капсуле дока.
  await command({ type: 'toggle-sidebar' })
  await win.waitForSelector('.app.collapsed')
  await win.waitForSelector('.capz .cap-dl.has-done')
  await shot('issue2-02-dock-dot')

  // Клик по кнопке загрузок открывает поповер и сразу гасит точку.
  await win.click('.capz .cap-dl')
  await win.waitForSelector('.pop.downloads')
  assert.equal(await win.locator('.capz .cap-dl.has-done').count(), 0, 'открытие списка загрузок гасит точку в доке')
  assert.equal(await win.locator('.side .dl-btn.has-done').count(), 0, 'открытие списка загрузок гасит точку в панели')
  await shot('issue2-03-cleared')

  // Пока поповер загрузок открыт, новое завершение НЕ зажигает точку повторно.
  await app.evaluate(({ session }, u) => session.fromPartition('persist:frost').downloadURL(u), `${base}/fast2.bin`)
  await waitFor(async () => (await latest('fast2.bin'))?.state === 'completed', 'завершение fast2.bin при открытом поповере')
  assert.equal(await win.locator('.capz .cap-dl.has-done').count(), 0, 'при открытом окне загрузок точка не появляется')
  await win.click('.pop-scrim', { position: { x: 4, y: 4 } })
  await win.waitForSelector('.pop.downloads', { state: 'detached' })

  // Возвращаем боковую панель: запускаем медленную + быструю одновременно -> кольцо + точка вместе.
  await command({ type: 'toggle-sidebar' })
  await win.waitForSelector('.app:not(.collapsed)')
  await app.evaluate(({ session }, base) => {
    session.fromPartition('persist:frost').downloadURL(`${base}/slow.bin`)
    session.fromPartition('persist:frost').downloadURL(`${base}/fast3.bin`)
  }, base)
  await waitFor(async () => (await latest('slow.bin'))?.state === 'progressing' && (await latest('fast3.bin'))?.state === 'completed', 'slow + fast3')
  await win.waitForSelector('.side .dl-btn.busy.has-done')
  await shot('issue2-04-busy-and-dot')
  await win.evaluate((id) => window.masaki.downloads.cancel(id), (await latest('slow.bin')).id)
  await waitFor(async () => (await latest('slow.bin'))?.state === 'cancelled', 'отмена slow.bin')

  // Переход на страницу masaki://downloads (Ctrl+J) тоже гасит точку.
  assert.equal(await win.locator('.side .dl-btn.has-done').count(), 1, 'точка держится до открытия загрузок')
  await command({ type: 'downloads' })
  await win.waitForSelector('.dlp')
  assert.equal(await win.locator('.side .dl-btn.has-done').count(), 0, 'страница masaki://downloads гасит точку')
  await command({ type: 'close-tab' })
  console.log('ok — ишьюс #2: точка завершения загрузки в панели, доке, вместе с прогрессом и очистка при просмотре')

  // ===== Ишьюс #3: Неудачный Drag-and-Drop не забаговывает приложение =====

  // 3a. useSearchDrop: сорванный внешний/гостевой перенос (без dragleave и drop)
  const triggerSearchHover = async (sel) => {
    await win.evaluate((selector) => {
      const dt = new DataTransfer()
      dt.setData('text/plain', 'неудачный перенос')
      const el = document.querySelector(selector)
      el.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, bubbles: true, cancelable: true }))
      el.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true }))
    }, sel)
    await win.waitForSelector(`${sel} .search-drop-hint.on`)
  }
  await triggerSearchHover('.side')
  // Имитируем обычное движение мыши после сорванного переноса (buttons === 0).
  await win.evaluate(() => window.dispatchEvent(new PointerEvent('pointermove', { buttons: 0, bubbles: true })))
  await win.waitForSelector('.side .search-drop-hint.on', { state: 'detached' })

  await triggerSearchHover('.side')
  // Имитируем завершение переноса со стороны webview / системного dl:drag.
  await win.evaluate(() => window.dispatchEvent(new CustomEvent('masaki:drag-end')))
  await win.waitForSelector('.side .search-drop-hint.on', { state: 'detached' })

  await triggerSearchHover('.side')
  await win.evaluate(() => window.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true })))
  await win.waitForSelector('.side .search-drop-hint.on', { state: 'detached' })
  console.log('ok — 3a: useSearchDrop снимает подсказку при срыве (pointermove, masaki:drag-end, contextmenu)')

  // 3b. TabList: сорванный перенос вкладки без dragend + промах мимо списка не открывает дубликат
  await command({ type: 'open-url', url: `${base}/page-a` })
  await command({ type: 'open-url', url: `${base}/page-b` })
  await win.waitForSelector('.side .tab >> nth=2')
  const tabsBefore = await win.locator('.side .tab').count()
  await win.evaluate(() => {
    const dt = new DataTransfer()
    const first = document.querySelector('.side .tab')
    first.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true, cancelable: true }))
    const second = document.querySelectorAll('.side .tab')[1]
    const r = second.getBoundingClientRect()
    second.dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, clientX: r.left + 10, clientY: r.top + 4, bubbles: true, cancelable: true }))
    second.dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, clientX: r.left + 10, clientY: r.top + 4, bubbles: true, cancelable: true }))
  })
  await win.waitForSelector('.side .tab.dragging')
  // Не посылаем dragend на вкладку — вместо этого уводим фокус (blur), как при срыве переноса.
  await win.evaluate(() => window.dispatchEvent(new Event('blur')))
  await win.waitForSelector('.side .tab.dragging', { state: 'detached' })
  assert.equal(await win.locator('.side .tab.drop-above, .side .tab.drop-below').count(), 0, 'линии вставки вкладок сняты')

  // Промах внутренним переносом на окно (мимо списка): drop должен быть отменён (без навигации/новой вкладки).
  const internalPrevented = await win.evaluate(() => {
    const dt = new DataTransfer()
    dt.setData('application/x-masaki-reorder', 'tab')
    dt.setData('text/uri-list', 'https://example.test/')
    const ev = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
    document.querySelector('.stage').dispatchEvent(ev)
    return ev.defaultPrevented
  })
  assert.equal(internalPrevented, true, 'промах внутренним переносом должен гаситься на окне')
  assert.equal(await win.locator('.side .tab').count(), tabsBefore, 'промах внутренним переносом не открывает дубликат вкладки')
  console.log('ok — 3b: TabList очищается после сорванного переноса и не открывает дубликат при промахе')

  // 3c. useReorder (плитки на новой вкладке): сорванный перенос без dragend возвращает плитки и чистит transform/transition
  await command({ type: 'new-tab' })
  await win.waitForSelector('.ntp .shortcuts .sc')
  const curSettings = await win.evaluate(() => window.masaki.settings.get())
  const four = ['Раз', 'Два', 'Три', 'Четыре'].map((title, i) => ({ title, url: `https://rd-${i}.test/` }))
  await app.evaluate(({ BrowserWindow }, s) => BrowserWindow.getAllWindows()[0].webContents.send('settings-changed', s), { ...curSettings, shortcuts: four })
  await win.waitForSelector('.ntp .shortcuts .sc[data-rk] >> nth=3')
  await win.evaluate(() => {
    const tiles = [...document.querySelectorAll('.ntp .shortcuts .sc[data-rk]')]
    const dt = new DataTransfer()
    tiles[0].dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true, cancelable: true }))
    const r = tiles[2].getBoundingClientRect()
    tiles[2].dispatchEvent(new DragEvent('dragenter', { dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }))
    tiles[2].dispatchEvent(new DragEvent('dragover', { dataTransfer: dt, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true }))
  })
  await win.waitForSelector('.ntp .shortcuts.rd-on .sc.rd-drag')
  // Срываем перенос без dragend (pointermove с buttons=0).
  await win.evaluate(() => window.dispatchEvent(new PointerEvent('pointermove', { buttons: 0, bubbles: true })))
  await win.waitForSelector('.ntp .shortcuts.rd-on', { state: 'detached' })
  await win.waitForTimeout(650)
  const stuckTiles = await win.evaluate(() =>
    [...document.querySelectorAll('.ntp .shortcuts .sc[data-rk]')].filter((el) => el.style.transform || el.style.transition).length
  )
  assert.equal(stuckTiles, 0, 'после сорванного переноса у плиток не должно оставаться inline transform/transition')
  console.log('ok — 3c: useReorder возвращает плитки на места без залипших transform/transition')

  // 3d. DockTabs: сорванный перенос вкладки в доке (blur, buttons=0, переключение панели) не вешает .tab-dragging
  await command({ type: 'toggle-sidebar' })
  await win.waitForSelector('.app.collapsed')
  await win.waitForTimeout(500)
  const tabCountDock = await win.locator('.dk-t').count()
  const startDockDrag = async () => {
    const b = await win.locator('.dk-t').first().boundingBox()
    await win.mouse.move(b.x + b.width / 2, b.y + b.height / 2)
    await win.mouse.down()
    await win.mouse.move(b.x + b.width / 2 + 24, b.y - 60, { steps: 6 })
    await win.waitForSelector('.app.tab-dragging')
    await win.waitForSelector('.dk-ghost')
  }
  // 1) Срыв через потерю фокуса (Alt+Tab / чужое окно)
  await startDockDrag()
  await win.evaluate(() => window.dispatchEvent(new Event('blur')))
  await win.mouse.up()
  await win.waitForSelector('.app.tab-dragging', { state: 'detached' })
  await win.waitForSelector('.dk-ghost', { state: 'detached' })
  assert.equal(await win.locator('.dk-t').count(), tabCountDock, 'отмена по blur не закрывает вкладку')

  // 2) Срыв через отпускание кнопки вне окна (pointermove с buttons=0)
  await startDockDrag()
  await win.evaluate(() => window.dispatchEvent(new PointerEvent('pointermove', { pointerId: 1, buttons: 0, clientX: 200, clientY: 200 })))
  await win.mouse.up()
  await win.waitForSelector('.app.tab-dragging', { state: 'detached' })
  await win.waitForSelector('.dk-ghost', { state: 'detached' })
  assert.equal(await win.locator('.dk-t').count(), tabCountDock, 'отмена по buttons=0 не закрывает вкладку')

  // 3) Срыв через разворот боковой панели посреди переноса
  await startDockDrag()
  await command({ type: 'toggle-sidebar' })
  await win.mouse.up()
  await win.waitForSelector('.app:not(.collapsed)')
  await win.waitForSelector('.app.tab-dragging', { state: 'detached' })
  await win.waitForSelector('.dk-ghost', { state: 'detached' })
  // Проверяем, что после всех сорванных переносов webview кликабельны (pointer-events != none)
  await win.locator('.side .tab').first().click()
  const wvPointer = await win.evaluate(() => {
    const wv = document.querySelector('webview.wv.on')
    return wv ? getComputedStyle(wv).pointerEvents : 'auto'
  })
  assert.notEqual(wvPointer, 'none', 'webview должен оставаться кликабельным после сорванных переносов')
  await shot('issue3-01-after-failed-drags')
  console.log('ok — 3d: DockTabs снимает .tab-dragging и призрак при blur, buttons=0 и переключении панели')

  // 3e. SplitDivider: срыв перетаскивания границы split не оставляет .app.resizing
  await win.locator('.side .tab', { hasText: 'page-a' }).click()
  await win.waitForTimeout(300)
  await win.locator('.side .tab', { hasText: 'page-b' }).click({ button: 'right' })
  await win.locator('.cmenu button', { hasText: 'Открыть рядом' }).click()
  await win.waitForSelector('.split-grip')
  const grip = await win.locator('.split-grip').boundingBox()
  await win.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2)
  await win.mouse.down()
  await win.waitForSelector('.app.resizing')
  await win.evaluate(() => window.dispatchEvent(new Event('blur')))
  await win.mouse.up()
  await win.waitForSelector('.app.resizing', { state: 'detached' })
  console.log('ok — 3e: SplitDivider снимает .app.resizing при срыве перетаскивания')

  // 3f. Palette: перенос текста из строки поиска не перехватывается самой .cmd и безопасно сбрасывается на .scrim
  await win.locator('.side .tab').first().click()
  await win.waitForTimeout(200)
  await command({ type: 'palette', withUrl: false })
  const palInput = win.locator('.cmd-in input:not([type=file])')
  await palInput.waitFor()
  await palInput.fill('текст для переноса в другое приложение')
  await palInput.evaluate((el) => el.select())
  // Свой dragstart из input не должен принимать drop внутри .cmd и затирать поле.
  const palCheck = await win.evaluate(() => {
    const inp = document.querySelector('.cmd-in input:not([type=file])')
    const cmd = document.querySelector('.cmd')
    const scrim = document.querySelector('.pal-layer .scrim')
    const dt = new DataTransfer()
    dt.setData('text/plain', 'переноса')
    inp.dispatchEvent(new DragEvent('dragstart', { dataTransfer: dt, bubbles: true, cancelable: true }))
    const overCmd = new DragEvent('dragover', { dataTransfer: dt, bubbles: true, cancelable: true })
    cmd.dispatchEvent(overCmd)
    const dropScrim = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true })
    scrim.dispatchEvent(dropScrim)
    inp.dispatchEvent(new DragEvent('dragend', { dataTransfer: dt, bubbles: true }))
    return { cmdPrevented: overCmd.defaultPrevented, scrimPrevented: dropScrim.defaultPrevented, value: inp.value }
  })
  assert.equal(palCheck.cmdPrevented, false, 'собственный перенос текста из input не должен перехватываться .cmd')
  assert.equal(palCheck.scrimPrevented, true, 'сброс на .scrim должен гаситься без навигации окна')
  assert.equal(palCheck.value, 'текст для переноса в другое приложение', 'текст в строке поиска не повреждён')
  await palInput.press('Escape')
  await win.waitForSelector('.pal-layer', { state: 'detached' })
  console.log('ok — 3f: Palette защищена от самоперехвата текста и неудачного сброса на scrim')

  // 3g. Страховка main-процесса (dndGuard): если Chromium потерял DragSourceSystemDragEnded
  // и Blink застрял в doing_drag_and_drop_=true (глотает все клики/клавиши), dndGuard сбрасывает
  // состояние через Input.dispatchDragEvent(dragCancel) — многократно, без зависания интерфейса.
  const cdp = await win.context().newCDPSession(win)
  await cdp.send('Input.setInterceptDrags', { enabled: true })
  try {
    for (let attempt = 1; attempt <= 2; attempt++) {
      await command({ type: 'palette', withUrl: false })
      await palInput.waitFor()
      await palInput.fill(`https://example.com/drag-recovery-${attempt}`)
      await palInput.evaluate((el) => {
        window.__dragEndCount = 0
        if (!window.__dragEndWatch) {
          window.__dragEndWatch = true
          window.addEventListener('dragend', () => { window.__dragEndCount = (window.__dragEndCount || 0) + 1 }, true)
        }
        el.focus()
        el.select()
      })
      const box = await palInput.boundingBox()
      const sx = Math.round(box.x + 60)
      const sy = Math.round(box.y + box.height / 2)
      // Начинаем доверенный HTML5 drag (Input.setInterceptDrags удерживает его без DragSourceSystemDragEnded).
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: sx, y: sy, button: 'left', buttons: 1, clickCount: 1 })
      for (let d = 10; d <= 80; d += 14) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: sx + d, y: sy + d, button: 'left', buttons: 1 })
      }
      await win.waitForTimeout(180)
      assert.equal(await win.evaluate(() => window.__dragEndCount), 0, `попытка ${attempt}: drag должен быть зависшим до восстановления`)

      // Пока doing_drag_and_drop_=true, обычный клик по .scrim проглатывается Blink и палитра НЕ закрывается.
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 20, y: 20, button: 'left', buttons: 1, clickCount: 1 })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 20, y: 20, button: 'left', buttons: 0, clickCount: 1 })
      await win.waitForTimeout(100)
      assert.equal(await win.locator('.pal-layer').count(), 1, `попытка ${attempt}: без сброса клик по scrim проглочен`)

      // Модификатор Shift НЕ должен срывать активный drag (используется во время штатного drag-and-drop).
      await app.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'Shift' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'Shift' })
      })
      await win.waitForTimeout(160)
      assert.equal(await win.evaluate(() => window.__dragEndCount), 0, `попытка ${attempt}: модификатор Shift не должен срывать drag`)

      // Обычная клавиша (не модификатор) доходит до before-input-event в main -> dndGuard вызывает dragCancel -> приходит dragend!
      await app.evaluate(({ BrowserWindow }) => {
        const wc = BrowserWindow.getAllWindows()[0].webContents
        wc.sendInputEvent({ type: 'keyDown', keyCode: 'A' })
        wc.sendInputEvent({ type: 'keyUp', keyCode: 'A' })
      })
      await waitFor(() => win.evaluate(() => window.__dragEndCount > 0), `попытка ${attempt}: dndGuard должен вернуть dragend`, 5000)

      // После сброса клик по .scrim снова работает и закрывает палитру.
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 20, y: 20, button: 'left', buttons: 1, clickCount: 1 })
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 20, y: 20, button: 'left', buttons: 0, clickCount: 1 })
      await win.waitForSelector('.pal-layer', { state: 'detached', timeout: 5000 })
    }
  } finally {
    await cdp.send('Input.setInterceptDrags', { enabled: false }).catch(() => {})
    await cdp.detach().catch(() => {})
  }
  console.log('ok — 3g: dndGuard многократно снимает зависший Blink doing_drag_and_drop_ и оживляет клики')

  assert.equal(logs.filter((l) => l.startsWith('[pageerror]')).length, 0, 'не должно быть pageerror: ' + logs.join('\n'))
  console.log('ВСЕ ПРОВЕРКИ ИШЬЮСОВ #2 И #3 ПРОЙДЕНЫ!')
} catch (e) {
  process.exitCode = 1
  console.error(e)
  if (app && win) await shot('issues-99-failure').catch(() => {})
} finally {
  fs.writeFileSync(path.join(out, 'issues-dnd-download-dot.log'), logs.join('\n'))
  await app?.close().catch(() => {})
  site.close()
  fs.rmSync(temp, { recursive: true, force: true })
}
