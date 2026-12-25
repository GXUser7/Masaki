// Звук YouTube для YouCloud — как в Android-приложении YouCloud: настоящий yt-dlp. Сайт в браузере
// повторяет лишь часть его логики, и YouTube многим трекам ему отказывает («подтвердите, что вы не
// бот», поток без PO-токена обрывается на первом мегабайте). yt-dlp спрашивает YouTube правильно и
// догоняет его изменения за дни. Замер 2026-10-10: ролик, которому все клиенты сайта отказали,
// yt-dlp отдал без входа (клиент VISIONOS) и googlevideo выдал файл целиком.
//
// Скачивается при первой нужде с ночных сборок (их yt-dlp советует для YouTube), сверяется с
// SHA2-256SUMS того же выпуска, раз в сутки и после сбоя проверяет обновление. Задачи YouTube на
// JavaScript решает сам Masaki: его exe с ELECTRON_RUN_AS_NODE — это Node, отдельный не нужен.
// Сначала без входа (быстро и как у всех), при отказе — с куками входа на youtube.com этого браузера:
// файл с ними живёт только на время запуска.

import { app, net, type Session } from 'electron'
import { spawn, spawnSync, type ChildProcess } from 'child_process'
import crypto from 'crypto'
import dns from 'dns'
import fs from 'fs'
import http from 'http'
import { connect as tcpConnect, isIP, type Socket } from 'net'
import path from 'path'
import { connect as tlsConnect } from 'tls'
import { getDomain } from 'tldts'

const RELEASE = 'https://github.com/yt-dlp/yt-dlp-nightly-builds/releases/latest/download/'
/** Сборка yt-dlp под систему: в выпуске — файл ASSET, у нас он лежит как EXE. */
const ASSET = process.platform === 'darwin' ? 'yt-dlp_macos' : process.platform === 'linux' ? 'yt-dlp_linux' : 'yt-dlp.exe'
const EXE = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp'
const DAY = 24 * 60 * 60_000
const RUN_TIMEOUT = 60_000
const FETCH_TIMEOUT = 30_000
const HANDSHAKE_TIMEOUT = 10_000
const CONNECT_TIMEOUT = 15_000
const MAX_HANDSHAKE_BYTES = 65_536
const MAX_FOUND = 200

const dir = (): string => path.join(app.getPath('userData'), 'yt-dlp')
const exePath = (): string => path.join(dir(), EXE)
const stateFile = (): string => path.join(dir(), 'state.json')

// ---------- Учёт живых процессов, временных кук и ретрансляторов ----------

const liveChildren = new Set<ChildProcess>()
const liveTempFiles = new Set<string>()
const liveRelayServers = new Set<http.Server>()
let quitHooked = false
let staleSwept = false

/** Завершить дерево дочерних процессов (на Windows PyInstaller yt-dlp порождает worker + ffmpeg + node). */
export function killProcessTree(child: ChildProcess | null | undefined, sync = false): void {
  if (!child) return
  const pid = child.pid
  if (!pid || pid <= 0) {
    try {
      child.kill()
    } catch {
      // уже завершился
    }
    return
  }
  if (process.platform === 'win32') {
    if (sync) {
      try {
        spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 3000, stdio: 'ignore' })
      } catch {
        // taskkill недоступен или процесс уже мёртв
      }
    } else {
      try {
        const killer = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.on('error', () => undefined)
        killer.unref()
      } catch {
        // резервный kill ниже
      }
    }
    try {
      child.kill()
    } catch {
      // уже завершился
    }
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // уже завершился
    }
  }
}

function ensureQuitHook(): void {
  if (quitHooked) return
  quitHooked = true
  app?.once?.('before-quit', () => {
    for (const child of [...liveChildren]) {
      killProcessTree(child, true)
      liveChildren.delete(child)
    }
    for (const srv of [...liveRelayServers]) {
      try {
        srv.close()
      } catch {
        // уже закрыт
      }
      liveRelayServers.delete(srv)
    }
    relay = null
    generalRelay = null
    loopbackRelay = null
    for (const tmp of [...liveTempFiles]) {
      try {
        fs.rmSync(tmp, { recursive: true, force: true })
      } catch {
        // игнорируем
      }
      liveTempFiles.delete(tmp)
    }
  })
}

export function trackChild(child: ChildProcess): () => void {
  ensureQuitHook()
  liveChildren.add(child)
  return () => {
    liveChildren.delete(child)
  }
}

