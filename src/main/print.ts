// Стилизованная печать Masaki: список принтеров, живой PDF-предпросмотр с настраиваемым масштабом,
// печать напрямую на выбранный принтер (silent) или сохранение PDF, плюс определение страниц-картинок (раскрасок).

import { dialog, ipcMain, webContents, type BrowserWindow, type PrintToPDFOptions, type WebContents, type WebContentsPrintOptions } from 'electron'
import fs from 'fs'
import path from 'path'
import type { PrinterInfo, PrintOptions } from '../shared/types'

interface PrintHooks {
  isUi(wc: WebContents): boolean
  parentWin(wc: WebContents): BrowserWindow | null
  getDownloadDir(): string
}

const MM_PER_INCH = 25.4
const PX_PER_INCH = 96
const PRINT_TIMEOUT_MS = 60_000
const PDF_TIMEOUT_MS = 30_000
const JS_TIMEOUT_MS = 3_000
const MAX_PAGE_NUM = 100_000

const guestQueues = new Map<number, Promise<unknown>>()
const previewSeq = new Map<number, number>()

function clamp(n: number, min: number, max: number): number {
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : min
}

function pdfMarginsInches(opts: PrintOptions): { top: number; bottom: number; left: number; right: number } {
  if (opts.margins === 'none') return { top: 0, bottom: 0, left: 0, right: 0 }
  if (opts.margins === 'minimum') return { top: 0.16, bottom: 0.16, left: 0.16, right: 0.16 }
  if (opts.margins === 'custom' && opts.marginMm) {
    return {
      top: clamp(opts.marginMm.top, 0, 80) / MM_PER_INCH,
      bottom: clamp(opts.marginMm.bottom, 0, 80) / MM_PER_INCH,
      left: clamp(opts.marginMm.left, 0, 80) / MM_PER_INCH,
      right: clamp(opts.marginMm.right, 0, 80) / MM_PER_INCH
    }
  }
  return { top: 0.4, bottom: 0.4, left: 0.4, right: 0.4 }
}

function nativeMargins(opts: PrintOptions): WebContentsPrintOptions['margins'] {
  if (opts.margins === 'none') return { marginType: 'none' }
  if (opts.margins === 'minimum') return { marginType: 'printableArea' }
  if (opts.margins === 'custom' && opts.marginMm) {
    return {
      marginType: 'custom',
      top: Math.round((clamp(opts.marginMm.top, 0, 80) / MM_PER_INCH) * PX_PER_INCH),
      bottom: Math.round((clamp(opts.marginMm.bottom, 0, 80) / MM_PER_INCH) * PX_PER_INCH),
      left: Math.round((clamp(opts.marginMm.left, 0, 80) / MM_PER_INCH) * PX_PER_INCH),
      right: Math.round((clamp(opts.marginMm.right, 0, 80) / MM_PER_INCH) * PX_PER_INCH)
    }
  }
  return { marginType: 'default' }
}

export type ParsedPageRanges =
  | { ok: true; ranges: { from: number; to: number }[] | undefined; normalized: string | undefined }
  | { ok: false; error: string }

/** Строгий разбор строки диапазонов «1-3, 5» в 0-indexed интервалы с проверкой синтаксиса и границ. */
export function parsePageRanges(raw: string, maxPages?: number): ParsedPageRanges {
  const s = (raw ?? '').trim()
  if (!s) return { ok: true, ranges: undefined, normalized: undefined }
  const out: { from: number; to: number }[] = []
  const parts = s.split(',')
  for (const rawPart of parts) {
    const p = rawPart.trim()
    if (!p) return { ok: false, error: 'Некорректный диапазон страниц (пример: 1-3, 5)' }
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(p)
    if (!m) return { ok: false, error: 'Некорректный диапазон страниц (пример: 1-3, 5)' }
    const a = parseInt(m[1], 10)
    const b = m[2] !== undefined ? parseInt(m[2], 10) : a
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1) {
      return { ok: false, error: 'Номера страниц начинаются с 1' }
    }
    if (b < a) {
      return { ok: false, error: `Начало диапазона больше конца (${a}-${b})` }
    }
    if (b > MAX_PAGE_NUM) {
      return { ok: false, error: 'Слишком большой номер страницы' }
    }
    if (typeof maxPages === 'number' && maxPages > 0 && b > maxPages) {
      return { ok: false, error: `Страница ${b} выходит за пределы документа (всего ${maxPages})` }
    }
    out.push({ from: a - 1, to: b - 1 })
  }
  const normalized = out.map((r) => (r.from === r.to ? String(r.from + 1) : `${r.from + 1}-${r.to + 1}`)).join(', ')
  return { ok: true, ranges: out, normalized }
}

