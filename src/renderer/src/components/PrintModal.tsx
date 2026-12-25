import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PrinterInfo, PrintMarginsMode, PrintOptions, PrintPaperSize } from '../../../shared/types'
import { useStore } from '../store'
import { Icon } from './Icon'
import { Grain } from './parts'
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

// Размеры бумаги в мм (книжная ориентация) — для расчёта «Вписать в лист» на раскрасках и картинках.
const PAPER_MM: Record<PrintPaperSize, [number, number]> = {
  A4: [210, 297],
  A5: [148, 210],
  A3: [297, 420],
  Letter: [215.9, 279.4],
  Legal: [215.9, 355.6]
}

const MM_TO_PX = 96 / 25.4
const SCALE_PRESETS = [50, 75, 100, 125, 150]

interface PdfJsModule {
  GlobalWorkerOptions: { workerSrc: string }
  getDocument(src: { data: Uint8Array }): { promise: Promise<PdfDoc>; destroy(): Promise<void> }
}

interface PdfPage {
  getViewport(opts: { scale: number }): { width: number; height: number }
  render(opts: { canvasContext: CanvasRenderingContext2D; viewport: { width: number; height: number } }): {
    promise: Promise<void>
    cancel(): void
  }
}

interface PdfDoc {
  numPages: number
  getPage(n: number): Promise<PdfPage>
  destroy(): Promise<void>
}

let pdfjsPromise: Promise<PdfJsModule> | null = null
function loadPdfJs(): Promise<PdfJsModule> {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist').then((mod) => {
      const pdfjs = mod as unknown as PdfJsModule
      pdfjs.GlobalWorkerOptions.workerSrc = pdfWorkerUrl
      return pdfjs
    })
  }
  return pdfjsPromise
}

function fitScaleForImage(img: { width: number; height: number }, opts: PrintOptions): number {
  const [rawW, rawH] = PAPER_MM[opts.paperSize]
  const pageW = (opts.landscape ? rawH : rawW) * MM_TO_PX
  const pageH = (opts.landscape ? rawW : rawH) * MM_TO_PX
  let mt = 10.16
  let mb = 10.16
  let ml = 10.16
  let mr = 10.16
  if (opts.margins === 'none') mt = mb = ml = mr = 0
  else if (opts.margins === 'minimum') mt = mb = ml = mr = 4.06
  else if (opts.margins === 'custom' && opts.marginMm) {
    mt = opts.marginMm.top
    mb = opts.marginMm.bottom
    ml = opts.marginMm.left
    mr = opts.marginMm.right
  }
  const availW = Math.max(80, pageW - (ml + mr) * MM_TO_PX)
  const availH = Math.max(80, pageH - (mt + mb) * MM_TO_PX)
  const ratio = Math.min(availW / img.width, availH / img.height)
  return Math.max(10, Math.min(200, Math.floor(ratio * 98)))
}

function validatePageRanges(raw: string, totalPages: number): string | null {
  const s = raw.trim()
  if (!s) return null
  const parts = s.split(',')
  for (const rawPart of parts) {
    const p = rawPart.trim()
    if (!p) return 'Неверный формат диапазона (пример: 1-3, 5)'
    const m = /^(\d+)(?:\s*-\s*(\d+))?$/.exec(p)
    if (!m) return 'Неверный формат диапазона (пример: 1-3, 5)'
    const a = parseInt(m[1], 10)
    const b = m[2] !== undefined ? parseInt(m[2], 10) : a
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 1 || b < 1) {
      return 'Номера страниц начинаются с 1'
    }
    if (b < a) return `Начало диапазона больше конца (${a}-${b})`
    if (totalPages > 0 && b > totalPages) {
      return `Страница ${b} выходит за пределы документа (всего ${totalPages})`
    }
  }
  return null
}

