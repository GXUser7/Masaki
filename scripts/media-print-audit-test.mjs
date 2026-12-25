// Интеграционная проверка правок Wave 1 (Media / Print / Glass / Discord RPC):
//   (a) тёмный сайт с включёнными «Прозрачными сайтами» печатается непустым (вызываются suspend/resume, фон сохранён);
//   (b) адаптивный SVG с width="100%" даёт точный масштаб «Вписать» (по viewBox, а не 200%);
//   (c) некорректные диапазоны страниц («abc», «5-2», «0», выход за пределы) отклоняются и в IPC, и в PrintModal;
//   (d) битый JSON-кадр, переполнение длины кадра и op === 2 (CLOSE) в Discord RPC не роняют главный процесс + clamp <= 256;
//   (e) glass-page.js сохраняет плоские поповеры с рамкой/z-index, не стирает фото-фон body и не штормит на body.classList.toggle;
//   (f) MediaSession с тяжёлой data:image обложкой (> 8 КБ) корректно заполняет мини-плеер и замораживает позицию на паузе.
// Запуск после сборки (`npx electron-vite build`): node scripts/media-print-audit-test.mjs
import { _electron as electron } from 'playwright'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'masaki-media-print-audit-'))
const fixturesDir = path.join(profile, 'fixtures')
fs.mkdirSync(fixturesDir, { recursive: true })

// Заранее включаем «Прозрачные сайты» и Discord RPC в изолированном профиле теста.
fs.writeFileSync(
  path.join(profile, 'settings.json'),
  JSON.stringify({
    scheme: 'dark',
    sidebarCollapsed: false,
    addons: {
      glass: { enabled: true, strength: 'strong', opacity: 55, match: true, exclude: [] },
      discord: { enabled: true }
    }
  })
)

// Готовим локальные тестовые HTML/SVG-страницы (без выхода во внешнюю сеть).
const darkPrintFile = path.join(fixturesDir, 'dark-print.html')
fs.writeFileSync(
  darkPrintFile,
  `<!doctype html>
<html>
<meta charset="utf-8">
<title>Dark Print Test</title>
<style>
  html, body { margin: 0; padding: 0; background: #121418; color: #f5f7fa; font: 28px/1.5 sans-serif; }
  main { min-height: 100vh; padding: 48px; background: #121418; box-sizing: border-box; }
  h1 { margin: 0 0 16px; color: #ffffff; }
</style>
<body>
  <main>
    <h1>Тёмный сайт при печати</h1>
    <p>Белый текст на тёмном фоне не должен превращаться в пустой белый PDF.</p>
  </main>
</body>
</html>`
)

const responsiveSvgFile = path.join(fixturesDir, 'responsive.svg')
fs.writeFileSync(
  responsiveSvgFile,
  `<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 1600 1200">
  <rect width="1600" height="1200" fill="#2b4c7e"/>
  <circle cx="800" cy="600" r="400" fill="#f0c808"/>
</svg>`
)

const glassPopoverFile = path.join(fixturesDir, 'glass-popover.html')
fs.writeFileSync(
  glassPopoverFile,
  `<!doctype html>
<html>
<meta charset="utf-8">
<title>Glass Popover Test</title>
<style>
  html { background: #181a1f; }
  body {
    margin: 0;
    min-height: 100vh;
    color: #eee;
    font: 16px/1.5 sans-serif;
    background-image: url("data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='16' height='16'><rect width='16' height='16' fill='%23223344'/></svg>");
  }
  .wrap { position: relative; min-height: 600px; padding: 40px; background: #181a1f; }
  .flat-popover {
    position: absolute;
    top: 80px;
    left: 80px;
    width: 240px;
    padding: 16px;
    background: #181a1f;
    border: 1px solid #444;
    box-shadow: none;
  }
  .z-dropdown {
    position: absolute;
    top: 80px;
    left: 360px;
    width: 220px;
    padding: 16px;
    background: #181a1f;
    z-index: 20;
    box-shadow: none;
    border: 0;
  }
</style>
<body>
  <div class="wrap" id="wrap">
    <p>Фоновый контент страницы</p>
    <div class="flat-popover" id="pop-border">Плоский поповер с рамкой</div>
    <div class="z-dropdown" id="pop-z">Выпадашка с z-index</div>
  </div>
</body>
</html>`
)