function countPdfPages(buf: Buffer): number {
  const matches = buf.toString('latin1').match(/\/Type\s*\/Page\b(?!s)/g)
  return matches ? matches.length : 1
}

function resolveGuest(wcId: unknown, sender: WebContents, isUi: (wc: WebContents) => boolean): WebContents | null {
  if (!isUi(sender) || typeof wcId !== 'number' || !Number.isSafeInteger(wcId)) return null
  const wc = webContents.fromId(wcId)
  if (!wc || wc.isDestroyed() || wc.getType() !== 'webview') return null
  if (wc.hostWebContents !== sender) return null
  return wc
}

/** Выполнить операцию над гостем, гарантированно завершив обещание при destroyed / render-process-gone / таймауте. */
function withGuestGuard<T>(guest: WebContents, timeoutMs: number, timeoutMsg: string, start: () => Promise<T>): Promise<T> {
  if (guest.isDestroyed()) return Promise.reject(new Error('Вкладка закрыта'))
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const cleanup = (): void => {
      clearTimeout(timer)
      if (!guest.isDestroyed()) {
        guest.removeListener('destroyed', onGone)
        guest.removeListener('render-process-gone', onGone)
      }
    }
    const ok = (val: T): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(val)
    }
    const fail = (err: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(err)
    }
    const onGone = (): void => fail(new Error('Вкладка была закрыта или перезагружена'))
    const timer = setTimeout(() => fail(new Error(timeoutMsg)), timeoutMs)
    timer.unref?.()
    guest.once('destroyed', onGone)
    guest.once('render-process-gone', onGone)
    try {
      start().then(ok, (err) => fail(err instanceof Error ? err : new Error(String(err))))
    } catch (err) {
      fail(err instanceof Error ? err : new Error(String(err)))
    }
  })
}

/** Сериализовать операции печати/рендера PDF по guest.id, чтобы grayscale CSS и suspend/resume не перемешивались. */
function enqueueGuest<T>(guest: WebContents, task: () => Promise<T>): Promise<T> {
  const id = guest.id
  const prev = guestQueues.get(id) ?? Promise.resolve()
  const next = prev
    .catch(() => undefined)
    .then(() => {
      if (guest.isDestroyed()) throw new Error('Вкладка закрыта')
      return task()
    })
  const tail = next.then(
    () => undefined,
    () => undefined
  )
  guestQueues.set(id, tail)
  void tail.finally(() => {
    if (guestQueues.get(id) === tail) guestQueues.delete(id)
  })
  return next
}

/** Временно отключить прозрачность «Прозрачных сайтов» на время печати, чтобы тёмные сайты не выходили белыми на белом. */
async function withGlassSuspended<T>(guest: WebContents, fn: () => Promise<T>): Promise<T> {
  await withGuestGuard(guest, JS_TIMEOUT_MS, 'Таймаут подготовки страницы', () =>
    guest.executeJavaScript('window.__masakiGlass?.suspend?.()', true)
  ).catch(() => undefined)
  try {
    return await fn()
  } finally {
    if (!guest.isDestroyed()) {
      await withGuestGuard(guest, JS_TIMEOUT_MS, 'Таймаут восстановления страницы', () =>
        guest.executeJavaScript('window.__masakiGlass?.resume?.()', true)
      ).catch(() => undefined)
    }
  }
}

async function renderPdf(guest: WebContents, opts: PrintOptions): Promise<Buffer> {
  const parsed = parsePageRanges(opts.pageRanges || '')
  if (!parsed.ok) throw new Error(parsed.error)

  const pdfOpts: PrintToPDFOptions = {
    pageSize: opts.paperSize,
    landscape: !!opts.landscape,
    scale: clamp((opts.scale || 100) / 100, 0.1, 2.0),
    margins: pdfMarginsInches(opts),
    printBackground: !!opts.printBackground,
    displayHeaderFooter: !!opts.headersFooters,
    preferCSSPageSize: false
  }
  if (parsed.normalized) pdfOpts.pageRanges = parsed.normalized

  return enqueueGuest(guest, () =>
    withGlassSuspended(guest, async () => {
      let cssKey: string | null = null
      if (!opts.color) {
        try {
          cssKey = await withGuestGuard(guest, JS_TIMEOUT_MS, 'Таймаут применения фильтра', () =>
            guest.insertCSS(':root { filter: grayscale(1) !important; }')
          )
        } catch {
          cssKey = null
        }
      }
      try {
        return await withGuestGuard(guest, PDF_TIMEOUT_MS, 'Таймаут формирования PDF', () => guest.printToPDF(pdfOpts))
      } finally {
        if (cssKey && !guest.isDestroyed()) {
          await guest.removeInsertedCSS(cssKey).catch(() => undefined)
        }
      }
    })
  )
}

