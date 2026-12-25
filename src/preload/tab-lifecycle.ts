import { contextBridge, ipcRenderer } from 'electron'

// Сессионный preload работает и в iframe. Не импортировать в guest: sandbox не умеет общие chunks.
// На страницах расширений (chrome-extension://) защита от выгрузки страниц не нужна.
if (location.protocol !== 'chrome-extension:') {
function installTabLifecycle(report: (protectedFromSleep: boolean) => void): void {
  const touched = new Set<HTMLElement>()
  const streams = new Set<MediaStream>()
  const peers = new Set<RTCPeerConnection>()
  let last: boolean | undefined
  let recheckTimer: number | undefined

  const isStillDirty = (el: HTMLElement): boolean => {
    if (!el.isConnected) return false
    if (el instanceof HTMLInputElement) {
      if (/^(hidden|button|submit|reset|image)$/.test(el.type)) return false
      if (/^(checkbox|radio)$/.test(el.type)) return el.checked !== el.defaultChecked
      return el.value.trim().length > 0 && el.value !== el.defaultValue
    }
    if (el instanceof HTMLTextAreaElement) {
      return el.value.trim().length > 0 && el.value !== el.defaultValue
    }
    if (el instanceof HTMLSelectElement) {
      return [...el.options].some((o) => o.selected !== o.defaultSelected)
    }
    if (el.isContentEditable) {
      return (el.innerText || el.textContent || '').trim().length > 0
    }
    return false
  }

  const isPeerActive = (peer: RTCPeerConnection): boolean => {
    if (peer.signalingState === 'closed') return false
    const cs = peer.connectionState
    if (cs === 'failed' || cs === 'disconnected' || cs === 'closed') return false
    const ics = peer.iceConnectionState
    if (ics === 'failed' || ics === 'disconnected' || ics === 'closed') return false
    return true
  }

  const update = (): void => {
    for (const el of touched) if (!isStillDirty(el)) touched.delete(el)
    for (const stream of streams) if (!stream.getTracks().some((track) => track.readyState === 'live')) streams.delete(stream)
    for (const peer of peers) {
      if (!isPeerActive(peer)) {
        peers.delete(peer)
        peer.removeEventListener('signalingstatechange', update)
        peer.removeEventListener('connectionstatechange', update)
        peer.removeEventListener('iceconnectionstatechange', update)
      }
    }
    const value = touched.size > 0 || streams.size > 0 || peers.size > 0
    if (value !== last) { last = value; report(value) }
  }

  const scheduleRecheck = (delay = 320): void => {
    if (touched.size === 0) return
    window.clearTimeout(recheckTimer)
    recheckTimer = window.setTimeout(update, delay)
  }

  const trackTarget = (raw: EventTarget | null): void => {
    if (!(raw instanceof HTMLElement)) return
    let el: HTMLElement | null = null
    if (raw instanceof HTMLInputElement || raw instanceof HTMLTextAreaElement || raw instanceof HTMLSelectElement) {
      el = raw
    } else if (raw.isContentEditable) {
      el = raw
      while (el.parentElement?.isContentEditable) el = el.parentElement
    }
    if (!el) return
    if (isStillDirty(el)) touched.add(el)
    else touched.delete(el)
    update()
  }

  window.addEventListener('input', (event) => { if (event.isTrusted) trackTarget(event.target) }, true)
  window.addEventListener('change', (event) => { if (event.isTrusted) trackTarget(event.target) }, true)
  window.addEventListener('submit', (event) => {
    const form = event.target
    if (form instanceof HTMLFormElement) {
      for (const el of touched) if (form.contains(el)) touched.delete(el)
      update()
    }
  }, true)
  // После отправки промпта/сообщения в SPA (Gemini, ChatGPT, мессенджеры) редактор очищается по Enter или клику.
  window.addEventListener('keyup', (event) => {
    if (event.isTrusted && event.key === 'Enter' && !event.shiftKey) scheduleRecheck(350)
  }, true)
  window.addEventListener('click', (event) => {
    if (event.isTrusted && touched.size > 0) scheduleRecheck(400)
  }, true)
  document.addEventListener('visibilitychange', () => {
    if (document.hidden && touched.size > 0) update()
  })

  const devices = navigator.mediaDevices
  if (devices) for (const name of ['getUserMedia', 'getDisplayMedia'] as const) {
    const original = devices[name]
    if (!original) continue
    devices[name] = async function (options?: MediaStreamConstraints & DisplayMediaStreamOptions): Promise<MediaStream> {
      const stream = await original.call(this, options)
      streams.add(stream)
      for (const track of stream.getTracks()) {
        track.addEventListener('ended', update)
        const stop = track.stop
        track.stop = function (): void { stop.call(this); update() }
      }
      update()
      return stream
    }
  }
  if (window.RTCPeerConnection) window.RTCPeerConnection = new Proxy(window.RTCPeerConnection, {
    construct(target, args) {
      const peer = new target(...args)
      peers.add(peer)
      peer.addEventListener('signalingstatechange', update)
      peer.addEventListener('connectionstatechange', update)
      peer.addEventListener('iceconnectionstatechange', update)
      update()
      return peer
    }
  })
  update()
}

contextBridge.executeInMainWorld({
  func: installTabLifecycle,
  args: [(protectedFromSleep: boolean): void => ipcRenderer.send('tab-memory:protect', protectedFromSleep)]
})
}