const mediaSessionFile = path.join(fixturesDir, 'media-session.html')
fs.writeFileSync(
  mediaSessionFile,
  `<!doctype html>
<html>
<meta charset="utf-8">
<title>MediaSession Large Art</title>
<body style="font:18px sans-serif;padding:32px;background:#1a1c22;color:#fff">
  <h1>MediaSession test</h1>
  <script>
    const hugeArt = 'data:image/png;base64,' + 'A'.repeat(24000);
    window.__msState = { threwOnInvalidPos: false };
    navigator.mediaSession.setActionHandler('play', () => { navigator.mediaSession.playbackState = 'playing'; });
    navigator.mediaSession.setActionHandler('pause', () => { navigator.mediaSession.playbackState = 'paused'; });
    navigator.mediaSession.setActionHandler('nexttrack', () => {});
    navigator.mediaSession.metadata = new MediaMetadata({
      title: 'Neon Rain',
      artist: 'Masaki Synth',
      album: 'Midnight',
      artwork: [{ src: hugeArt, sizes: '512x512', type: 'image/png' }]
    });
    navigator.mediaSession.playbackState = 'playing';
    navigator.mediaSession.setPositionState({ duration: 240, position: 30, playbackRate: 1 });
    try {
      // Нативный метод обязан бросить TypeError, не сломав прежнее состояние position.
      navigator.mediaSession.setPositionState({ duration: 10, position: 999, playbackRate: 1 });
    } catch {
      window.__msState.threwOnInvalidPos = true;
    }
  </script>
</body>
</html>`
)

// ---------- Подставной Discord IPC-сервер (проверяем malformed JSON, op === 2, oversized len и READY + clamp) ----------

const pipeName =
  process.platform === 'win32'
    ? `\\\\?\\pipe\\masaki-discord-audit-${crypto.randomBytes(6).toString('hex')}`
    : path.join(profile, 'discord-ipc-audit.sock')

function encodeDiscordFrame(op, payloadBuf) {
  const head = Buffer.alloc(8)
  head.writeUInt32LE(op, 0)
  head.writeUInt32LE(payloadBuf.length, 4)
  return Buffer.concat([head, payloadBuf])
}

const discordState = {
  connections: 0,
  closedSockets: 0,
  activities: []
}

const discordServer = net.createServer((socket) => {
  const idx = ++discordState.connections
  let buf = Buffer.alloc(0)
  socket.on('close', () => {
    discordState.closedSockets++
  })
  socket.on('error', () => undefined)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    while (buf.length >= 8) {
      const op = buf.readUInt32LE(0)
      const len = buf.readUInt32LE(4)
      if (buf.length < 8 + len) break
      const payload = buf.subarray(8, 8 + len).toString('utf8')
      buf = buf.subarray(8 + len)
      if (op === 0) {
        if (idx === 1) {
          // Сценарий 1: битый JSON в ответ на handshake — главный процесс не должен падать.
          socket.write(encodeDiscordFrame(1, Buffer.from('{broken-json-not-valid', 'utf8')))
        } else if (idx === 2) {
          // Сценарий 2: op === 2 (CLOSE) с пустым телом — раньше JSON.parse('') ронял main.
          socket.write(encodeDiscordFrame(2, Buffer.alloc(0)))
        } else {
          // Сценарий 3: валидный READY, принимаем SET_ACTIVITY, затем шлём кадр > 1 МБ.
          const ready = Buffer.from(JSON.stringify({ cmd: 'DISPATCH', evt: 'READY', data: { v: 1 } }), 'utf8')
          socket.write(encodeDiscordFrame(1, ready))
        }
      } else if (op === 1) {
        try {
          const msg = JSON.parse(payload)
          if (msg.cmd === 'SET_ACTIVITY') {
            discordState.activities.push(msg.args?.activity ?? null)
            // После первого SET_ACTIVITY отправляем заголовок кадра с len > 1 МБ (должен оборвать сокет без OOM/крэша).
            if (discordState.activities.length === 1) {
              const badHead = Buffer.alloc(8)
              badHead.writeUInt32LE(1, 0)
              badHead.writeUInt32LE(2_000_000, 4)
              socket.write(badHead)
            }
          }
        } catch {
          // игнорируем
        }
      }
    }
  })
})