export function trackTempFile(filePath: string): () => void {
  ensureQuitHook()
  liveTempFiles.add(filePath)
  return () => {
    liveTempFiles.delete(filePath)
  }
}

/** Удалить оставшиеся от прошлого аварийного завершения временные cookie-файлы и незавершённый .part. */
function sweepStaleTmp(): void {
  if (staleSwept) return
  staleSwept = true
  try {
    const tmpDir = path.join(dir(), 'tmp')
    if (fs.existsSync(tmpDir)) {
      for (const name of fs.readdirSync(tmpDir)) {
        if (!/cookies.*\.txt$/i.test(name)) continue
        const full = path.join(tmpDir, name)
        if (liveTempFiles.has(full)) continue
        try {
          fs.rmSync(full, { force: true })
        } catch {
          // файл занят — пропустим
        }
      }
    }
    const stalePart = exePath() + '.part'
    if (!updating && fs.existsSync(stalePart)) {
      try {
        fs.rmSync(stalePart, { force: true })
      } catch {
        // игнорируем
      }
    }
  } catch {
    // каталог userData ещё не создан
  }
}

app?.whenReady?.().then(sweepStaleTmp).catch(() => undefined)

interface State {
  checkedAt: number
  sha256: string
}

function readState(): State | null {
  try {
    return JSON.parse(fs.readFileSync(stateFile(), 'utf8')) as State
  } catch {
    return null
  }
}

async function text(url: string): Promise<string> {
  const res = await net.fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT) })
  if (!res.ok) throw new Error(`GitHub ответил ${res.status}`)
  return res.text()
}

/** Скачать свежий yt-dlp, если его нет или он не совпадает с последним выпуском. */
async function update(): Promise<void> {
  fs.mkdirSync(dir(), { recursive: true })
  const sums = await text(RELEASE + 'SHA2-256SUMS')
  const want = sums.split('\n').map((l) => l.trim().split(/\s+\*?/)).find(([, name]) => name === ASSET)?.[0]
  if (!want || !/^[0-9a-f]{64}$/.test(want)) throw new Error(`в SHA2-256SUMS нет ${ASSET}`)
  const have = readState()
  if (have?.sha256 === want && fs.existsSync(exePath())) {
    fs.writeFileSync(stateFile(), JSON.stringify({ ...have, checkedAt: Date.now() }))
    return
  }
  const res = await net.fetch(RELEASE + ASSET, { signal: AbortSignal.timeout(FETCH_TIMEOUT) })
  if (!res.ok) throw new Error(`GitHub ответил ${res.status}`)
  const body = Buffer.from(await res.arrayBuffer())
  const got = crypto.createHash('sha256').update(body).digest('hex')
  if (got !== want) throw new Error(`${ASSET} не совпал с контрольной суммой`)
  const part = exePath() + '.part'
  try {
    fs.writeFileSync(part, body, { mode: 0o755 })
    try {
      // Пока прежний yt-dlp работает, Windows не даст его заменить — удаляем .part и обновим в следующий раз.
      fs.renameSync(part, exePath())
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      try {
        fs.rmSync(part, { force: true })
      } catch {
        // игнорируем
      }
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && fs.existsSync(exePath())) {
        return
      }
      throw err
    }
    fs.writeFileSync(stateFile(), JSON.stringify({ checkedAt: Date.now(), sha256: want } satisfies State))
  } catch (err) {
    try {
      fs.rmSync(part, { force: true })
    } catch {
      // игнорируем
    }
    throw err
  }
}

let updating: Promise<void> | null = null
const updateOnce = (): Promise<void> => (updating ??= update().finally(() => (updating = null)))

/** Путь к yt-dlp: первый раз ждём скачивания, дальше проверка обновления идёт в фоне. */
async function ensure(): Promise<string> {
  sweepStaleTmp()
  if (!fs.existsSync(exePath())) await updateOnce()
  else if (Date.now() - (readState()?.checkedAt ?? 0) > DAY) void updateOnce().catch(() => undefined)
  return exePath()
}

/** Скачать заранее — когда открыли YouCloud, чтобы первый трек не ждал скачивания. */
export function prepare(): void {
  sweepStaleTmp()
  void ensure().catch(() => undefined)
}

/** Путь к каталогу yt-dlp в профиле (кэш, временные куки, опциональный ffmpeg). */
export const ytdlpDir = (): string => dir()