export function registerPrintIpc(hooks: PrintHooks): void {
  ipcMain.handle('print:printers', async (e): Promise<PrinterInfo[]> => {
    if (!hooks.isUi(e.sender)) return []
    try {
      const list = await e.sender.getPrintersAsync()
      return list.map((p) => {
        const extra = p as unknown as { isDefault?: boolean; status?: number }
        return {
          name: p.name,
          displayName: p.displayName || p.name,
          isDefault: !!extra.isDefault,
          status: extra.status ?? 0
        }
      })
    } catch {
      return []
    }
  })

  ipcMain.handle('print:image-info', async (e, wcId: unknown) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return null
    try {
      return (await withGuestGuard(guest, JS_TIMEOUT_MS, 'Таймаут чтения изображения', () =>
        guest.executeJavaScript(`(() => {
        const root = document.documentElement;
        if (root && root.tagName.toLowerCase() === 'svg') {
          const parseSvgLen = (raw) => {
            if (!raw) return 0;
            const s = raw.trim();
            if (!s || /(%|vw|vh|vmin|vmax|em|rem)$/i.test(s)) return 0;
            const m = /^([+-]?(?:\\d+\\.?\\d*|\\.\\d+))(px|mm|cm|in|pt|pc)?$/i.exec(s);
            if (!m) return 0;
            const val = parseFloat(m[1]);
            if (!Number.isFinite(val) || val <= 0) return 0;
            const unit = (m[2] || 'px').toLowerCase();
            if (unit === 'in') return val * 96;
            if (unit === 'cm') return val * (96 / 2.54);
            if (unit === 'mm') return val * (96 / 25.4);
            if (unit === 'pt') return val * (96 / 72);
            if (unit === 'pc') return val * 16;
            return val;
          };
          const vb = root.getAttribute('viewBox')?.trim().split(/[\\s,]+/).map(Number);
          const vbW = vb && vb.length === 4 && Number.isFinite(vb[2]) && vb[2] > 0 ? vb[2] : 0;
          const vbH = vb && vb.length === 4 && Number.isFinite(vb[3]) && vb[3] > 0 ? vb[3] : 0;
          const rect = root.getBoundingClientRect();
          const w = parseSvgLen(root.getAttribute('width')) || vbW || rect.width;
          const h = parseSvgLen(root.getAttribute('height')) || vbH || rect.height;
          if (w > 0 && h > 0) return { isImage: true, width: w, height: h };
        }
        const imgs = [...document.querySelectorAll('img')].filter((i) => i.naturalWidth > 0 && i.naturalHeight > 0);
        if (document.contentType && document.contentType.startsWith('image/') && imgs[0]) {
          return { isImage: true, width: imgs[0].naturalWidth, height: imgs[0].naturalHeight };
        }
        if (imgs.length === 1 && (document.body?.innerText || '').trim().length < 80) {
          return { isImage: true, width: imgs[0].naturalWidth, height: imgs[0].naturalHeight };
        }
        return { isImage: false, width: 0, height: 0 };
      })()`)
      )) as { isImage: boolean; width: number; height: number }
    } catch {
      return null
    }
  })

  ipcMain.handle('print:preview', async (e, wcId: unknown, opts: PrintOptions) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return { ok: false, error: 'Вкладка недоступна для печати' }
    const parsed = parsePageRanges(opts.pageRanges || '')
    if (!parsed.ok) return { ok: false, error: parsed.error }
    const seq = (previewSeq.get(guest.id) ?? 0) + 1
    previewSeq.set(guest.id, seq)
    try {
      const buf = await enqueueGuest(guest, async () => {
        if (previewSeq.get(guest.id) !== seq) return null
        return withGlassSuspended(guest, async () => {
          let cssKey: string | null = null
          if (!opts.color) {
            try {
              cssKey = await withGuestGuard(guest, JS_TIMEOUT_MS, 'Таймаут применения фильтра', () =>
                guest.insertCSS(':root { filter: grayscale(1) !important; }')
              )
            } catch {
              cssKey = null
            }
          }
          try {
            const pdfOpts: PrintToPDFOptions = {
              pageSize: opts.paperSize,
              landscape: !!opts.landscape,
              scale: clamp((opts.scale || 100) / 100, 0.1, 2.0),
              margins: pdfMarginsInches(opts),
              printBackground: !!opts.printBackground,
              displayHeaderFooter: !!opts.headersFooters,
              preferCSSPageSize: false
            }
            if (parsed.normalized) pdfOpts.pageRanges = parsed.normalized
            return await withGuestGuard(guest, PDF_TIMEOUT_MS, 'Таймаут формирования PDF', () => guest.printToPDF(pdfOpts))
          } finally {
            if (cssKey && !guest.isDestroyed()) {
              await guest.removeInsertedCSS(cssKey).catch(() => undefined)
            }
          }
        })
      })
      if (!buf) return { ok: false, superseded: true }
      return { ok: true, pdf: new Uint8Array(buf), pages: countPdfPages(buf) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('print:run', async (e, wcId: unknown, opts: PrintOptions) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return { ok: false, error: 'Вкладка недоступна для печати' }
    const parsed = parsePageRanges(opts.pageRanges || '')
    if (!parsed.ok) return { ok: false, error: parsed.error }

    const owner = hooks.parentWin(e.sender)
    if (!opts.deviceName || opts.deviceName === '__pdf__') {
      try {
        const title = (guest.getTitle() || 'документ').replace(/[\\/:*?"<>|]+/g, ' ').trim() || 'документ'
        const dlgOpts: Electron.SaveDialogOptions = {
          title: 'Сохранить PDF',
          defaultPath: path.join(hooks.getDownloadDir(), `${title}.pdf`),
          filters: [{ name: 'PDF', extensions: ['pdf'] }]
        }
        const { canceled, filePath } = owner ? await dialog.showSaveDialog(owner, dlgOpts) : await dialog.showSaveDialog(dlgOpts)
        if (canceled || !filePath) return { ok: false, canceled: true }
        if (guest.isDestroyed()) return { ok: false, error: 'Вкладка была закрыта' }
        const buf = await renderPdf(guest, opts)
        await fs.promises.writeFile(filePath, buf)
        return { ok: true, savedPath: filePath }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    const nativeOpts: WebContentsPrintOptions = {
      silent: true,
      deviceName: opts.deviceName,
      printBackground: !!opts.printBackground,
      color: !!opts.color,
      landscape: !!opts.landscape,
      copies: Math.round(clamp(opts.copies || 1, 1, 99)),
      scaleFactor: Math.round(clamp(opts.scale || 100, 10, 200)),
      pageSize: opts.paperSize,
      margins: nativeMargins(opts),
      duplexMode: opts.duplex || 'simplex'
    }
    if (opts.headersFooters) {
      const title = (guest.getTitle() || '').trim()
      const url = guest.getURL() || ''
      const date = new Date().toLocaleDateString('ru-RU')
      nativeOpts.header = title ? `${date} — ${title}` : date
      nativeOpts.footer = url
    }
    if (parsed.ranges) nativeOpts.pageRanges = parsed.ranges

    try {
      return await enqueueGuest(guest, () =>
        withGlassSuspended(guest, () =>
          withGuestGuard<{ ok: boolean; error?: string }>(
            guest,
            PRINT_TIMEOUT_MS,
            'Принтер не ответил вовремя',
            () =>
              new Promise((resolve) => {
                try {
                  guest.print(nativeOpts, (success, failureReason) => {
                    resolve(success ? { ok: true } : { ok: false, error: failureReason || 'Принтер не принял задание' })
                  })
                } catch (err) {
                  resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
                }
              })
          )
        )
      )
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('print:system', async (e, wcId: unknown) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return
    await enqueueGuest(guest, () =>
      withGlassSuspended(guest, () =>
        withGuestGuard<void>(
          guest,
          PRINT_TIMEOUT_MS * 5,
          'Системный диалог печати закрыт по таймауту',
          () =>
            new Promise((resolve) => {
              try {
                guest.print({ silent: false }, () => resolve())
              } catch {
                resolve()
              }
            })
        )
      )
    ).catch(() => undefined)
  })
}