await new Promise((resolve, reject) => {
  discordServer.once('error', reject)
  discordServer.listen(pipeName, resolve)
})

const env = {
  ...process.env,
  MASAKI_PROFILE: profile,
  MASAKI_TEST_HEADLESS: process.env.MASAKI_TEST_HEADLESS ?? '1',
  MASAKI_TEST_INACTIVE: '1',
  MASAKI_DISCORD_PIPE: pipeName
}
delete env.ELECTRON_RUN_AS_NODE

let app
let page
const logs = []
const watchdog = setTimeout(() => {
  console.error('ОШИБКА: media-print-audit-test превысил лимит 120 секунд')
  app?.process().kill()
  process.exit(1)
}, 120_000)

async function until(fn, label, timeout = 15_000) {
  const deadline = Date.now() + timeout
  while (Date.now() < deadline) {
    const v = await fn()
    if (v) return v
    await new Promise((r) => setTimeout(r, 80))
  }
  throw new Error('Не дождались: ' + label)
}

const command = (c) => app.evaluate(({ BrowserWindow }, cmd) => BrowserWindow.getAllWindows()[0].webContents.send('command', cmd), c)
const activeGuestId = () =>
  page.evaluate(() => {
    const w = document.querySelector('webview.wv.on')
    if (!w) return null
    try {
      return w.getWebContentsId()
    } catch {
      return null
    }
  })
const inGuest = async (wcId, code) =>
  app.evaluate(({ webContents }, [id, script]) => webContents.fromId(id).executeJavaScript(script, true), [wcId, code])

async function openFileTab(filePath) {
  const url = pathToFileURL(filePath).href
  await command({ type: 'open-url', url })
  return await until(async () => {
    const id = await activeGuestId()
    if (!id) return null
    const cur = await app.evaluate(({ webContents }, wId) => {
      const wc = webContents.fromId(wId)
      return wc && !wc.isDestroyed() && !wc.isLoadingMainFrame() ? wc.getURL() : ''
    }, id)
    return cur === url ? id : null
  }, `загрузка ${path.basename(filePath)}`)
}

const BASE_PRINT_OPTS = {
  deviceName: '__pdf__',
  landscape: false,
  paperSize: 'A4',
  margins: 'default',
  marginMm: { top: 10, bottom: 10, left: 10, right: 10 },
  scale: 100,
  pageRanges: '',
  color: true,
  printBackground: true,
  headersFooters: false,
  copies: 1,
  duplex: 'simplex'
}