/** Готовый путь к yt-dlp (при первом обращении скачивается и проверяется по SHA-256). */
export const ensureYtDlp = (): Promise<string> => ensure()

// ---------- Запуск ----------

// ---------- Ретранслятор: yt-dlp ходит в YouTube через сам Masaki ----------
// googlevideo привязывает ссылку к IP того, кто её спросил, а играет её <audio> во вкладке. VPN, включённый
// только для Masaki (правило по программе в Clash, раздельное туннелирование), yt-dlp.exe не видит: тот
// спрашивал бы YouTube мимо VPN, и ссылка не играла бы с IP вкладки (жалоба пользователя 2026-10-11).
// Поэтому yt-dlp получает прокси — маленький CONNECT-сервер в главном процессе: соединения открывает
// Masaki.exe и тем же путём, что и вкладки (их прокси или напрямую). Пускает только с паролем этого
// запуска и только к YouTube и Google на порт 443 — чужие программы через него никуда не выйдут.

const ALLOWED = /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com|googlevideo\.com|ytimg\.com|ggpht\.com|google\.com|googleapis\.com|gstatic\.com)$/i

/** Первые байты ответа до признака конца (заголовков HTTP или ответа SOCKS) с лимитом 64 КБ и таймаутом. */
function readUntil(sock: Socket, done: (buf: Buffer) => boolean, timeoutMs = HANDSHAKE_TIMEOUT): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    let buf = Buffer.alloc(0)
    const timer = setTimeout(() => {
      cleanup()
      sock.destroy()
      reject(new Error('таймаут ответа прокси'))
    }, timeoutMs)
    timer.unref?.()
    const onData = (d: Buffer): void => {
      if (buf.length + d.length > MAX_HANDSHAKE_BYTES) {
        cleanup()
        sock.destroy()
        reject(new Error('ответ прокси превысил 64 КБ'))
        return
      }
      buf = Buffer.concat([buf, d])
      if (done(buf)) {
        cleanup()
        resolve(buf)
      }
    }
    const onEnd = (): void => {
      cleanup()
      reject(new Error('прокси закрыл соединение'))
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      sock.off('data', onData)
      sock.off('error', onEnd)
      sock.off('end', onEnd)
      sock.off('close', onEnd)
    }
    sock.on('data', onData)
    sock.on('error', onEnd)
    sock.on('end', onEnd)
    sock.on('close', onEnd)
  })
}

const opened = (sock: Socket, timeoutMs = CONNECT_TIMEOUT): Promise<void> =>
  new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup()
      sock.destroy()
      reject(new Error('таймаут подключения'))
    }, timeoutMs)
    timer.unref?.()
    const onOk = (): void => {
      cleanup()
      resolve()
    }
    const onErr = (e: Error): void => {
      cleanup()
      reject(e)
    }
    const cleanup = (): void => {
      clearTimeout(timer)
      sock.off('connect', onOk)
      sock.off('secureConnect', onOk)
      sock.off('error', onErr)
    }
    sock.once('connect', onOk)
    sock.once('secureConnect', onOk)
    sock.once('error', onErr)
  })

function isPrivateIpv4(a: number, b: number, c: number): boolean {
  return (
    a === 0 ||
    a === 10 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT 100.64.0.0/10
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  )
}

/** Разобрать канонический или сокращённый IPv6 (включая встроенный IPv4) в 8 16-битных групп. */
function parseIpv6Groups(raw: string): number[] | null {
  const ip = raw.split('%')[0].toLowerCase()
  const parts = ip.split('::')
  if (parts.length > 2) return null
  const parseSide = (side: string): number[] | null => {
    if (!side) return []
    const tokens = side.split(':')
    const out: number[] = []
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return null
        const octets = tok.split('.').map(Number)
        if (octets.length !== 4 || octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(parseInt(tok, 16))
      }
    }
    return out
  }
  const left = parseSide(parts[0])
  const right = parts.length === 2 ? parseSide(parts[1]) : []
  if (!left || !right) return null
  if (parts.length === 1) return left.length === 8 ? left : null
  const missing = 8 - left.length - right.length
  if (missing < 1) return null
  return [...left, ...Array<number>(missing).fill(0), ...right]
}

