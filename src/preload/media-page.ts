/**
 * Что играет на странице — для мини-плеера Masaki: Media Session сайта (название, исполнитель,
 * обложка, где сейчас трек) и кнопки, которые сайт сам умеет («следующий», «предыдущий», перемотка).
 * Плееры сайтов — YouCloud, YouTube, SoundCloud, Яндекс Музыка — сообщают это системе через
 * navigator.mediaSession; здесь те же сообщения видит и Masaki, а кнопки мини-плеера зовут
 * обработчики сайта, как это делают медиаклавиши.
 *
 * Функция сериализуется (contextBridge.executeInMainWorld): всё нужное — внутри неё. Наружу уходит
 * только строка JSON через report; команды приходят через функцию, которую отдаём в listen.
 */
export function installMediaHook(report: (json: string) => void, listen: (run: (action: string, time: number) => void) => void): void {
  const MS = window.MediaSession
  if (!MS || !navigator.mediaSession) return
  const proto = MS.prototype
  const handlers = new Map<string, (details: { action: string; seekTime?: number }) => void>()
  const origSet = proto.setActionHandler
  const origPos = proto.setPositionState
  const meta = Object.getOwnPropertyDescriptor(proto, 'metadata')
  const state = Object.getOwnPropertyDescriptor(proto, 'playbackState')
  const MAX_ARTWORK_LEN = 4000
  const MAX_STR_LEN = 300
  const MAX_JSON_LEN = 7800
  let position: { duration: number; position: number; rate: number; at: number } | null = null
  let lastTrackKey = ''
  let timer = 0
  /** Плееры вне документа (new Audio() у YouCloud): слабые ссылки — брошенные сайтом пусть собирает сборщик мусора. */
  const loose = new Set<WeakRef<HTMLMediaElement>>()

  const clampStr = (s: unknown, max = MAX_STR_LEN): string => (typeof s === 'string' ? s.trim().slice(0, max) : '')

  const freezePosition = (): void => {
    if (!position || position.rate === 0) return
    const now = Date.now()
    const elapsed = (now - position.at) / 1000
    const nextPos = Math.min(position.duration, Math.max(0, position.position + elapsed * position.rate))
    position = { duration: position.duration, position: nextPos, rate: 0, at: now }
  }

  const resumePosition = (el: HTMLMediaElement | null): void => {
    if (!position || position.rate !== 0) return
    const rate = el && Number.isFinite(el.playbackRate) && el.playbackRate > 0 ? el.playbackRate : 1
    position = { duration: position.duration, position: position.position, rate, at: Date.now() }
  }

  const mediaList = (): HTMLMediaElement[] => {
    const all = [...document.querySelectorAll('audio, video')] as HTMLMediaElement[]
    for (const ref of loose) {
      const m = ref.deref()
      if (!m) loose.delete(ref)
      else if (!m.isConnected) all.push(m)
    }
    return all
  }

  const media = (): HTMLMediaElement | null => {
    const all = mediaList()
    return (
      all.find((m) => !m.paused && !m.muted && m.volume > 0) ??
      all.find((m) => !m.paused) ??
      all.find((m) => m.currentSrc) ??
      null
    )
  }

  const send = (): void => {
    clearTimeout(timer)
    timer = window.setTimeout(() => {
      const m = navigator.mediaSession.metadata
      const art = m ? [...m.artwork] : []
      // Самая большая обложка, помещающаяся в лимит IPC (≤ 4000 симв.): иначе отбрасываем тяжёлый data:image,
      // чтобы обрезка JSON на стороне guest.ts никогда не ломала мини-плеер и Discord.
      const size = (s?: string): number => Math.max(0, ...String(s ?? '').split(/\s+/).map((x) => Number(x.split('x')[0]) || 0))
      const sortedArt = art.sort((a, b) => size(b.sizes) - size(a.sizes))
      const best = sortedArt.find((a) => typeof a?.src === 'string' && a.src.length > 0 && a.src.length <= MAX_ARTWORK_LEN)?.src ?? ''
      const all = mediaList()
      const audibleEl = all.find((x) => !x.paused && !x.muted && x.volume > 0) ?? null
      const el = audibleEl ?? media()
      // Немые авто-видео (Яндекс Диск и др.) без явного playbackState='playing' не считаем играющей музыкой.
      const playing = audibleEl ? true : navigator.mediaSession.playbackState === 'playing'
      if (!playing && position && position.rate !== 0) freezePosition()
      // Позицию сайт может и не сообщать — тогда берём её у самого <audio>/<video>.
      const pos =
        position ??
        (el && Number.isFinite(el.duration) && el.duration > 0
          ? { duration: el.duration, position: el.currentTime, rate: el.paused ? 0 : el.playbackRate, at: Date.now() }
          : null)
      const payload = {
        title: clampStr(m?.title),
        artist: clampStr(m?.artist),
        album: clampStr(m?.album),
        artwork: best,
        actions: [...handlers.keys()].slice(0, 16),
        state: navigator.mediaSession.playbackState,
        playing,
        position: pos
      }
      let out = JSON.stringify(payload)
      if (out.length > MAX_JSON_LEN) {
        payload.artwork = ''
        out = JSON.stringify(payload)
      }
      report(out)
    }, 60)
  }

  proto.setActionHandler = function (action: MediaSessionAction, handler: MediaSessionActionHandler | null): void {
    // Сначала зовём нативный метод: при исключении локальное состояние не расходится с браузером.
    const res = origSet.call(this, action, handler)
    if (handler) handlers.set(action, handler as never)
    else handlers.delete(action)
    send()
    return res
  }
  proto.setPositionState = function (s?: MediaPositionState): void {
    const res = origPos.call(this, s)
    if (s && Number.isFinite(s.duration) && (s.duration ?? 0) > 0) {
      const pausedNow = navigator.mediaSession.playbackState === 'paused' && !mediaList().some((x) => !x.paused)
      position = {
        duration: s.duration ?? 0,
        position: s.position ?? 0,
        rate: pausedNow ? 0 : (s.playbackRate ?? 1),
        at: Date.now()
      }
    } else {
      position = null
    }
    send()
    return res
  }
  if (meta?.get && meta.set) {
    Object.defineProperty(proto, 'metadata', {
      configurable: true,
      enumerable: true,
      get() {
        return meta.get!.call(this)
      },
      set(v) {
        meta.set!.call(this, v)
        const nextKey = v ? `${v.title ?? ''}\0${v.artist ?? ''}\0${v.album ?? ''}` : ''
        if (!v || nextKey !== lastTrackKey) {
          lastTrackKey = nextKey
          position = null
        }
        send()
      }
    })
  }
  if (state?.get && state.set) {
    Object.defineProperty(proto, 'playbackState', {
      configurable: true,
      enumerable: true,
      get() {
        return state.get!.call(this)
      },
      set(v) {
        state.set!.call(this, v)
        if (v === 'paused') freezePosition()
        else if (v === 'none') position = null
        else if (v === 'playing') resumePosition(media())
        send()
      }
    })
  }
  // Пауза, перемотка, новый трек у самого плеера — тоже повод обновить мини-плеер.
  const EVENTS = ['play', 'pause', 'seeked', 'loadedmetadata', 'emptied', 'ratechange']
  const onMediaEvent = (e: Event): void => {
    const target = e.target instanceof HTMLMediaElement ? e.target : null
    if (e.type === 'emptied') {
      position = null
    } else if (e.type === 'pause') {
      if (!mediaList().some((x) => !x.paused && !x.muted && x.volume > 0)) freezePosition()
    } else if (e.type === 'play') {
      resumePosition(target)
    }
    send()
  }
  for (const type of EVENTS) document.addEventListener(type, onMediaEvent, true)
  // Плеер вне документа (YouCloud играет через new Audio()) querySelectorAll не найдёт, а его события
  // до document не доходят. Узнаём о нём, когда сайт зовёт play(), и слушаем его самого.
  const known = new WeakSet<HTMLMediaElement>()
  const origPlay = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function (this: HTMLMediaElement): Promise<void> {
    if (!this.isConnected && !known.has(this)) {
      known.add(this)
      loose.add(new WeakRef(this))
      for (const type of EVENTS) this.addEventListener(type, onMediaEvent)
    }
    return origPlay.call(this)
  }

  listen((action, time) => {
    const h = handlers.get(action)
    if (h) {
      h(action === 'seekto' ? { action, seekTime: time } : { action })
      return
    }
    // Сайт кнопок не дал: пауза и продолжение — прямо у плеера.
    const el = media()
    if (!el) return
    if (action === 'play') void el.play()
    else if (action === 'pause') el.pause()
    else if (action === 'seekto') el.currentTime = time
  })
}
