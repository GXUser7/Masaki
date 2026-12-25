// Загрузка ресурсов с куками сессии вкладки, устойчивая к багу Electron 44:
// загрузка любого расширения с правом webRequest ломает `ses.fetch` на этой сессии (`net::ERR_FAILED`).
// Поэтому сначала пробуем `ses.fetch` (использует HTTP-кэш вкладки), а при сетевом сбое сразу повторяем
// через `net.request` в `session.defaultSession` без его cookie-хранилища, подставляя куки из `ses`
// вручную на каждом шаге редиректа (чтобы куки одного домена никогда не утекли на другой).

import { net, session, type Session } from 'electron'

export interface SessionFetchResponse {
  status: number
  ok: boolean
  url: string
  contentType: string
  contentLength: number
  body: ReadableStream<Uint8Array> | null
  cancel(): void
}

export interface SessionFetchOptions {
  headers?: Record<string, string>
  signal?: AbortSignal
  /** Таймаут ожидания заголовков ответа (мс). Поток после получения заголовков он не обрывает. */
  timeoutMs?: number
  maxRedirects?: number
}

function firstHeader(headers: Record<string, string | string[]>, name: string): string {
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== name) continue
    return Array.isArray(v) ? String(v[0] ?? '') : String(v ?? '')
  }
  return ''
}

const SENSITIVE_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie'])

function makeTimeoutError(): Error {
  const err = new Error('таймаут запроса') as NodeJS.ErrnoException
  err.code = 'ETIMEDOUT'
  return err
}

function isTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { code?: unknown; name?: unknown }
  return e.code === 'ETIMEDOUT' || e.name === 'TimeoutError'
}

/** Пересчитываем Referer для следующего шага по политике strict-origin-when-cross-origin. */
function hopReferer(rawReferer: string | undefined, fromUrl: string, toUrl: string): string | undefined {
  if (!rawReferer) return undefined
  try {
    const ref = new URL(rawReferer)
    const from = new URL(fromUrl)
    const to = new URL(toUrl)
    if (ref.protocol === 'https:' && to.protocol === 'http:') return undefined
    if (from.protocol === 'https:' && to.protocol === 'http:') return undefined
    if (ref.origin === to.origin) return rawReferer
    return ref.origin + '/'
  } catch {
    return undefined
  }
}

async function trySessionFetch(ses: Session, url: string, opts: SessionFetchOptions): Promise<SessionFetchResponse> {
  const ctrl = new AbortController()
  let timedOut = false
  const onExtAbort = (): void => ctrl.abort()
  if (opts.signal) {
    if (opts.signal.aborted) throw new Error('отменено')
    opts.signal.addEventListener('abort', onExtAbort, { once: true })
  }
  const detachSignal = (): void => {
    opts.signal?.removeEventListener('abort', onExtAbort)
  }
  const timer = opts.timeoutMs
    ? setTimeout(() => {
        timedOut = true
        ctrl.abort()
      }, opts.timeoutMs)
    : null
  timer?.unref?.()

  try {
    const res = await ses.fetch(url, {
      headers: opts.headers,
      credentials: 'include',
      redirect: 'follow',
      signal: ctrl.signal
    })
    if (timer) clearTimeout(timer)
    const contentType = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase()
    const contentLength = Number(res.headers.get('content-length')) || 0

    let body: ReadableStream<Uint8Array> | null = res.body as ReadableStream<Uint8Array> | null
    if (!body) {
      detachSignal()
    } else if (opts.signal) {
      const rawBody = body
      let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
      body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          if (!reader) reader = rawBody.getReader()
          try {
            const { value, done } = await reader.read()
            if (done) {
              detachSignal()
              controller.close()
              return
            }
            controller.enqueue(value)
          } catch (err) {
            detachSignal()
            controller.error(err)
          }
        },
        cancel(reason) {
          detachSignal()
          const target = reader ?? rawBody
          return target.cancel(reason).catch(() => undefined)
        }
      })
    }

    return {
      status: res.status,
      ok: res.ok,
      url: res.url || url,
      contentType,
      contentLength,
      body,
      cancel: () => {
        detachSignal()
        ctrl.abort()
        void res.body?.cancel().catch(() => undefined)
      }
    }
  } catch (err) {
    if (timer) clearTimeout(timer)
    detachSignal()
    if (timedOut) throw makeTimeoutError()
    throw err
  }
}