/** Запрещаем локальные и приватные адреса (включая CGNAT 100.64/10, IPv4-mapped IPv6 и [IPv6]). */
export function isPrivateHost(rawHost: string): boolean {
  const host = rawHost.trim().replace(/^\[|\]$/g, '').split('%')[0].replace(/\.+$/, '').toLowerCase()
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true
  const ipVer = isIP(host)
  if (ipVer === 4) {
    const [a, b, c] = host.split('.').map(Number)
    return isPrivateIpv4(a, b, c)
  }
  if (ipVer === 6) {
    const g = parseIpv6Groups(host)
    if (!g) return true
    const allZero = g.every((x) => x === 0)
    if (allZero) return true // ::
    if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) return true // ::1
    if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
    if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
    if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
    // Все IPv4-в-IPv6 префиксы: ::ffff:a.b.c.d, ::a.b.c.d, ::ffff:0:a.b.c.d, 64:ff9b::a.b.c.d
    const v4Mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff
    const v4Compat = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
    const v4Trans = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0
    const nat64 = g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0
    if (v4Mapped || v4Compat || v4Trans || nat64) {
      return isPrivateIpv4(g[6] >> 8, g[6] & 0xff, g[7] >> 8)
    }
    return false
  }
  return false
}

const stripBrackets = (h: string): string => h.trim().replace(/^\[|\]$/g, '')
const hostPortHeader = (host: string, port: number): string => (isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`)

/** Соединение с host:port тем путём, которым ходит сессия вкладок к этому адресу. */
async function upstream(ses: Session, rawHost: string, port: number, checkPublic = false): Promise<Socket> {
  const host = stripBrackets(rawHost)
  if (!host) throw new Error('пустой хост')
  if (checkPublic && isPrivateHost(host)) throw new Error('запрещённый локальный адрес')

  const urlHost = isIP(host) === 6 ? `[${host}]` : host
  const rule = (await ses.resolveProxy(`https://${urlHost}/`)).split(';')[0].trim()
  const m = /^(PROXY|HTTPS|SOCKS5|SOCKS4|SOCKS)\s+\[?([^\]\s]+?)\]?:(\d+)$/i.exec(rule)

  if (!m) {
    let connectHost = host
    if (checkPublic && !isIP(host)) {
      const resolved = await dns.promises.lookup(host, { all: true, verbatim: true })
      if (!resolved.length || resolved.some((r) => isPrivateHost(r.address))) {
        throw new Error('домен ведёт на локальный или приватный адрес')
      }
      connectHost = resolved[0].address
    }
    const sock = tcpConnect(port, connectHost)
    await opened(sock)
    return sock
  }

  // Через прокси всё равно проверяем локальный DNS, если он отвечает — так отсекаем DNS-rebind на 127.0.0.1/10.x.
  if (checkPublic && !isIP(host)) {
    const resolved = await dns.promises.lookup(host, { all: true, verbatim: true }).catch(() => null)
    if (resolved && resolved.some((r) => isPrivateHost(r.address))) {
      throw new Error('домен ведёт на локальный или приватный адрес')
    }
  }

  const kind = m[1].toUpperCase()
  const ph = stripBrackets(m[2])
  const pp = Number(m[3])
  if (kind === 'PROXY' || kind === 'HTTPS') {
    const sock = kind === 'HTTPS' ? tlsConnect({ host: ph, port: pp, servername: ph }) : tcpConnect(pp, ph)
    await opened(sock)
    const target = hostPortHeader(host, port)
    sock.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`)
    const head = (await readUntil(sock, (b) => b.includes('\r\n\r\n'))).toString('latin1')
    if (!/^HTTP\/1\.[01] 200/.test(head)) {
      sock.destroy()
      throw new Error('прокси отказал: ' + head.split('\r\n')[0])
    }
    return sock
  }
  const sock = tcpConnect(pp, ph)
  await opened(sock)
  const name = Buffer.from(host)
  if (kind === 'SOCKS5') {
    sock.write(Buffer.from([5, 1, 0]))
    const hello = await readUntil(sock, (b) => b.length >= 2)
    if (hello[1] !== 0) {
      sock.destroy()
      throw new Error('SOCKS5 просит вход')
    }
    sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
    const r = await readUntil(sock, (b) => b.length >= 5 && b.length >= (b[3] === 1 ? 10 : b[3] === 4 ? 22 : 7 + b[4]))
    if (r[1] !== 0) {
      sock.destroy()
      throw new Error('SOCKS5 отказал: ' + r[1])
    }
  } else {
    // SOCKS4a: имя адреса разрешает сам прокси.
    sock.write(Buffer.concat([Buffer.from([4, 1, port >> 8, port & 255, 0, 0, 0, 1, 0]), name, Buffer.from([0])]))
    const r = await readUntil(sock, (b) => b.length >= 8)
    if (r[1] !== 0x5a) {
      sock.destroy()
      throw new Error('SOCKS4 отказал: ' + r[1])
    }
  }
  return sock
}

function registerRelayServer(server: http.Server): void {
  ensureQuitHook()
  server.unref()
  liveRelayServers.add(server)
  server.once('close', () => liveRelayServers.delete(server))
}

let relay: Promise<string> | null = null

/** Адрес ретранслятора для --proxy (поднимается один раз на запуск). */
function relayFor(ses: Session): Promise<string> {
  return (relay ??= new Promise((resolve, reject) => {
    const token = crypto.randomBytes(18).toString('base64url')
    const auth = 'Basic ' + Buffer.from('masaki:' + token).toString('base64')
    const server = http.createServer((_req, res) => {
      res.writeHead(405).end()
    })
    registerRelayServer(server)
    server.on('connect', async (req: http.IncomingMessage, client: Socket, head: Buffer) => {
      client.on('error', () => client.destroy())
      const [rawHost, p] = (req.url ?? '').split(/:(?=\d+$)/)
      const host = stripBrackets(rawHost ?? '')
      const port = Number(p)
      if (req.headers['proxy-authorization'] !== auth || port !== 443 || !ALLOWED.test(host)) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      try {
        // Пока подключаемся к апстриму, yt-dlp мог бросить свой сокет: без этой проверки обещание
        // висело бы вечно и копило утечку при каждом обрыве.
        let openedSock: Socket | null = null
        let dead = false
        client.once('close', () => {
          dead = true
          openedSock?.destroy()
        })
        const gone = new Promise<never>((_, rej) => client.once('close', () => rej(new Error('клиент ушёл'))))
        const up = await Promise.race([
          upstream(ses, host, port, false).then((sock) => {
            openedSock = sock
            if (dead) sock.destroy()
            return sock
          }),
          gone
        ])
        up.on('error', () => client.destroy())
        client.on('close', () => up.destroy())
        up.on('close', () => client.destroy())
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) up.write(head)
        up.pipe(client)
        client.pipe(up)
      } catch {
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      }
    })
    server.on('error', (e) => {
      relay = null
      reject(e)
    })
    server.listen(0, '127.0.0.1', () => {
      const a = server.address()
      if (!a || typeof a === 'string') return reject(new Error('ретранслятор не поднялся'))
      resolve(`http://masaki:${token}@127.0.0.1:${a.port}`)
    })
  }))
}

