import { useEffect, useRef, useState, type DragEvent, type HTMLAttributes } from 'react'
import { subscribeCursor } from '../components/parts'
import { useStore } from '../store'

const LIMIT = 20 * 1024 * 1024
const INTERNAL_DRAG = 'application/x-masaki-reorder'

/** WebP/GIF/AVIF тоже нужны поиску: декодирует Chromium, в Lens уходит ограниченная копия PNG. */
export async function normalizeSearchImage(source: string): Promise<string | null> {
  try {
    const image = new Image()
    image.src = source
    await image.decode()
    // PNG/JPEG оставляем исходными: уменьшение большого файла перед POST выполняет lensBody в main.
    if (/^data:image\/(png|jpeg);base64,/i.test(source)) return source
    const scale = Math.min(1, 1600 / Math.max(image.naturalWidth, image.naturalHeight))
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(image.naturalWidth * scale))
    canvas.height = Math.max(1, Math.round(image.naturalHeight * scale))
    const context = canvas.getContext('2d')
    if (!context) return null
    context.drawImage(image, 0, 0, canvas.width, canvas.height)
    return canvas.toDataURL('image/png')
  } catch { return null }
}

function readBlobAsDataUrl(blob: Blob): Promise<string | null> {
  if (blob.size > LIMIT) return Promise.resolve(null)
  return new Promise((resolve) => {
    const reader = new FileReader()
    reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
    reader.onerror = () => resolve(null)
    reader.readAsDataURL(blob)
  })
}

async function decodeBlobUrl(url: string): Promise<string | null> {
  try {
    const res = await fetch(url)
    if (!res.ok) return null
    const blob = await res.blob()
    if (!blob.type.startsWith('image/') && blob.type !== '') return null
    const dataUrl = await readBlobAsDataUrl(blob)
    if (!dataUrl) return null
    return normalizeSearchImage(dataUrl)
  } catch {
    return null
  }
}

export function canSearchDrop(data: DataTransfer): boolean {
  if (data.types.includes(INTERNAL_DRAG)) return false
  if (data.types.some((t) => ['text/plain', 'text/uri-list', 'text/html'].includes(t))) return true
  if (data.types.includes('Files')) {
    const items = data.items ? [...data.items].filter((it) => it.kind === 'file') : []
    if (items.length > 0) {
      // Если браузер уже сообщил MIME файлов на dragover — не показываем зону сброса для .pdf/.txt/.zip и т.п.
      return items.some((it) => !it.type || it.type.startsWith('image/'))
    }
    if (data.files && data.files.length > 0) {
      return [...data.files].some((f) => !f.type || f.type.startsWith('image/'))
    }
    return true
  }
  return false
}