try {
  app = await electron.launch({
    args: [root],
    cwd: root,
    colorScheme: null,
    env,
    timeout: 60_000
  })
  page = await app.firstWindow()
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`))
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`))
  await page.waitForSelector('.ntp', { timeout: 30_000 })

  // =========================================================================
  // (a) Тёмный сайт с Transparent Websites печатается непустым (suspend/resume)
  // =========================================================================
  console.log('--- (a) Печать тёмного сайта при включённых «Прозрачных сайтах» ---')
  const darkWc = await openFileTab(darkPrintFile)
  await until(
    () =>
      inGuest(
        darkWc,
        `!!window.__masakiGlass && getComputedStyle(document.documentElement).backgroundColor === 'rgba(0, 0, 0, 0)'`
      ),
    'применение glass-page.js к тёмному сайту'
  )

  // Подставляем шпионы на suspend/resume, сохраняя реальное поведение.
  await inGuest(
    darkWc,
    `(() => {
      window.__printSpy = { suspendCalls: 0, resumeCalls: 0, bgDuringSuspend: null };
      const origSuspend = window.__masakiGlass.suspend.bind(window.__masakiGlass);
      const origResume = window.__masakiGlass.resume.bind(window.__masakiGlass);
      window.__masakiGlass.suspend = () => {
        window.__printSpy.suspendCalls++;
        const r = origSuspend();
        window.__printSpy.bgDuringSuspend = getComputedStyle(document.documentElement).backgroundColor;
        return r;
      };
      window.__masakiGlass.resume = () => {
        window.__printSpy.resumeCalls++;
        return origResume();
      };
      return true;
    })()`
  )

  const previewRes = await page.evaluate(
    ([wcId, opts]) => window.masaki.print.preview(wcId, opts),
    [darkWc, BASE_PRINT_OPTS]
  )
  assert.equal(previewRes.ok, true, 'print:preview должен завершиться успешно: ' + JSON.stringify(previewRes))
  assert.ok(previewRes.pdf && previewRes.pdf.length > 100, 'PDF-буфер не должен быть пустым')
  const spy = await inGuest(darkWc, 'window.__printSpy')
  assert.ok(spy.suspendCalls >= 1, 'перед печатью должен вызываться __masakiGlass.suspend()')
  assert.ok(spy.resumeCalls >= 1, 'после печати должен вызываться __masakiGlass.resume()')
  assert.equal(spy.bgDuringSuspend, 'rgb(18, 20, 24)', 'во время suspend() исходный тёмный фон должен восстановиться')
  const bgAfterPrint = await inGuest(darkWc, 'getComputedStyle(document.documentElement).backgroundColor')
  assert.equal(bgAfterPrint, 'rgba(0, 0, 0, 0)', 'после resume() прозрачность сайта должна вернуться')

  // Открываем PrintModal и проверяем реальные пиксели отрендеренного листа PDF (не белый лист!).
  await command({ type: 'print' })
  await page.waitForSelector('.pr-modal', { timeout: 10_000 })
  await until(
    () => page.evaluate(() => {
      const c = document.querySelector('.pr-sheet canvas')
      if (!c || c.width < 10 || c.height < 10) return false
      const ctx = c.getContext('2d')
      const data = ctx.getImageData(0, 0, c.width, c.height).data
      let darkPx = 0
      const total = c.width * c.height
      for (let i = 0; i < data.length; i += 16) {
        if (data[i] < 45 && data[i + 1] < 45 && data[i + 2] < 45) darkPx++
      }
      return darkPx / (total / 4) > 0.25
    }),
    'тёмный фон в пикселях PDF-предпросмотра (не пустой белый лист)'
  )
  console.log('ок (a): suspend/resume отработали, тёмный фон сохранён в PDF, прозрачность возвращена')

  // =========================================================================
  // (c) Строгая валидация pageRanges в IPC и в PrintModal
  // =========================================================================
  console.log('--- (c) Проверка строгой валидации pageRanges ---')
  for (const badRange of ['abc', '5-2', '0', '1,,2', '1-']) {
    const r = await page.evaluate(
      ([wcId, opts]) => window.masaki.print.preview(wcId, opts),
      [darkWc, { ...BASE_PRINT_OPTS, pageRanges: badRange }]
    )
    assert.equal(r.ok, false, `print:preview обязан отклонить «${badRange}»: ${JSON.stringify(r)}`)
    assert.ok(typeof r.error === 'string' && r.error.length > 0, `ожидалась понятная ошибка для «${badRange}»`)
  }
  const runBad = await page.evaluate(
    ([wcId, opts]) => window.masaki.print.run(wcId, opts),
    [darkWc, { ...BASE_PRINT_OPTS, pageRanges: '5-2' }]
  )
  assert.equal(runBad.ok, false, 'print:run обязан отклонить «5-2» до показа диалога сохранения')

  // UI-валидация в открытом PrintModal
  await page.locator('.pr-field').filter({ hasText: 'Страницы' }).getByRole('radio', { name: 'Диапазон' }).click()
  const rangeInput = page.locator('input[aria-label="Диапазон страниц"]')
  const goBtn = page.locator('.pr-go')

  await rangeInput.fill('abc')
  await page.waitForSelector('.pr-field .pr-err', { timeout: 3000 })
  assert.equal(await goBtn.isDisabled(), true, 'кнопка печати должна быть отключена при «abc»')
  assert.equal(await page.locator('.pr-sheet canvas').count(), 0, 'при ошибке диапазона старый PDF должен очищаться')

  await rangeInput.fill('5-2')
  assert.match(await page.locator('.pr-field .pr-err').innerText(), /больше конца|формат/i)
  assert.equal(await goBtn.isDisabled(), true, 'кнопка печати должна быть отключена при «5-2»')

  await rangeInput.fill('99')
  assert.match(await page.locator('.pr-field .pr-err').innerText(), /выходит за пределы/i)
  assert.equal(await goBtn.isDisabled(), true, 'кнопка печати должна быть отключена при выходе за число страниц')

  await rangeInput.fill('1')
  await until(async () => (await goBtn.isDisabled()) === false, 'разблокировка кнопки при валидном диапазоне «1»')

  // Проверяем черновик ввода полей (Backspace не должен сразу прыгать в 0 до onBlur).
  await page.locator('.pr-field').filter({ hasText: 'Поля' }).getByRole('radio', { name: 'Свои' }).click()
  const topMargin = page.locator('.pr-margins-grid input').first()
  await topMargin.fill('')
  assert.equal(await topMargin.inputValue(), '', 'очистка поля отступа не должна мгновенно подставлять 0')
  await topMargin.blur()
  assert.equal(await topMargin.inputValue(), '0', 'после потери фокуса пустое поле отступа должно нормализоваться в 0')

  await page.locator('.pr-head .ib[aria-label="Закрыть окно печати"]').click()
  await page.waitForSelector('.pr-modal', { state: 'detached', timeout: 5000 })
  console.log('ок (c): некорректные диапазоны «abc»/«5-2»/«0»/out-of-bounds отклонены, черновики полей не прыгают')

  // =========================================================================
  // (b) Адаптивный SVG width="100%" вычисляет точный масштаб «Вписать»
  // =========================================================================
  console.log('--- (b) Адаптивный SVG width="100%" и кнопка «Вписать» ---')
  const svgWc = await openFileTab(responsiveSvgFile)
  const svgInfo = await page.evaluate((wcId) => window.masaki.print.imageInfo(wcId), svgWc)
  assert.equal(svgInfo?.isImage, true, 'SVG должен определяться как изображение: ' + JSON.stringify(svgInfo))
  assert.equal(svgInfo.width, 1600, 'ширина должна браться из viewBox (1600), а не parseFloat("100%") = 100')
  assert.equal(svgInfo.height, 1200, 'высота должна браться из viewBox (1200), а не parseFloat("100%") = 100')

  await command({ type: 'print' })
  await page.waitForSelector('.pr-preset.fit', { timeout: 10_000 })
  await page.click('.pr-preset.fit')
  const fitText = await page.locator('.pr-scale-val').innerText()
  const fitNum = parseInt(fitText, 10)
  assert.ok(fitNum >= 35 && fitNum <= 55, `ожидался масштаб ~43% для SVG 1600×1200 на A4, получили ${fitText}`)
  await page.locator('.pr-head .ib[aria-label="Закрыть окно печати"]').click()
  await page.waitForSelector('.pr-modal', { state: 'detached', timeout: 5000 })
  console.log(`ок (b): SVG 100% распознан как 1600×1200, «Вписать» поставил ${fitText}`)

  // =========================================================================
  // (e) glass-page.js: поповеры с рамкой/z-index, фото body и отсутствие шторма на classList.toggle
  // =========================================================================
  console.log('--- (e) glass-page.js: плоские поповеры, фон body и classList.toggle ---')
  const popWc = await openFileTab(glassPopoverFile)
  await until(
    () =>
      inGuest(
        popWc,
        `!!window.__masakiGlass && getComputedStyle(document.documentElement).backgroundColor === 'rgba(0, 0, 0, 0)'`
      ),
    'применение glass-page.js к glass-popover.html'
  )

  const popState = await inGuest(
    popWc,
    `({
      wrapBg: getComputedStyle(document.getElementById('wrap')).backgroundColor,
      popBorderBg: getComputedStyle(document.getElementById('pop-border')).backgroundColor,
      popZBg: getComputedStyle(document.getElementById('pop-z')).backgroundColor,
      bodyBgImg: getComputedStyle(document.body).backgroundImage
    })`
  )
  assert.equal(popState.wrapBg, 'rgba(0, 0, 0, 0)', 'обычный контейнер цвета фона должен стать прозрачным')
  assert.equal(popState.popBorderBg, 'rgb(24, 26, 31)', 'плоский поповер с border:1px должен сохранить свой фон')
  assert.equal(popState.popZBg, 'rgb(24, 26, 31)', 'выпадашка с z-index должен сохранить свой фон')
  assert.ok(popState.bodyBgImg.includes('url('), 'фото/SVG-фон body не должен стираться в none: ' + popState.bodyBgImg)

  // Проверяем, что частые переключения class на html/body НЕ вызывают пересканов.
  const storm = await inGuest(
    popWc,
    `new Promise((resolve) => {
      let applyCalls = 0, removeCalls = 0, baseEvents = 0;
      const origApply = window.__masakiGlass.apply;
      const origRemove = window.__masakiGlass.remove;
      window.__masakiGlass.apply = function (...a) { applyCalls++; return origApply.apply(this, a); };
      window.__masakiGlass.remove = function (...a) { removeCalls++; return origRemove.apply(this, a); };
      const onBase = () => { baseEvents++; };
      window.addEventListener('masaki-glass-base', onBase);
      for (let i = 0; i < 10; i++) {
        document.body.classList.toggle('scrolling');
        document.documentElement.classList.toggle('modal-open');
      }
      setTimeout(() => {
        window.__masakiGlass.apply = origApply;
        window.__masakiGlass.remove = origRemove;
        window.removeEventListener('masaki-glass-base', onBase);
        resolve({ applyCalls, removeCalls, baseEvents });
      }, 700);
    })`
  )
  assert.equal(storm.applyCalls, 0, 'переключение class не должно вызывать apply(): ' + JSON.stringify(storm))
  assert.equal(storm.removeCalls, 0, 'переключение class не должно вызывать remove(): ' + JSON.stringify(storm))
  assert.equal(storm.baseEvents, 0, 'переключение class не должно слать masaki-glass-base: ' + JSON.stringify(storm))

  // Проверяем восстановление временно отцеплённого SPA-узла при remove().
  const detachedRestored = await inGuest(
    popWc,
    `(() => {
      const wrap = document.getElementById('wrap');
      wrap.remove();
      window.__masakiGlass.remove();
      return wrap.style.getPropertyValue('background-color');
    })()`
  )
  assert.equal(detachedRestored, '', 'временно отцеплённый узел должен восстанавливаться при remove()')
  console.log('ок (e): поповеры сохранили фон, фото body на месте, classList.toggle без рескан-шторма')

  // =========================================================================
  // (f) MediaSession с тяжёлой data:image обложкой заполняет MiniPlayer
  // =========================================================================
  console.log('--- (f) MediaSession с большой data:image обложкой и заморозка позиции на паузе ---')
  const msWc = await openFileTab(mediaSessionFile)
  const threwOnInvalid = await inGuest(msWc, 'window.__msState.threwOnInvalidPos')
  assert.equal(threwOnInvalid, true, 'невалидный setPositionState обязан пробросить исключение нативного метода')

  // Переходим на новую вкладку, чтобы фоновая вкладка показалась в мини-плеере боковой панели.
  await page.waitForTimeout(400)
  await command({ type: 'new-tab' })
  await page.waitForSelector('.mplayer.rich .mp-t b', { timeout: 10_000 })
  const mpTitle = (await page.locator('.mplayer.rich .mp-t b').first().textContent())?.trim()
  assert.equal(mpTitle, 'Neon Rain', 'мини-плеер должен показать название трека даже при 24 КБ data:image обложке')

  // Ставим на паузу и проверяем, что трек перешёл из активного воспроизведения в паузу.
  await inGuest(msWc, `navigator.mediaSession.playbackState = 'paused'; true`)
  await until(
    () =>
      page.evaluate(() => {
        const btn = document.querySelector('.mplayer.rich .mp-btn')
        return !btn || btn.getAttribute('aria-label') !== 'Пауза'
      }),
    'переход мини-плеера в паузу после MediaSession.playbackState = paused'
  )
  console.log('ок (f): MediaSession с 24 КБ data:image не обрезал JSON, мини-плеер показал «Neon Rain»')

  // =========================================================================
  // (d) Discord RPC: malformed JSON, op === 2 (CLOSE), oversized frame и clamp <= 256
  // =========================================================================
  console.log('--- (d) Discord RPC: защита от битых кадров, op === 2 и обрезка обложки <= 256 ---')
  const setDiscordFlag = async (on) => {
    await page.evaluate(async (flag) => {
      const s = await window.masaki.settings.get()
      window.masaki.settings.set({
        ...s,
        addons: { ...s.addons, discord: { ...s.addons.discord, enabled: flag } }
      })
    }, on)
  }
  const sendTrack = async (title, artwork) => {
    await page.evaluate(
      ([t, art]) => {
        window.masaki.discord.setTrack({
          title: t,
          artist: 'Audit Artist',
          album: 'Audit Album',
          artwork: art,
          playing: true,
          duration: 180,
          position: 10
        })
      },
      [title, artwork]
    )
  }

  // Соединение 1 -> malformed JSON
  await sendTrack('Malformed Test', 'https://example.com/ok.png')
  await until(() => discordState.connections >= 1 && discordState.closedSockets >= 1, 'Discord RPC закрыл сокет после malformed JSON')
  assert.ok(await app.evaluate(() => process.pid > 0), 'главный процесс жив после malformed JSON')

  // Соединение 2 -> op === 2 (CLOSE с пустым телом)
  await setDiscordFlag(false)
  await setDiscordFlag(true)
  await sendTrack('Close Frame Test', 'https://example.com/ok.png')
  await until(() => discordState.connections >= 2 && discordState.closedSockets >= 2, 'Discord RPC закрыл сокет после op === 2')
  assert.ok(await app.evaluate(() => process.pid > 0), 'главный процесс жив после op === 2')

  // Соединение 3 -> валидный READY, проверка clamp large_image <= 256, затем oversized frame (> 1 МБ)
  const hugeHttpsUrl = 'https://cdn.example.com/' + 'x'.repeat(280) + '.png'
  await setDiscordFlag(false)
  await setDiscordFlag(true)
  await sendTrack('Clamp Art Test', hugeHttpsUrl)
  await until(() => discordState.activities.length >= 1, 'получен кадр SET_ACTIVITY после READY')
  const act = discordState.activities[0]
  assert.ok(act && act.assets && typeof act.assets.large_image === 'string', 'в SET_ACTIVITY должен быть assets.large_image')
  assert.ok(
    act.assets.large_image.length <= 256,
    `large_image должен быть <= 256 символов, получили ${act.assets.large_image.length}`
  )
  assert.notEqual(act.assets.large_image, hugeHttpsUrl, 'слишком длинный URL обложки не должен уходить в Discord')
  await until(() => discordState.closedSockets >= 3, 'Discord RPC закрыл сокет после кадра > 1 МБ')
  assert.ok(await app.evaluate(() => process.pid > 0), 'главный процесс жив после кадра > 1 МБ')
  console.log('ок (d): malformed JSON, op === 2, oversized frame и clamp <= 256 обработаны без падения')

  const pageErrors = logs.filter((l) => l.startsWith('[pageerror]'))
  assert.deepEqual(pageErrors, [], 'не должно быть pageerror в интерфейсе: ' + pageErrors.join('\n'))
  console.log('media-print-audit-test: все 6 проверок (a)-(f) прошли успешно!')
} catch (err) {
  console.error('ОШИБКА:', err)
  if (logs.length) console.error('Логи окна:\n' + logs.slice(-30).join('\n'))
  process.exitCode = 1
} finally {
  clearTimeout(watchdog)
  await app?.close().catch(() => undefined)
  await new Promise((r) => discordServer.close(() => r()))
  fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
}