let generalRelay: Promise<string> | null = null
let loopbackRelay: Promise<string> | null = null

/**
 * Общий CONNECT/HTTP-ретранслятор для скачивания видео с любых сайтов (Pinterest, Instagram, X, Reddit…):
 * yt-dlp ходит в сеть тем же путём, что и вкладки Masaki (раздельное туннелирование VPN / прокси сессии).
 * Доступ — только с паролем этого запуска, на порты 80/443 публичных хостов.
 */
export function generalRelayFor(ses: Session, allowLoopback = false): Promise<string> {
  if (allowLoopback) {
    return (loopbackRelay ??= createGeneralRelay(ses, true).catch((e) => {
      loopbackRelay = null
      throw e
    }))
  }
  return (generalRelay ??= createGeneralRelay(ses, false).catch((e) => {
    generalRelay = null
    throw e
  }))
}

function createGeneralRelay(ses: Session, allowLoopback: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    const token = crypto.randomBytes(18).toString('base64url')
    const auth = 'Basic ' + Buffer.from('masaki:' + token).toString('base64')
    const allowedTarget = (rawHost: string, port: number): boolean => {
      const host = stripBrackets(rawHost)
      if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return false
      if (allowLoopback) return true
      return (port === 443 || port === 80) && !isPrivateHost(host)
    }

    // Обычные HTTP-запросы через прокси (только http://; для https:// клиент обязан использовать CONNECT).
    const server = http.createServer((req, res) => {
      if (req.headers['proxy-authorization'] !== auth || !req.url) {
        res.writeHead(403).end()
        return
      }
      let target: URL
      try {
        target = new URL(req.url)
      } catch {
        res.writeHead(400).end()
        return
      }
      const host = stripBrackets(target.hostname)
      const port = Number(target.port || 80)
      if (target.protocol !== 'http:' || !allowedTarget(host, port)) {
        res.writeHead(403).end()
        return
      }
      const headers: http.OutgoingHttpHeaders = { ...req.headers }
      delete headers['proxy-authorization']
      delete headers['proxy-connection']
      void upstream(ses, host, port, !allowLoopback)
        .then((sock) => {
          const out = http.request(
            {
              host,
              port,
              method: req.method,
              path: target.pathname + target.search,
              headers,
              createConnection: () => sock
            },
            (upRes) => {
              res.writeHead(upRes.statusCode ?? 502, upRes.headers)
              upRes.pipe(res)
            }
          )
          out.on('error', () => {
            if (!res.headersSent) res.writeHead(502)
            res.end()
          })
          req.pipe(out)
        })
        .catch(() => {
          if (!res.headersSent) res.writeHead(502)
          res.end()
        })
    })
    registerRelayServer(server)

    server.on('connect', async (req: http.IncomingMessage, client: Socket, head: Buffer) => {
      client.on('error', () => client.destroy())
      const [rawHost, p] = (req.url ?? '').split(/:(?=\d+$)/)
      const host = stripBrackets(rawHost ?? '')
      const port = Number(p)
      if (req.headers['proxy-authorization'] !== auth || !allowedTarget(host, port)) {
        client.end('HTTP/1.1 403 Forbidden\r\n\r\n')
        return
      }
      try {
        let openedSock: Socket | null = null
        let dead = false
        client.once('close', () => {
          dead = true
          openedSock?.destroy()
        })
        const gone = new Promise<never>((_, rej) => client.once('close', () => rej(new Error('клиент ушёл'))))
        const up = await Promise.race([
          upstream(ses, host, port, !allowLoopback).then((sock) => {
            openedSock = sock
            if (dead) sock.destroy()
            return sock
          }),
          gone
        ])
        up.on('error', () => client.destroy())
        client.on('close', () => up.destroy())
        up.on('close', () => client.destroy())
        client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head.length) up.write(head)
        up.pipe(client)
        client.pipe(up)
      } catch {
        client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
      }
    })
    server.on('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const a = server.address()
      if (!a || typeof a === 'string') return reject(new Error('ретранслятор не поднялся'))
      resolve(`http://masaki:${token}@127.0.0.1:${a.port}`)
    })
  })
}