/** Стилизованное окно печати Masaki с живым многостраничным предпросмотром и удобным масштабированием. */
export function PrintModal({ target }: { target: { wcId: number; title: string; url: string } }): React.JSX.Element {
  const close = useStore((s) => s.closePrint)
  const [printers, setPrinters] = useState<PrinterInfo[]>([])
  const [imageInfo, setImageInfo] = useState<{ isImage: boolean; width: number; height: number } | null>(null)
  const [opts, setOpts] = useState<PrintOptions>({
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
  })
  const [copiesDraft, setCopiesDraft] = useState('1')
  const [marginDraft, setMarginDraft] = useState({ top: '10', bottom: '10', left: '10', right: '10' })
  const [rangeMode, setRangeMode] = useState<'all' | 'custom'>('all')
  const [previewZoom, setPreviewZoom] = useState(1)
  const [busyPreview, setBusyPreview] = useState(true)
  const [printing, setPrinting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pageCount, setPageCount] = useState(0)
  const [totalPages, setTotalPages] = useState(0)
  const [pdfData, setPdfData] = useState<Uint8Array | null>(null)

  const pagesHostRef = useRef<HTMLDivElement>(null)
  const reqIdRef = useRef(0)

  const patch = useCallback((p: Partial<PrintOptions>): void => {
    setOpts((cur) => ({ ...cur, ...p }))
  }, [])

  const rangeError = useMemo(
    () => (rangeMode === 'custom' ? validatePageRanges(opts.pageRanges, totalPages) : null),
    [rangeMode, opts.pageRanges, totalPages]
  )

  // Загружаем список принтеров Windows и проверяем, является ли страница картинкой/раскраской.
  useEffect(() => {
    let alive = true
    setImageInfo(null)
    setPdfData(null)
    setPageCount(0)
    setTotalPages(0)
    setError(null)
    void window.masaki.print.printers().then((list) => {
      if (!alive) return
      setPrinters(list)
      const def = list.find((p) => p.isDefault) ?? list.find((p) => !/fax|xps/i.test(p.name))
      if (def) setOpts((cur) => (cur.deviceName === '__pdf__' ? { ...cur, deviceName: def.name } : cur))
    })
    void window.masaki.print.imageInfo(target.wcId).then((info) => {
      if (alive) setImageInfo(info?.isImage ? info : null)
    })
    return () => {
      alive = false
    }
  }, [target.wcId])

  // Ключ параметров вёрстки (без pageRanges): при смене вёрстки в режиме «Диапазон» прежний totalPages устаревает.
  const layoutKey = useMemo(
    () =>
      JSON.stringify({
        landscape: opts.landscape,
        paperSize: opts.paperSize,
        margins: opts.margins,
        marginMm: opts.margins === 'custom' ? opts.marginMm : null,
        scale: opts.scale,
        headersFooters: opts.headersFooters
      }),
    [opts.landscape, opts.paperSize, opts.margins, opts.marginMm, opts.scale, opts.headersFooters]
  )

  useEffect(() => {
    if (rangeMode === 'custom') setTotalPages(0)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layoutKey])

  // Ключ параметров, реально влияющих на PDF-предпросмотр (копии/принтер/двусторонняя печать не требуют перерисовки PDF).
  const previewKey = useMemo(
    () =>
      JSON.stringify({
        layoutKey,
        pageRanges: rangeMode === 'custom' ? opts.pageRanges : '',
        color: opts.color,
        printBackground: opts.printBackground
      }),
    [layoutKey, opts.pageRanges, opts.color, opts.printBackground, rangeMode]
  )

  // Перегенерация PDF-предпросмотра с мягким debounce при перетаскивании слайдера.
  useEffect(() => {
    const id = ++reqIdRef.current
    if (rangeError) {
      setBusyPreview(false)
      setPdfData(null)
      setPageCount(0)
      return
    }
    setBusyPreview(true)
    setError(null)
    const isAllPages = rangeMode === 'all' || !opts.pageRanges.trim()
    const timer = window.setTimeout(() => {
      const effective: PrintOptions = { ...opts, pageRanges: rangeMode === 'custom' ? opts.pageRanges : '' }
      void window.masaki.print.preview(target.wcId, effective).then((res) => {
        if (id !== reqIdRef.current) return
        if ((res as { superseded?: boolean }).superseded) return
        setBusyPreview(false)
        if (!res.ok || !res.pdf) {
          setPdfData(null)
          setPageCount(0)
          setError(res.error ?? 'Не удалось построить предпросмотр')
          return
        }
        setPdfData(res.pdf)
        const pages = res.pages ?? 1
        setPageCount(pages)
        if (isAllPages) setTotalPages(pages)
      })
    }, 150)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.wcId, previewKey, rangeError])

  // Рендерим страницы PDF через pdfjs-dist на чёткие HiDPI canvas-листы.
  useEffect(() => {
    const host = pagesHostRef.current
    if (!host) return
    if (!pdfData) {
      host.replaceChildren()
      return
    }
    let cancelled = false
    let loadingTask: { promise: Promise<PdfDoc>; destroy?: () => Promise<void> } | null = null
    const renderTasks: { cancel(): void }[] = []

    void (async () => {
      try {
        const pdfjs = await loadPdfJs()
        if (cancelled) return
        // Копируем буфер, чтобы worker мог его безопасно передать (transferable) без обнуления state.
        const copy = new Uint8Array(pdfData.byteLength)
        copy.set(pdfData)
        loadingTask = pdfjs.getDocument({ data: copy })
        const doc = await loadingTask.promise
        if (cancelled) {
          await loadingTask.destroy?.().catch(() => undefined)
          return
        }
        setPageCount(doc.numPages)
        if (rangeMode === 'all' || !opts.pageRanges.trim()) setTotalPages(doc.numPages)
        const dpr = Math.min(window.devicePixelRatio || 1, 2)
        const maxPages = Math.min(doc.numPages, 40)
        const frag = document.createDocumentFragment()
        const jobs: { page: PdfPage; canvas: HTMLCanvasElement; viewport: { width: number; height: number } }[] = []

        const scrollHost = host.parentElement ?? host
        const baseW = Math.max(260, (scrollHost.clientWidth || 560) - 56)
        const baseH = Math.max(320, (scrollHost.clientHeight || 620) - 56)
        for (let n = 1; n <= maxPages; n++) {
          const page = await doc.getPage(n)
          if (cancelled) return
          const unscaled = page.getViewport({ scale: 1 })
          const fitScale = Math.min(baseW / unscaled.width, baseH / unscaled.height)
          const cssScale = fitScale * previewZoom
          const cssW = Math.round(unscaled.width * cssScale)
          const cssH = Math.round(unscaled.height * cssScale)
          const viewport = page.getViewport({ scale: cssScale * dpr })

          const wrap = document.createElement('div')
          wrap.className = 'pr-sheet-wrap'
          const sheet = document.createElement('div')
          sheet.className = 'pr-sheet'
          const canvas = document.createElement('canvas')
          canvas.width = Math.round(viewport.width)
          canvas.height = Math.round(viewport.height)
          canvas.style.width = `${cssW}px`
          canvas.style.height = `${cssH}px`
          sheet.appendChild(canvas)
          wrap.appendChild(sheet)
          if (doc.numPages > 1) {
            const label = document.createElement('span')
            label.className = 'pr-sheet-num'
            label.textContent = `${n} / ${doc.numPages}`
            wrap.appendChild(label)
          }
          frag.appendChild(wrap)
          jobs.push({ page, canvas, viewport })
        }

        if (doc.numPages > maxPages) {
          const note = document.createElement('div')
          note.className = 'pr-more-note'
          note.textContent = `Показаны первые ${maxPages} из ${doc.numPages} страниц — на печать уйдут все выбранные.`
          frag.appendChild(note)
        }

        host.replaceChildren(frag)
        for (const job of jobs) {
          if (cancelled) return
          const ctx = job.canvas.getContext('2d')
          if (!ctx) continue
          const task = job.page.render({ canvasContext: ctx, viewport: job.viewport })
          renderTasks.push(task)
          await task.promise
        }
      } catch (err) {
        if (!cancelled) {
          host.replaceChildren()
          setPdfData(null)
          setPageCount(0)
          setError(err instanceof Error ? err.message : 'Ошибка отображения предпросмотра')
        }
      }
    })()

    return () => {
      cancelled = true
      for (const t of renderTasks) {
        try {
          t.cancel()
        } catch {
          // уже завершена
        }
      }
      if (loadingTask) void loadingTask.destroy?.().catch(() => undefined)
    }
  }, [pdfData, previewZoom])

  const isPdf = !opts.deviceName || opts.deviceName === '__pdf__'

  const runPrint = async (): Promise<void> => {
    if (rangeError) return
    setPrinting(true)
    setError(null)
    try {
      const effective: PrintOptions = { ...opts, pageRanges: rangeMode === 'custom' ? opts.pageRanges : '' }
      const res = await window.masaki.print.run(target.wcId, effective)
      if (res.canceled) return
      if (!res.ok) {
        setError(res.error ?? 'Не удалось выполнить печать')
        return
      }
      if (res.savedPath) {
        useStore.getState().showCopied({ title: 'PDF сохранён', text: res.savedPath })
      } else {
        useStore.getState().showCopied({ title: 'Отправлено на печать', text: opts.deviceName })
      }
      close()
    } finally {
      setPrinting(false)
    }
  }

  const applyFitImage = (): void => {
    if (!imageInfo) return
    const nextScale = fitScaleForImage(imageInfo, opts)
    patch({ scale: nextScale })
  }

  const setCopiesValue = (next: number): void => {
    const clamped = Math.max(1, Math.min(99, Math.round(next)))
    setCopiesDraft(String(clamped))
    patch({ copies: clamped })
  }

  const onCopiesChange = (raw: string): void => {
    setCopiesDraft(raw)
    if (raw.trim() === '') return
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 99) {
      patch({ copies: Math.round(parsed) })
    }
  }

  const onCopiesBlur = (): void => {
    const parsed = Number(copiesDraft)
    const clamped = Number.isFinite(parsed) && copiesDraft.trim() !== '' ? Math.max(1, Math.min(99, Math.round(parsed))) : 1
    setCopiesDraft(String(clamped))
    patch({ copies: clamped })
  }

  const onMarginChange = (side: 'top' | 'bottom' | 'left' | 'right', raw: string): void => {
    setMarginDraft((cur) => ({ ...cur, [side]: raw }))
    if (raw.trim() === '') return
    const parsed = Number(raw)
    if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 80) {
      patch({ marginMm: { ...(opts.marginMm ?? { top: 10, bottom: 10, left: 10, right: 10 }), [side]: parsed } })
    }
  }

  const onMarginBlur = (side: 'top' | 'bottom' | 'left' | 'right'): void => {
    const raw = marginDraft[side]
    const parsed = Number(raw)
    const clamped = Number.isFinite(parsed) && raw.trim() !== '' ? Math.max(0, Math.min(80, parsed)) : 0
    setMarginDraft((cur) => ({ ...cur, [side]: String(clamped) }))
    patch({ marginMm: { ...(opts.marginMm ?? { top: 10, bottom: 10, left: 10, right: 10 }), [side]: clamped } })
  }

  return (
    <div className="pr-layer" role="dialog" aria-modal="true" aria-label="Печать документа">
      <div className="pr-scrim" onClick={close} />
      <div className="glass pr-modal">
        <Grain />
        <div className="pr-preview">
          <div className="pr-pbar">
            <span className="pr-pcount">
              {pageCount > 0 ? `Листов: ${pageCount}` : busyPreview ? 'Готовлю предпросмотр…' : 'Нет страниц'}
              {busyPreview && pageCount > 0 && <span className="pr-spin" aria-label="Обновляю" />}
            </span>
            <div className="pr-pzoom">
              <button
                className="ib"
                aria-label="Уменьшить предпросмотр"
                title="Уменьшить предпросмотр"
                onClick={() => setPreviewZoom((z) => Math.max(0.5, Math.round((z - 0.15) * 100) / 100))}
              >
                <Icon name="zoomOut" />
              </button>
              <button
                className="pr-pzoom-v"
                title="Сбросить масштаб предпросмотра"
                onClick={() => setPreviewZoom(1)}
              >
                {Math.round(previewZoom * 100)}%
              </button>
              <button
                className="ib"
                aria-label="Увеличить предпросмотр"
                title="Увеличить предпросмотр"
                onClick={() => setPreviewZoom((z) => Math.min(2, Math.round((z + 0.15) * 100) / 100))}
              >
                <Icon name="zoomIn" />
              </button>
            </div>
          </div>
          <div className={'pr-pages' + (busyPreview ? ' busy' : '')}>
            {!pdfData && !error && !rangeError && <div className="pr-loading">Строю предпросмотр…</div>}
            <div
              ref={pagesHostRef}
              style={{
                display: pdfData ? 'flex' : 'none',
                flexDirection: 'column',
                alignItems: 'center',
                gap: 20,
                width: '100%'
              }}
            />
          </div>
        </div>

        <aside className="pr-panel">
          <div className="pr-head">
            <div className="pr-title">
              <h2>Печать</h2>
              <small title={target.title}>{target.title}</small>
            </div>
            <button className="ib" aria-label="Закрыть окно печати" onClick={close}>
              <Icon name="close" />
            </button>
          </div>

          <div className="pr-scroll">
            <div className="pr-field">
              <label htmlFor="pr-printer">Принтер</label>
              <select
                id="pr-printer"
                className="pr-select"
                value={opts.deviceName}
                onChange={(e) => patch({ deviceName: e.target.value })}
              >
                <option value="__pdf__">Сохранить как PDF</option>
                {printers.map((p) => (
                  <option key={p.name} value={p.name}>
                    {p.displayName}
                    {p.isDefault ? ' (по умолчанию)' : ''}
                  </option>
                ))}
              </select>
            </div>

            <div className="pr-field">
              <div className="pr-scale-head">
                <label htmlFor="pr-scale">Масштаб</label>
                <div className="pr-scale-ctl">
                  <button
                    className="pr-step"
                    aria-label="Уменьшить масштаб печати"
                    onClick={() => patch({ scale: Math.max(10, opts.scale - 5) })}
                  >
                    −
                  </button>
                  <span className="pr-scale-val">{opts.scale}%</span>
                  <button
                    className="pr-step"
                    aria-label="Увеличить масштаб печати"
                    onClick={() => patch({ scale: Math.min(200, opts.scale + 5) })}
                  >
                    +
                  </button>
                </div>
              </div>
              <input
                id="pr-scale"
                type="range"
                min={10}
                max={200}
                step={1}
                value={opts.scale}
                aria-label="Масштаб печати в процентах"
                onChange={(e) => patch({ scale: Number(e.target.value) })}
              />
              <div className="pr-presets">
                {imageInfo?.isImage && (
                  <button className="pr-preset fit" onClick={applyFitImage} title="Подобрать масштаб так, чтобы картинка ровно легла на лист">
                    Вписать
                  </button>
                )}
                {SCALE_PRESETS.map((v) => (
                  <button key={v} className={'pr-preset' + (opts.scale === v ? ' on' : '')} onClick={() => patch({ scale: v })}>
                    {v}%
                  </button>
                ))}
              </div>
            </div>

            <div className="pr-field">
              <label>Ориентация</label>
              <div className="pr-seg" role="radiogroup" aria-label="Ориентация">
                <button
                  role="radio"
                  aria-checked={!opts.landscape}
                  className={!opts.landscape ? 'on' : ''}
                  onClick={() => patch({ landscape: false })}
                >
                  Книжная
                </button>
                <button
                  role="radio"
                  aria-checked={opts.landscape}
                  className={opts.landscape ? 'on' : ''}
                  onClick={() => patch({ landscape: true })}
                >
                  Альбомная
                </button>
              </div>
            </div>

            <div className="pr-field">
              <label>Цвет</label>
              <div className="pr-seg" role="radiogroup" aria-label="Цвет печати">
                <button role="radio" aria-checked={opts.color} className={opts.color ? 'on' : ''} onClick={() => patch({ color: true })}>
                  Цветная
                </button>
                <button role="radio" aria-checked={!opts.color} className={!opts.color ? 'on' : ''} onClick={() => patch({ color: false })}>
                  Чёрно-белая
                </button>
              </div>
            </div>

            <div className="pr-row-2">
              <div className="pr-field">
                <label htmlFor="pr-paper">Формат</label>
                <select
                  id="pr-paper"
                  className="pr-select"
                  value={opts.paperSize}
                  onChange={(e) => patch({ paperSize: e.target.value as PrintPaperSize })}
                >
                  <option value="A4">A4 (210×297 мм)</option>
                  <option value="A5">A5 (148×210 мм)</option>
                  <option value="A3">A3 (297×420 мм)</option>
                  <option value="Letter">Letter</option>
                  <option value="Legal">Legal</option>
                </select>
              </div>
              {!isPdf && (
                <div className="pr-field">
                  <label htmlFor="pr-copies">Копии</label>
                  <div className="pr-copies">
                    <button
                      className="pr-step"
                      aria-label="Меньше копий"
                      onClick={() => setCopiesValue(opts.copies - 1)}
                    >
                      −
                    </button>
                    <input
                      id="pr-copies"
                      type="text"
                      inputMode="numeric"
                      aria-label="Количество копий"
                      value={copiesDraft}
                      onChange={(e) => onCopiesChange(e.target.value)}
                      onBlur={onCopiesBlur}
                    />
                    <button
                      className="pr-step"
                      aria-label="Больше копий"
                      onClick={() => setCopiesValue(opts.copies + 1)}
                    >
                      +
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="pr-field">
              <label>Поля</label>
              <div className="pr-seg" role="radiogroup" aria-label="Поля">
                {(
                  [
                    ['default', 'Обычные'],
                    ['minimum', 'Узкие'],
                    ['none', 'Нет'],
                    ['custom', 'Свои']
                  ] as [PrintMarginsMode, string][]
                ).map(([m, label]) => (
                  <button key={m} role="radio" aria-checked={opts.margins === m} className={opts.margins === m ? 'on' : ''} onClick={() => patch({ margins: m })}>
                    {label}
                  </button>
                ))}
              </div>
              {opts.margins === 'custom' && (
                <div className="pr-margins-grid">
                  {(
                    [
                      ['top', 'Верх'],
                      ['bottom', 'Низ'],
                      ['left', 'Лево'],
                      ['right', 'Право']
                    ] as const
                  ).map(([side, lbl]) => (
                    <label key={side} className="pr-m-in">
                      <span>{lbl}, мм</span>
                      <input
                        type="text"
                        inputMode="decimal"
                        value={marginDraft[side]}
                        onChange={(e) => onMarginChange(side, e.target.value)}
                        onBlur={() => onMarginBlur(side)}
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>

            <div className="pr-field">
              <label>Страницы</label>
              <div className="pr-seg" role="radiogroup" aria-label="Выбор страниц">
                <button role="radio" aria-checked={rangeMode === 'all'} className={rangeMode === 'all' ? 'on' : ''} onClick={() => setRangeMode('all')}>
                  Все
                </button>
                <button role="radio" aria-checked={rangeMode === 'custom'} className={rangeMode === 'custom' ? 'on' : ''} onClick={() => setRangeMode('custom')}>
                  Диапазон
                </button>
              </div>
              {rangeMode === 'custom' && (
                <>
                  <input
                    className="pr-text"
                    placeholder="Например: 1-3, 5"
                    aria-label="Диапазон страниц"
                    aria-invalid={!!rangeError}
                    value={opts.pageRanges}
                    onChange={(e) => patch({ pageRanges: e.target.value })}
                  />
                  {rangeError && (
                    <p className="err-text pr-err" role="alert">
                      {rangeError}
                    </p>
                  )}
                </>
              )}
            </div>

            {!isPdf && (
              <div className="pr-field">
                <label htmlFor="pr-duplex">Двусторонняя печать</label>
                <select
                  id="pr-duplex"
                  className="pr-select"
                  value={opts.duplex}
                  onChange={(e) => patch({ duplex: e.target.value as PrintOptions['duplex'] })}
                >
                  <option value="simplex">Односторонняя</option>
                  <option value="longEdge">По длинному краю</option>
                  <option value="shortEdge">По короткому краю</option>
                </select>
              </div>
            )}

            <div className="pr-checks">
              <label className="pr-check">
                <input type="checkbox" checked={opts.printBackground} onChange={(e) => patch({ printBackground: e.target.checked })} />
                <span>Фоновая графика</span>
              </label>
              <label className="pr-check">
                <input type="checkbox" checked={opts.headersFooters} onChange={(e) => patch({ headersFooters: e.target.checked })} />
                <span>Колонтитулы (адрес и дата)</span>
              </label>
            </div>

            {error && <p className="err-text pr-err">{error}</p>}
          </div>

          <div className="pr-foot">
            <button
              className="pr-sys"
              onClick={() => {
                close()
                void window.masaki.print.system(target.wcId)
              }}
            >
              Системный диалог…
            </button>
            <div className="pr-foot-acts">
              <button className="sc-folder-cancel" onClick={close}>
                Отмена
              </button>
              <button className="tonal pr-go" disabled={printing || !!rangeError} onClick={() => void runPrint()}>
                <Icon name={isPdf ? 'pdf' : 'print'} />
                {printing ? 'Отправляю…' : isPdf ? 'Сохранить PDF' : 'Печатать'}
              </button>
            </div>
          </div>
        </aside>
      </div>
    </div>
  )
}