async function netRequestWithSessionCookies(ses: Session, startUrl: string, opts: SessionFetchOptions): Promise<SessionFetchResponse> {
  const maxRedirects = opts.maxRedirects ?? 8
  let curUrl = startUrl
  let prevUrl = startUrl
  let startOrigin = ''
  let startProtocol = ''
  try {
    const parsed = new URL(startUrl)
    startOrigin = parsed.origin
    startProtocol = parsed.protocol
  } catch {
    // проверится на первом шаге
  }

  // Начальный Referer из заголовков (если передан).
  let initialReferer: string | undefined
  if (opts.headers) {
    for (const [k, v] of Object.entries(opts.headers)) {
      if (k.toLowerCase() === 'referer' && v) initialReferer = v
    }
  }

  for (let hop = 0; hop <= maxRedirects; hop++) {
    if (opts.signal?.aborted) throw new Error('отменено')
    if (!/^https?:\/\//i.test(curUrl)) throw new Error('неподдерживаемая схема URL')

    const curParsed = new URL(curUrl)
    const crossOrigin = !!startOrigin && curParsed.origin !== startOrigin
    const downgraded = startProtocol === 'https:' && curParsed.protocol === 'http:'

    let cookieHeader = ''
    try {
      const cookies = await ses.cookies.get({ url: curUrl })
      if (cookies.length) cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ')
    } catch {
      // продолжаем без кук, если хранилище недоступно
    }
    if (opts.signal?.aborted) throw new Error('отменено')

    const step = await new Promise<{ kind: 'redirect'; nextUrl: string } | { kind: 'response'; res: SessionFetchResponse }>(
      (resolve, reject) => {
        let settled = false
        const req = net.request({
          method: 'GET',
          url: curUrl,
          session: session.defaultSession,
          useSessionCookies: false,
          redirect: 'manual'
        })

        const cleanupWait = (): void => {
          if (timer) clearTimeout(timer)
          opts.signal?.removeEventListener('abort', onWaitAbort)
        }
        const fail = (err: Error): void => {
          if (settled) return
          settled = true
          cleanupWait()
          reject(err)
        }
        const onWaitAbort = (): void => {
          fail(new Error('отменено'))
          try {
            req.abort()
          } catch {
            // уже завершён
          }
        }
        if (opts.signal) opts.signal.addEventListener('abort', onWaitAbort, { once: true })

        const timer = opts.timeoutMs
          ? setTimeout(() => {
              fail(makeTimeoutError())
              try {
                req.abort()
              } catch {
                // уже завершён
              }
            }, opts.timeoutMs)
          : null
        timer?.unref?.()

        if (opts.headers) {
          for (const [k, v] of Object.entries(opts.headers)) {
            if (!v) continue
            const lower = k.toLowerCase()
            if (lower === 'cookie') continue
            if ((crossOrigin || downgraded) && SENSITIVE_HEADERS.has(lower)) continue
            if (lower === 'referer') continue
            req.setHeader(k, v)
          }
        }
        const referer = hop === 0 ? initialReferer : hopReferer(initialReferer ?? prevUrl, prevUrl, curUrl)
        if (referer) req.setHeader('Referer', referer)
        if (cookieHeader) req.setHeader('Cookie', cookieHeader)

        req.on('redirect', (_code, _method, redirectUrl) => {
          if (settled) return
          settled = true
          cleanupWait()
          try {
            const nextUrl = new URL(redirectUrl, curUrl).toString()
            resolve({ kind: 'redirect', nextUrl })
          } catch {
            reject(new Error('некорректный редирект'))
          }
          try {
            req.abort()
          } catch {
            // уже завершён
          }
        })

        req.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))))
        req.on('abort', () => fail(new Error('запрос прерван')))

        req.on('response', (inc) => {
          if (settled) return
          settled = true
          cleanupWait()

          const status = inc.statusCode || 0
          const rawHeaders = inc.headers as Record<string, string | string[]>
          const contentType = firstHeader(rawHeaders, 'content-type').split(';')[0].trim().toLowerCase()
          const contentLength = Number(firstHeader(rawHeaders, 'content-length')) || 0

          let closed = false
          const onStreamAbort = (): void => {
            if (closed) return
            closed = true
            try {
              req.abort()
            } catch {
              // уже завершён
            }
          }
          const cleanupStream = (): void => {
            opts.signal?.removeEventListener('abort', onStreamAbort)
          }
          if (opts.signal) {
            if (opts.signal.aborted) {
              onStreamAbort()
              reject(new Error('отменено'))
              return
            }
            opts.signal.addEventListener('abort', onStreamAbort, { once: true })
          }

          const flow = inc as unknown as { pause?: () => void; resume?: () => void }
          const body = new ReadableStream<Uint8Array>(
            {
              start(controller) {
                inc.on('data', (chunk: Buffer | Uint8Array) => {
                  if (closed) return
                  const u8 =
                    chunk instanceof Uint8Array
                      ? new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength)
                      : new Uint8Array(Buffer.from(chunk))
                  controller.enqueue(u8)
                  if ((controller.desiredSize ?? 0) <= 0) flow.pause?.()
                })
                inc.on('end', () => {
                  if (closed) return
                  closed = true
                  cleanupStream()
                  try {
                    controller.close()
                  } catch {
                    // контроллер уже закрыт
                  }
                })
                inc.on('error', (err) => {
                  if (closed) return
                  closed = true
                  cleanupStream()
                  try {
                    controller.error(err)
                  } catch {
                    // контроллер уже закрыт
                  }
                })
                inc.on('aborted', () => {
                  if (closed) return
                  closed = true
                  cleanupStream()
                  try {
                    controller.error(new Error('ответ прерван'))
                  } catch {
                    // контроллер уже закрыт
                  }
                })
              },
              pull() {
                if (!closed) flow.resume?.()
              },
              cancel() {
                if (closed) return
                closed = true
                cleanupStream()
                try {
                  req.abort()
                } catch {
                  // уже завершён
                }
              }
            },
            new ByteLengthQueuingStrategy({ highWaterMark: 512 * 1024 })
          )

          resolve({
            kind: 'response',
            res: {
              status,
              ok: status >= 200 && status < 300,
              url: curUrl,
              contentType,
              contentLength,
              body,
              cancel: () => {
                if (closed) return
                closed = true
                cleanupStream()
                try {
                  req.abort()
                } catch {
                  // уже завершён
                }
              }
            }
          })
        })

        req.end()
      }
    )

    if (step.kind === 'response') return step.res
    prevUrl = curUrl
    curUrl = step.nextUrl
  }

  throw new Error('слишком много редиректов')
}