/** Куки указанных сайтов (по их eTLD+1) в формате Netscape для yt-dlp; вызывающий удаляет файл после запуска. */
export async function siteCookieFile(ses: Session, urls: string[]): Promise<string | null> {
  sweepStaleTmp()
  const domains = new Set<string>()
  for (const raw of urls) {
    try {
      const u = new URL(raw)
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue
      const reg = getDomain(u.hostname)
      if (reg) domains.add(reg.toLowerCase())
      else if (u.hostname) domains.add(u.hostname.toLowerCase())
    } catch {
      // пропускаем некорректный адрес
    }
  }
  if (!domains.size) return null
  const all = await ses.cookies.get({})
  const matched = all.filter((c) => {
    const dom = (c.domain ?? '').replace(/^\./, '').toLowerCase()
    if (!dom) return false
    for (const d of domains) {
      if (dom === d || dom.endsWith('.' + d)) return true
    }
    return false
  })
  if (!matched.length) return null
  const lines = ['# Netscape HTTP Cookie File']
  for (const c of matched) {
    const domain = c.domain ?? ''
    lines.push(
      [
        (c.httpOnly ? '#HttpOnly_' : '') + domain,
        domain.startsWith('.') ? 'TRUE' : 'FALSE',
        c.path ?? '/',
        c.secure ? 'TRUE' : 'FALSE',
        String(Math.floor(c.expirationDate ?? 0)),
        c.name,
        c.value
      ].join('\t')
    )
  }
  fs.mkdirSync(path.join(dir(), 'tmp'), { recursive: true })
  const file = path.join(dir(), 'tmp', `site-cookies-${crypto.randomBytes(8).toString('hex')}.txt`)
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
  return file
}

