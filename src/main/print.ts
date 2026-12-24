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

/** Разбор строки диапазонов «1-3, 5» в 0-indexed интервалы для webContents.print. */
function parsePageRanges(raw: string): { from: number; to: number }[] | undefined {
  const s = raw.trim()
  if (!s) return undefined
  const out: { from: number; to: number }[] = []
  for (const part of s.split(',')) {
    const p = part.trim()
    if (!p) continue
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(p)
    if (!m) continue
    const a = Math.max(1, parseInt(m[1], 10))
    const b = m[2] ? Math.max(a, parseInt(m[2], 10)) : a
    out.push({ from: a - 1, to: b - 1 })
  }
  return out.length ? out : undefined
}

function normalizePageRangesString(raw: string): string | undefined {
  const parsed = parsePageRanges(raw)
  if (!parsed) return undefined
  return parsed.map((r) => (r.from === r.to ? String(r.from + 1) : `${r.from + 1}-${r.to + 1}`)).join(', ')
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

async function renderPdf(guest: WebContents, opts: PrintOptions): Promise<Buffer> {
  const pdfOpts: PrintToPDFOptions = {
    pageSize: opts.paperSize,
    landscape: !!opts.landscape,
    scale: clamp((opts.scale || 100) / 100, 0.1, 2.0),
    margins: pdfMarginsInches(opts),
    printBackground: !!opts.printBackground,
    displayHeaderFooter: !!opts.headersFooters,
    preferCSSPageSize: false
  }
  const ranges = normalizePageRangesString(opts.pageRanges || '')
  if (ranges) pdfOpts.pageRanges = ranges

  let cssKey: string | null = null
  if (!opts.color) {
    try {
      cssKey = await guest.insertCSS(':root { filter: grayscale(1) !important; }')
    } catch {
      cssKey = null
    }
  }
  try {
    return await guest.printToPDF(pdfOpts)
  } finally {
    if (cssKey && !guest.isDestroyed()) {
      await guest.removeInsertedCSS(cssKey).catch(() => undefined)
    }
  }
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
      return (await guest.executeJavaScript(`(() => {
        const root = document.documentElement;
        if (root && root.tagName.toLowerCase() === 'svg') {
          const vb = root.getAttribute('viewBox')?.trim().split(/[\\s,]+/).map(Number);
          const w = parseFloat(root.getAttribute('width') || '') || (vb && vb.length === 4 ? vb[2] : 0) || root.getBoundingClientRect().width;
          const h = parseFloat(root.getAttribute('height') || '') || (vb && vb.length === 4 ? vb[3] : 0) || root.getBoundingClientRect().height;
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
      })()`)) as { isImage: boolean; width: number; height: number }
    } catch {
      return null
    }
  })

  ipcMain.handle('print:preview', async (e, wcId: unknown, opts: PrintOptions) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return { ok: false, error: 'Вкладка недоступна для печати' }
    try {
      const buf = await renderPdf(guest, opts)
      return { ok: true, pdf: new Uint8Array(buf), pages: countPdfPages(buf) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  })

  ipcMain.handle('print:run', async (e, wcId: unknown, opts: PrintOptions) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return { ok: false, error: 'Вкладка недоступна для печати' }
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
    const ranges = parsePageRanges(opts.pageRanges || '')
    if (ranges) nativeOpts.pageRanges = ranges

    return new Promise<{ ok: boolean; error?: string }>((resolve) => {
      try {
        guest.print(nativeOpts, (success, failureReason) => {
          resolve(success ? { ok: true } : { ok: false, error: failureReason || 'Принтер не принял задание' })
        })
      } catch (err) {
        resolve({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })
  })

  ipcMain.handle('print:system', (e, wcId: unknown) => {
    const guest = resolveGuest(wcId, e.sender, hooks.isUi)
    if (!guest) return
    guest.print({ silent: false })
  })
}