export async function fetchWithSession(ses: Session, url: string, opts: SessionFetchOptions = {}): Promise<SessionFetchResponse> {
  try {
    return await trySessionFetch(ses, url, opts)
  } catch (err) {
    if (opts.signal?.aborted || isTimeoutError(err)) throw err
    return await netRequestWithSessionCookies(ses, url, opts)
  }
}

/**
 * Подобрать цепочку Referer по стандарту strict-origin-when-cross-origin:
 * для другого хоста (например, Google Картинки → i1.sndcdn.com) шлём только origin без длинного query,
 * а при 400/401/403/431 пробуем без Referer и с origin самой цели.
 */
export function buildRefererCandidates(targetUrl: string, pageReferer: string): (string | undefined)[] {
  const out: (string | undefined)[] = []
  const pushUnique = (v: string | undefined): void => {
    if (!out.includes(v)) out.push(v)
  }

  let targetOrigin = ''
  try {
    targetOrigin = new URL(targetUrl).origin
  } catch {
    // оставим пустым
  }

  if (/^https?:\/\//i.test(pageReferer)) {
    try {
      const r = new URL(pageReferer)
      r.hash = ''
      if (targetOrigin && r.origin === targetOrigin && r.toString().length <= 1024) {
        pushUnique(r.toString())
      } else {
        pushUnique(r.origin + '/')
      }
    } catch {
      // некорректный referer пропускаем
    }
  }
  pushUnique(undefined)
  if (targetOrigin) pushUnique(targetOrigin + '/')
  return out
}