/** Куки youtube.com в формате Netscape, который читает yt-dlp; null — входа нет. */
async function cookieFile(ses: Session): Promise<string | null> {
  const list = (await ses.cookies.get({})).filter((c) => /(^|\.)youtube\.com$/.test((c.domain ?? '').replace(/^\./, '')))
  if (!list.some((c) => c.name === 'SAPISID' || c.name === '__Secure-3PAPISID')) return null
  const lines = ['# Netscape HTTP Cookie File']
  for (const c of list) {
    const domain = c.domain ?? ''
    lines.push(
      [
        (c.httpOnly ? '#HttpOnly_' : '') + domain,
        domain.startsWith('.') ? 'TRUE' : 'FALSE',
        c.path ?? '/',
        c.secure ? 'TRUE' : 'FALSE',
        String(Math.floor(c.expirationDate ?? 0)),
        c.name,
        c.value
      ].join('\t')
    )
  }
  fs.mkdirSync(path.join(dir(), 'tmp'), { recursive: true })
  const file = path.join(dir(), 'tmp', `cookies-${crypto.randomBytes(8).toString('hex')}.txt`)
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o600 })
  return file
}

/** Звук ролика: ссылка для <audio> и когда она истекает (мс); live — плейлист HLS прямой трансляции. */
interface Found {
  url: string
  expire: number
  live?: boolean
}

// Что спрашивать у yt-dlp. Звук ролика — файлом по HTTPS: его <audio> играет сам, манифесты HLS/DASH
// не нужны. У прямой трансляции есть только HLS: её плейлист только со звуком (itag 233, 234), иначе
// целый с приличным звуком (93: 360p и AAC 128 кбит/с), иначе самый маленький. DASH трансляции yt-dlp
// и сам пропускает без --live-from-start.
const FILE_ARGS = ['-f', 'bestaudio[protocol=https]/bestaudio', '--extractor-args', 'youtube:skip=hls,dash']
const LIVE_ARGS = ['-f', 'bestaudio[protocol^=m3u8]/234/233/93/worst[protocol^=m3u8]', '--extractor-args', 'youtube:skip=dash']
const VIDEO_FILE_ARGS = [
  '-f',
  'bestvideo[height<=720][ext=mp4][vcodec^=avc1][protocol=https]/bestvideo[height<=720][ext=mp4][protocol=https]/bestvideo[height<=720][protocol=https]/best[height<=720][ext=mp4][protocol=https]/bestvideo[height<=720]/best[height<=720]',
  '--extractor-args',
  'youtube:skip=hls,dash'
]
const VIDEO_LIVE_ARGS = ['-f', 'best[height<=720][protocol^=m3u8]/95/94/93/best[protocol^=m3u8]', '--extractor-args', 'youtube:skip=dash']

const cacheKey = (videoId: string, video: boolean): string => `${video ? 'v' : 'a'}:${videoId}`

/** Трансляцию спросили как файл: её живые форматы yt-dlp пропускает, и не остаётся ни одного. */
const NO_FORMATS = /no video formats found|requested format is not available/i

/** Когда ссылка истекает, мс: из expire — у плейлиста трансляции он в пути (/expire/1760400000/), а не в запросе. */
function expiryOf(link: string): number {
  const u = new URL(link)
  const seconds = Number(u.searchParams.get('expire') ?? u.pathname.match(/\/expire\/(\d+)/)?.[1])
  return seconds > 0 ? seconds * 1000 : Date.now() + 3_600_000
}

function run(exe: string, videoId: string, proxy: string, cookies: string | null, live: boolean, video: boolean): Promise<Found> {
  const formatArgs = video ? (live ? VIDEO_LIVE_ARGS : VIDEO_FILE_ARGS) : (live ? LIVE_ARGS : FILE_ARGS)
  const args = [
    '--ignore-config',
    '--no-playlist',
    '--dump-json',
    '--no-warnings',
    '--socket-timeout',
    '15',
    ...formatArgs,
    '--js-runtimes',
    `node:${process.execPath}`,
    '--cache-dir',
    path.join(dir(), 'cache'),
    '--proxy',
    proxy,
    ...(cookies ? ['--cookies', cookies] : []),
    '--',
    `https://www.youtube.com/watch?v=${videoId}`
  ]
  return new Promise((resolve, reject) => {
    const child = spawn(exe, args, {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      windowsHide: true,
      detached: process.platform !== 'win32'
    })
    const untrack = trackChild(child)
    let out = ''
    let err = ''
    child.stdout.on('data', (d) => (out += d))
    child.stderr.on('data', (d) => (err += d))
    const timer = setTimeout(() => killProcessTree(child), RUN_TIMEOUT)
    timer.unref?.()
    child.on('error', (e) => {
      clearTimeout(timer)
      untrack()
      reject(e)
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      untrack()
      try {
        const j = JSON.parse(out) as { url?: string; is_live?: boolean }
        if (!j.url) throw new Error('без ссылки')
        resolve({ url: j.url, expire: expiryOf(j.url), live: live || !!j.is_live })
      } catch {
        // «ERROR: [youtube] id: Sign in to confirm…» — причина в последней строке ERROR.
        const line = err.split('\n').reverse().find((l) => l.startsWith('ERROR')) ?? (code === null ? 'yt-dlp не ответил за минуту' : `yt-dlp завершился с кодом ${code}`)
        reject(new Error(line.replace(/^ERROR:\s*(\[youtube\]\s*[\w-]+:\s*)?/, '').slice(0, 300)))
      }
    })
  })
}