/** Считываем DataTransfer сразу: после await Chromium уже очищает данные жеста. HTML не вставляем в DOM. */
export function readSearchDrop(data: DataTransfer): Promise<{ text: string; image?: string } | null> {
  const file = [...data.files].find((f) => f.type.startsWith('image/'))
  if (file) {
    if (file.size > LIMIT) return Promise.resolve(null)
    return readBlobAsDataUrl(file).then((raw) => (raw ? normalizeSearchImage(raw) : null)).then((image) => (image ? { text: '', image } : null))
  }
  const html = data.getData('text/html').slice(0, 1_000_000)
  const fragment = html ? new DOMParser().parseFromString(html, 'text/html') : null
  // Выделение текста может содержать встроенную иконку: такой жест остаётся текстовым поиском.
  const src = !fragment?.body.textContent?.trim() ? fragment?.querySelector('img')?.getAttribute('src') : null
  const uri = data.getData('text/uri-list').split(/\r?\n/).find((s) => s && !s.startsWith('#')) ?? ''
  const text = (data.getData('text/plain') || uri).trim().slice(0, 10_000)
  const imageUrl = src || (/^data:image\//i.test(uri || text) ? uri || text : '')
  if (imageUrl && /^blob:/i.test(imageUrl)) {
    // blob: из рендерера декодируем прямо здесь в data:image/png — main-процесс ses.fetch('blob:') его не прочитает.
    return decodeBlobUrl(imageUrl).then((image) => (image ? { text: '', image } : null))
  }
  if (imageUrl && /^(https?:\/\/|data:image\/)/i.test(imageUrl)) {
    if (/^data:image\//i.test(imageUrl)) {
      return normalizeSearchImage(imageUrl).then((image) => (image ? { text: '', image } : null))
    }
    return window.masaki.searchImage(imageUrl)
      .then((image) => image ? normalizeSearchImage(image) : null)
      .then((image) => image ? { text: '', image } : null)
  }
  return Promise.resolve(text ? { text } : null)
}

/** Док и панель принимают выделение, ссылку, файл картинки и картинку со страницы. */
export function useSearchDrop(): { active: boolean; props: HTMLAttributes<HTMLElement> } {
  const [active, setActive] = useState(false)
  const generation = useRef(0)
  const hostRef = useRef<HTMLElement | null>(null)
  const trustedRef = useRef(false)
  const lastOverRef = useRef(0)

  useEffect(() => {
    const end = (): void => {
      trustedRef.current = false
      setActive(false)
    }
    const escape = (e: KeyboardEvent): void => { if (e.key === 'Escape') end() }
    const hidden = (): void => { if (document.hidden) end() }
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    window.addEventListener('blur', end)
    window.addEventListener('keydown', escape)
    window.addEventListener('contextmenu', end, true)
    window.addEventListener('masaki:drag-end', end)
    document.addEventListener('visibilitychange', hidden)
    return () => {
      generation.current++
      window.removeEventListener('dragend', end)
      window.removeEventListener('drop', end)
      window.removeEventListener('blur', end)
      window.removeEventListener('keydown', escape)
      window.removeEventListener('contextmenu', end, true)
      window.removeEventListener('masaki:drag-end', end)
      document.removeEventListener('visibilitychange', hidden)
    }
  }, [])

  useEffect(() => {
    if (!active) return
    const end = (): void => {
      trustedRef.current = false
      setActive(false)
    }
    // После отменённого внешнего/гостевого переноса dragend в окне интерфейса не приходит,
    // но обычное движение мыши без зажатой кнопки или новый клик сразу снимают зависшую подсказку.
    const onMove = (e: MouseEvent): void => { if (e.buttons === 0) end() }
    window.addEventListener('pointermove', onMove, true)
    window.addEventListener('mousemove', onMove, true)
    window.addEventListener('pointerdown', end, true)
    window.addEventListener('mousedown', end, true)
    // Для настоящего жеста мыши (не синтетических DragEvent из тестов) используем общий поллер курсора:
    // при быстром уходе обратно в webview или за окно Chromium иногда не присылает dragleave.
    const unsubCursor = trustedRef.current
      ? subscribeCursor(({ x, y }) => {
          const el = hostRef.current
          if (!el || !el.isConnected) {
            end()
            return
          }
          if (performance.now() - lastOverRef.current < 180) return
          const r = el.getBoundingClientRect()
          const pad = 16
          const inside = x >= r.left - pad && x <= r.right + pad && y >= r.top - pad && y <= r.bottom + pad
          if (!inside) end()
        })
      : undefined
    return () => {
      unsubCursor?.()
      window.removeEventListener('pointermove', onMove, true)
      window.removeEventListener('mousemove', onMove, true)
      window.removeEventListener('pointerdown', end, true)
      window.removeEventListener('mousedown', end, true)
    }
  }, [active])

  const over = (e: DragEvent<HTMLElement>): void => {
    if (e.defaultPrevented || !canSearchDrop(e.dataTransfer)) return
    e.preventDefault()
    e.dataTransfer.dropEffect = 'copy'
    hostRef.current = e.currentTarget
    if (e.isTrusted) {
      trustedRef.current = true
      lastOverRef.current = performance.now()
    }
    setActive(true)
  }
  return { active, props: {
    onDragEnter: over,
    onDragOver: over,
    onDragLeave: (e) => {
      if ((e.clientX === 0 && e.clientY === 0) || !(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget)) {
        trustedRef.current = false
        setActive(false)
      }
    },
    onDrop: (e) => {
      trustedRef.current = false
      setActive(false)
      if (e.defaultPrevented || !canSearchDrop(e.dataTransfer)) return
      e.preventDefault()
      const request = ++generation.current
      const sourceTab = useStore.getState().activeId
      void readSearchDrop(e.dataTransfer).then((content) => {
        if (request !== generation.current) return
        const s = useStore.getState()
        if (s.activeId !== sourceTab) return
        if (!content) {
          s.showCopied({ title: 'Не удалось добавить картинку', text: 'Нужен файл изображения до 20 МБ или доступная картинка со страницы.' })
          return
        }
        s.openPalette(false, 'new', content.text, content.image ? true : undefined, content.image)
      }).catch(() => {
        if (request === generation.current) useStore.getState().showCopied({ title: 'Не удалось добавить картинку', text: 'Попробуйте перетащить сохранённый файл.' })
      })
    }
  } }
}