/**
 * Сначала без входа, при отказе — с входом этого браузера. live — сайт знает, что это трансляция. Ролик,
 * у которого не нашлось файла, — трансляция, о которой сайт не знал: её спрашивают ещё раз как трансляцию,
 * и дальше уже так.
 */
async function runWith(exe: string, videoId: string, ses: Session, live: boolean, video: boolean): Promise<Found> {
  const proxy = await relayFor(ses)
  const attempt = async (cookies: string | null): Promise<Found> => {
    try {
      return await run(exe, videoId, proxy, cookies, live, video)
    } catch (e) {
      if (live || !NO_FORMATS.test((e as Error).message)) throw e
      live = true
      try {
        return await run(exe, videoId, proxy, cookies, true, video)
      } catch (again) {
        if (!NO_FORMATS.test((again as Error).message)) throw again
        // И не трансляция: причину говорит первый отказ.
        live = false
        throw e
      }
    }
  }
  try {
    return await attempt(null)
  } catch (anonymous) {
    let cookies: string | null = null
    let untrackCookies: (() => void) | null = null
    try {
      cookies = await cookieFile(ses)
      if (!cookies) throw anonymous
      untrackCookies = trackTempFile(cookies)
      return await attempt(cookies)
    } finally {
      if (cookies) {
        try {
          fs.rmSync(cookies, { force: true })
        } catch {
          // игнорируем
        }
        untrackCookies?.()
      }
    }
  }
}

const found = new Map<string, Found>()
const inflight = new Map<string, Promise<Found>>()
let lastForcedUpdate = 0

function rememberFound(key: string, f: Found): void {
  const now = Date.now()
  for (const [k, v] of found) {
    if (v.expire - now <= 10 * 60_000) found.delete(k)
  }
  found.delete(key)
  while (found.size >= MAX_FOUND) {
    const oldest = found.keys().next().value
    if (oldest === undefined) break
    found.delete(oldest)
  }
  found.set(key, f)
}

/** Ссылка на звук (или <= 720p видео при [video]) ролика: из запаса, пока не истекает, иначе свежая от yt-dlp. */
export function resolve(videoId: string, ses: Session, live = false, video = false): Promise<Found> {
  if (!/^[\w-]{11}$/.test(videoId)) return Promise.reject(new Error('неверный id ролика'))
  const key = cacheKey(videoId, video)
  const kept = found.get(key)
  if (kept) {
    if (kept.expire - Date.now() > 10 * 60_000) {
      found.delete(key)
      found.set(key, kept)
      return Promise.resolve(kept)
    }
    found.delete(key)
  }
  let p = inflight.get(key)
  if (!p) {
    p = (async () => {
      const exe = await ensure()
      try {
        return await runWith(exe, videoId, ses, live, video)
      } catch (e) {
        // YouTube мог измениться: yt-dlp обновляется и пробует ещё раз (не чаще раза в час).
        if (Date.now() - lastForcedUpdate < 60 * 60_000) throw e
        lastForcedUpdate = Date.now()
        const before = readState()?.sha256
        await updateOnce().catch(() => undefined)
        if (readState()?.sha256 === before) throw e
        return runWith(exe, videoId, ses, live, video)
      }
    })()
      .then((f) => {
        rememberFound(key, f)
        return f
      })
      .finally(() => inflight.delete(key))
    inflight.set(key, p)
  }
  return p
}

/** Ссылку не стал играть плеер: забыть её, следующий запрос спросит yt-dlp заново. */
export function forget(videoId: string, video = false): void {
  found.delete(cacheKey(videoId, video))
}
