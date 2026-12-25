// Ключи доступа (passkey) Masaki. Встроенный в Electron WebAuthn ходит в Windows, а на ПК пользователя
// нет Windows Hello — создать passkey там нельзя. Поэтому у Masaki свой «аутентификатор платформы»:
// скрипт вкладки подменяет navigator.credentials.create/get (src/preload/passkey-page.ts), а ключи
// создаёт, хранит и подписывает ими главный процесс. Закрытый ключ отсюда не выходит: страница получает
// открытый ключ и подписи, интерфейс — имена аккаунтов. Сайт (origin) берётся у фрейма вкладки, а не со
// слов страницы, RP ID проверяется по списку публичных суффиксов. Каждое создание и вход подтверждает
// пользователь в интерфейсе Masaki (окно поверх вкладки или строка автозаполнения у поля входа).
//
// Хранение — profile/passkeys.json, закрытый ключ (PKCS#8) зашифрован Windows (safeStorage, DPAPI).
// Синхронизация — в том же сейфе vault.json, что и пароли (запись с kind: 'passkey').

import { safeStorage, type WebContents } from 'electron'
import crypto from 'crypto'
import util from 'util'
import { getDomain, getPublicSuffix } from 'tldts'
import { JsonFile } from './store'
import type { AutofillItem, PasskeyItem, PasskeyPrompt } from '../shared/types'

export interface Passkey {
  /** Id записи — для синхронизации и интерфейса (не путать с credential id). */
  id: string
  rpId: string
  /** Credential ID, base64url. */
  credId: string
  /** user.id от сайта, base64url. */
  userHandle: string
  userName: string
  displayName: string
  /** COSE-алгоритм: -7 (ES256), -8 (EdDSA), -257 (RS256). */
  alg: number
  /** Закрытый ключ PKCS#8 DER, зашифрованный Windows (safeStorage), base64. */
  key: string
  /** Секрет PRF (32 байта, зашифрованный safeStorage, base64): выводы ключей шифрования сайтов. */
  prf?: string
  /** Большой блоб сайта (largeBlob), base64url — до 1 МБ. */
  blob?: string
  created: number
  used: number
  t: number
  deleted?: boolean
}

interface Data {
  v: 1
  keys: Passkey[]
  /** PIN сейфа (соль + PBKDF2), только у профиля — не синхронизируется. */
  pin?: { salt: string; hash: string }
}

export interface PasskeyHooks {
  ui(channel: string, payload?: unknown): void
  /** Ключи поменялись — синхронизации пора отправить изменения. */
  changed(): void
  /** Ключи уходят в шифрованный сейф на Диске (флаг BS — «есть резервная копия»). */
  backedUp(): boolean
}

const file = new JsonFile<Data>('passkeys.json')
let data: Data = { v: 1, keys: [] }
let hooks: PasskeyHooks

/** AAGUID Masaki: по нему сайты могут понять, каким менеджером создан ключ. */
const AAGUID = Buffer.from('493f1de8799e40dc83bd46bba0c307c2', 'hex')
const SUPPORTED = [-7, -8, -257]

export async function initPasskeys(h: PasskeyHooks): Promise<void> {
  hooks = h
  const saved = await file.read()
  if (saved && Array.isArray(saved.keys)) data = { v: 1, keys: saved.keys, pin: saved.pin }
}

export function flushPasskeys(): void {
  file.flushSync()
}

// ---------- PIN сейфа ----------
// Закрытые ключи шифрует Windows (DPAPI), а подтверждает пользователь в окне Masaki. По желанию
// перед каждым подтверждением спрашиваем и PIN — как «повторная проверка владельца» в Chrome.
// PIN живёт только в профиле (passkeys.json), в синхронизацию не едет.

const PBKDF2_ITERS = 150_000
const pbkdf2Async = util.promisify(crypto.pbkdf2)
let pinFailures = 0
let pinLockedUntil = 0

export function pinSet(): boolean {
  return !!data.pin
}

async function verifyPin(pin: string | undefined): Promise<{ ok: boolean; waitMs?: number }> {
  if (!data.pin) return { ok: true }
  const now = Date.now()
  if (now < pinLockedUntil) return { ok: false, waitMs: pinLockedUntil - now }
  if (!pin || typeof pin !== 'string') {
    pinFailures++
    if (pinFailures >= 3) pinLockedUntil = Date.now() + Math.min(60_000, 1000 * 2 ** (pinFailures - 3))
    return { ok: false }
  }
  const want = Buffer.from(data.pin.hash, 'base64')
  const got = await pbkdf2Async(pin, Buffer.from(data.pin.salt, 'base64'), PBKDF2_ITERS, want.length, 'sha256')
  const ok = want.length === got.length && crypto.timingSafeEqual(want, got)
  if (ok) {
    pinFailures = 0
    pinLockedUntil = 0
    return { ok: true }
  }
  pinFailures++
  if (pinFailures >= 3) pinLockedUntil = Date.now() + Math.min(60_000, 1000 * 2 ** (pinFailures - 3))
  return { ok: false }
}

export async function setPin(pin: string | null, currentPin?: string): Promise<{ ok: boolean; error?: string }> {
  // Если PIN уже задан, для его смены или удаления требуется верный текущий PIN.
  if (data.pin) {
    const check = await verifyPin(currentPin)
    if (!check.ok) {
      if (check.waitMs) {
        return { ok: false, error: `Слишком много неверных попыток — подождите ${Math.ceil(check.waitMs / 1000)} с` }
      }
      return { ok: false, error: 'Неверный текущий PIN' }
    }
  }
  if (pin === null || pin === '') {
    if (!data.pin) return { ok: true }
    delete data.pin
    pinFailures = 0
    pinLockedUntil = 0
    file.write(data, 0)
    return { ok: true }
  }
  if (typeof pin !== 'string' || pin.length < 4) return { ok: false, error: 'PIN — не короче 4 знаков' }
  const salt = crypto.randomBytes(16)
  const hash = await pbkdf2Async(pin, salt, PBKDF2_ITERS, 32, 'sha256')
  data.pin = { salt: salt.toString('base64'), hash: hash.toString('base64') }
  pinFailures = 0
  pinLockedUntil = 0
  file.write(data, 0)
  return { ok: true }
}

function persist(): void {
  file.write(data, 200)
  hooks.ui('passkeys-changed')
  hooks.changed()
}

const live = (): Passkey[] => data.keys.filter((k) => !k.deleted)

// ---------- Байты ----------

const b64u = (b: Buffer): string => b.toString('base64url')
const unb64u = (s: unknown, max = 1024): Buffer | null => {
  if (typeof s !== 'string' || !/^[A-Za-z0-9_-]*$/.test(s)) return null
  const b = Buffer.from(s, 'base64url')
  return b.length > max ? null : b
}
const sha256 = (b: Buffer | string): Buffer => crypto.createHash('sha256').update(b).digest()
const u16 = (n: number): Buffer => Buffer.from([(n >> 8) & 255, n & 255])
const u32 = (n: number): Buffer => {
  const b = Buffer.alloc(4)
  b.writeUInt32BE(n >>> 0)
  return b
}

/** Пара ключей для нового ключа доступа. RSA-2048 здесь занимает до секунды — только асинхронно,
 *  иначе главный процесс замрёт в момент создания, и с ним все вкладки. */
function generate(alg: number): Promise<{ privateKey: crypto.KeyObject; publicKey: crypto.KeyObject }> {
  if (alg === -7) return util.promisify(crypto.generateKeyPair)('ec', { namedCurve: 'P-256' })
  if (alg === -8) return util.promisify(crypto.generateKeyPair)('ed25519')
  return util.promisify(crypto.generateKeyPair)('rsa', { modulusLength: 2048, publicExponent: 65537 })
}

/** Карта CBOR с порядком ключей как задан (для COSE и attestationObject он важен). */
type CborMap = { map: [string | number, Cbor][] }
type Cbor = number | string | Buffer | CborMap

function cborHead(major: number, n: number): Buffer {
  if (n < 24) return Buffer.from([(major << 5) | n])
  if (n < 256) return Buffer.from([(major << 5) | 24, n])
  if (n < 65536) return Buffer.concat([Buffer.from([(major << 5) | 25]), u16(n)])
  return Buffer.concat([Buffer.from([(major << 5) | 26]), u32(n)])
}

function cbor(v: Cbor): Buffer {
  if (typeof v === 'number') return v >= 0 ? cborHead(0, v) : cborHead(1, -1 - v)
  if (typeof v === 'string') {
    const s = Buffer.from(v, 'utf8')
    return Buffer.concat([cborHead(3, s.length), s])
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([cborHead(2, v.length), v])
  return Buffer.concat([cborHead(5, v.map.length), ...v.map.flatMap(([k, x]) => [cbor(k), cbor(x)])])
}

// ---------- Ключи ----------

/** Открытый ключ в формате COSE (RFC 9053), как его ждут сайты в attestedCredentialData. */
function coseKey(alg: number, pub: crypto.KeyObject): Buffer {
  const jwk = pub.export({ format: 'jwk' })
  const b = (s: string | undefined): Buffer => Buffer.from(s ?? '', 'base64url')
  if (alg === -7) return cbor({ map: [[1, 2], [3, -7], [-1, 1], [-2, b(jwk.x)], [-3, b(jwk.y)]] })
  if (alg === -8) return cbor({ map: [[1, 1], [3, -8], [-1, 6], [-2, b(jwk.x)]] })
  return cbor({ map: [[1, 3], [3, -257], [-1, b(jwk.n)], [-2, b(jwk.e)]] })
}

function sign(k: Passkey, data: Buffer): Buffer | null {
  let der: Buffer
  try {
    der = Buffer.from(safeStorage.decryptString(Buffer.from(k.key, 'base64')), 'base64')
  } catch {
    return null
  }
  const key = crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' })
  if (k.alg === -8) return crypto.sign(null, data, key)
  if (k.alg === -7) return crypto.sign('sha256', data, { key, dsaEncoding: 'der' })
  return crypto.sign('sha256', data, key)
}

// ---------- Проверка сайта ----------

/** Сайт фрейма: https или http://localhost (WebAuthn работает только в защищённом контексте). */
function hostOf(origin: string): string | null {
  try {
    const u = new URL(origin)
    if (u.protocol === 'https:') return u.hostname.toLowerCase()
    if (u.protocol === 'http:' && (u.hostname === 'localhost' || u.hostname.endsWith('.localhost'))) return u.hostname.toLowerCase()
  } catch {
    // непрозрачный origin (sandbox, data:) — нет сайта
  }
  return null
}

/** RP ID — сам хост или его родительский домен, но не публичный суффикс (co.uk, github.io). */
function rpAllowed(rpId: string, host: string): boolean {
  if (host === 'localhost' || host.endsWith('.localhost')) return rpId === host || rpId === 'localhost'
  if (rpId !== host && !host.endsWith('.' + rpId)) return false
  if (getPublicSuffix(rpId, { allowPrivateDomains: true }) === rpId) return false
  return getDomain(rpId, { allowPrivateDomains: true }) !== null
}

// ---------- Запросы страниц ----------

type Fail = { ok: false; name: string; message: string }
type Result = { ok: true; cred: unknown } | Fail | { fallback: true }

interface Desc {
  id: Buffer
}
interface PrfEval {
  first: Buffer
  second?: Buffer
}
interface CreateOpts {
  rpName: string
  user: { id: Buffer; name: string; displayName: string }
  challenge: Buffer
  alg: number
  exclude: Desc[]
  crossPlatform: boolean
  credProps: boolean
  /** Сайт просит поддержку PRF (вывод ключей шифрования). */
  prf: boolean
  prfEval?: PrfEval
  largeBlob?: 'required' | 'preferred'
  largeBlobWrite?: Buffer
}
interface GetOpts {
  challenge: Buffer
  allow: Desc[]
  prfEval?: PrfEval
  prfByCredential?: Record<string, PrfEval>
  largeBlobRead?: boolean
  largeBlobWrite?: Buffer
}

interface Req {
  key: string
  reqId: string
  wc: WebContents
  frame?: Electron.WebFrameMain
  kind: 'create' | 'get'
  conditional: boolean
  origin: string
  rpId: string
  create?: CreateOpts
  get?: GetOpts
  /** Ключи сайта, подходящие под запрос входа. */
  candidates: Passkey[]
  /** Включён PIN сейфа: подтвердить можно только с ним. */
  pinRequired?: boolean
  done(r: Result): void
  timer?: NodeJS.Timeout
  prompt?: PasskeyPrompt
}

const reqs = new Map<string, Req>()
const watched = new WeakSet<WebContents>()

const fail = (name: string, message: string): Fail => ({ ok: false, name, message })
const notAllowed = (): Fail => fail('NotAllowedError', 'Запрос отклонён или истекло время ожидания.')

function safeFrameSend(wc: WebContents, frame: Electron.WebFrameMain | undefined, channel: string): void {
  if (wc.isDestroyed()) return
  if (frame) {
    if (frame.detached) return
    try {
      frame.send(channel)
    } catch {
      // фрейм мог отцепиться прямо перед отправкой
    }
    return
  }
  try {
    wc.send(channel)
  } catch {
    // webContents мог уничтожиться
  }
}

function finish(r: Req, res: Result): void {
  if (!reqs.has(r.key)) return
  reqs.delete(r.key)
  clearTimeout(r.timer)
  if (r.prompt) hooks.ui('passkey-prompt-close', r.prompt.id)
  if (r.conditional) safeFrameSend(r.wc, r.frame, 'pk:conditional-changed')
  r.done(res)
}

/** Уход со страницы и закрытие вкладки обрывают её запросы; навигация постороннего iframe не трогает главный фрейм. */
function watch(wc: WebContents): void {
  if (watched.has(wc)) return
  watched.add(wc)
  const dropAll = (): void => {
    for (const r of [...reqs.values()]) if (r.wc === wc) finish(r, notAllowed())
  }
  wc.on('did-start-navigation', (d) => {
    if (d.isSameDocument) return
    for (const r of [...reqs.values()]) {
      if (r.wc !== wc) continue
      // Подфрейм не должен обрывать активный запрос главного фрейма (или другого подфрейма).
      if (d.isMainFrame || (r.frame && d.frame === r.frame)) {
        finish(r, notAllowed())
      }
    }
  })
  wc.once('destroyed', dropAll)
}

const str = (v: unknown, max: number): string => (typeof v === 'string' ? v.slice(0, max) : '')

function descs(v: unknown): Desc[] | null {
  if (v === undefined || v === null) return []
  if (!Array.isArray(v) || v.length > 64) return null
  const out: Desc[] = []
  for (const d of v) {
    const id = unb64u((d as { id?: unknown })?.id, 1023)
    if (!id) return null
    if ((d as { type?: unknown }).type === 'public-key') out.push({ id })
  }
  return out
}

function parseCreate(pk: Record<string, unknown>): CreateOpts | Fail {
  try {
    const user = (pk.user ?? {}) as Record<string, unknown>
    const userId = unb64u(user.id, 64)
    const challenge = unb64u(pk.challenge)
    if (!userId || !userId.length || !challenge) return fail('TypeError', 'Неверные параметры ключа доступа.')
    const params = Array.isArray(pk.pubKeyCredParams) ? (pk.pubKeyCredParams as { type?: unknown; alg?: unknown }[]).slice(0, 32) : []
    // Пустой список по стандарту значит «ES256 или RS256».
    const algs = params.length ? params.filter((p) => p?.type === 'public-key').map((p) => Number(p.alg)) : [-7, -257]
    const alg = algs.find((a) => SUPPORTED.includes(a))
    if (alg === undefined) return fail('NotSupportedError', 'Сайт просит алгоритм, которого нет у ключей Masaki.')
    const exclude = descs(pk.excludeCredentials)
    if (!exclude) return fail('TypeError', 'Неверный список ключей.')
    const sel = (pk.authenticatorSelection ?? {}) as Record<string, unknown>
    const ext = (pk.extensions ?? {}) as Record<string, unknown>
    const prf = ext.prf as { eval?: { first?: unknown; second?: unknown } } | true | undefined
    const blob = ext.largeBlob as { support?: unknown; write?: unknown } | undefined
    if (blob && blob.support !== undefined && blob.support !== 'required' && blob.support !== 'preferred')
      return fail('TypeError', 'largeBlob.support — только required или preferred.')
    const blobWrite = blob?.write !== undefined ? unb64u(blob.write, MAX_BLOB) : undefined
    if (blob?.write !== undefined && blobWrite === null) return fail('TypeError', 'Неверный буфер largeBlob.write.')
    return {
      rpName: str((pk.rp as Record<string, unknown> | undefined)?.name, 200),
      user: { id: userId, name: str(user.name, 200), displayName: str(user.displayName, 200) },
      challenge,
      alg,
      exclude,
      crossPlatform: sel.authenticatorAttachment === 'cross-platform',
      credProps: ext.credProps === true,
      prf: prf === true || (typeof prf === 'object' && prf !== null),
      prfEval: prfEvalOf(typeof prf === 'object' && prf ? prf.eval : undefined),
      largeBlob: blob?.support === 'required' ? 'required' : blob?.support === 'preferred' ? 'preferred' : undefined,
      largeBlobWrite: blobWrite ?? undefined
    }
  } catch (e) {
    return fail('TypeError', String((e as Error)?.message ?? e))
  }
}

/** Сайт передаёт произвольный salt; клиент хэширует его с доменом WebAuthn PRF перед HMAC. */
function prfEvalOf(v: unknown): PrfEval | undefined {
  if (!v || typeof v !== 'object') return undefined
  const e = v as { first?: unknown; second?: unknown }
  const first = unb64u(e.first, 64 * 1024)
  if (!first) throw new TypeError('Неверный salt для PRF.')
  const second = e.second === undefined ? undefined : unb64u(e.second, 64 * 1024)
  if (second === null) throw new TypeError('Неверный второй salt для PRF.')
  return { first, second }
}

const MAX_BLOB = 1024 * 1024

function parseGet(pk: Record<string, unknown>): GetOpts | Fail {
  const challenge = unb64u(pk.challenge)
  const allow = descs(pk.allowCredentials)
  if (!challenge || !allow) return fail('TypeError', 'Неверные параметры входа.')
  const ext = (pk.extensions ?? {}) as Record<string, unknown>
  const prf = ext.prf as { eval?: unknown; evalByCredential?: Record<string, unknown> } | undefined
  const blob = ext.largeBlob as { read?: unknown; write?: unknown } | undefined
  try {
    if (blob?.read && blob?.write !== undefined) return fail('NotSupportedError', 'largeBlob: нельзя читать и писать одновременно.')
    if (blob?.write !== undefined && allow.length !== 1) return fail('NotSupportedError', 'Для записи largeBlob нужен один ключ.')
    const byCredential: Record<string, PrfEval> = {}
    for (const [id, value] of Object.entries(prf?.evalByCredential ?? {})) {
      if (!allow.some((d) => b64u(d.id) === id)) return fail('SyntaxError', 'PRF: ключ отсутствует в allowCredentials.')
      const ev = prfEvalOf(value)
      if (ev) byCredential[id] = ev
    }
    const blobWrite = blob?.write !== undefined ? unb64u(blob.write, MAX_BLOB) : undefined
    if (blob?.write !== undefined && blobWrite === null) return fail('TypeError', 'Неверный буфер largeBlob.write.')
    return {
      challenge,
      allow,
      prfEval: prfEvalOf(prf?.eval),
      prfByCredential: byCredential,
      largeBlobRead: blob?.read === true,
      largeBlobWrite: blobWrite ?? undefined
    }
  } catch (e) {
    return fail('TypeError', String((e as Error)?.message ?? e))
  }
}

const clientData = (type: string, challenge: Buffer, r: Req): Buffer => {
  let crossOrigin = false
  for (let parent = r.frame?.parent; parent; parent = parent.parent) if (parent.origin !== r.origin) crossOrigin = true
  return Buffer.from(JSON.stringify({ type, challenge: b64u(challenge), origin: r.origin, crossOrigin, ...(crossOrigin ? { topOrigin: r.frame?.top?.origin ?? r.wc.mainFrame.origin } : {}) }))
}

/** Флаги authenticatorData: UP — пользователь здесь, UV — подтвердил, BE/BS — ключ синхронизируемый. */
function flags(attested: boolean): number {
  return 0x01 | 0x04 | 0x08 | (hooks.backedUp() ? 0x10 : 0) | (attested ? 0x40 : 0)
}

function account(k: Passkey): PasskeyPrompt['accounts'][number] {
  return { id: k.id, userName: k.userName, displayName: k.displayName }
}

/**
 * Запрос страницы (op: create | get | abort). Ответ — JSON для скрипта страницы: готовые данные
 * ключа, ошибка WebAuthn или fallback — отдать запрос встроенному WebAuthn (ключ безопасности).
 */
export function request(wc: WebContents, origin: string | undefined, op: string, json: string, frame?: Electron.WebFrameMain): Promise<string> {
  return new Promise((resolve) => {
    const reply = (r: Result): void => resolve(JSON.stringify(r))
    let msg: Record<string, unknown>
    try {
      msg = JSON.parse(String(json)) as Record<string, unknown>
    } catch {
      return reply(fail('TypeError', 'Неверный запрос.'))
    }
    const reqId = str(msg.id, 64)
    const key = wc.id + ':' + reqId
    if (op === 'abort') {
      const r = reqs.get(key)
      if (r) finish(r, fail('AbortError', 'Запрос отменён.'))
      return reply(fail('AbortError', 'Запрос отменён.'))
    }
    if (op !== 'create' && op !== 'get' && op !== 'signal') return reply(fail('NotSupportedError', 'Неизвестный запрос.'))
    // Запрос возможностей платформы (без мутации сейфа — в инкогнито main/index.ts перехватит и вернёт available: false).
    if (op === 'signal' && msg.kind === 'capabilities') {
      return resolve(JSON.stringify({ ok: true, available: safeStorage.isEncryptionAvailable() }))
    }
    const host = origin ? hostOf(origin) : null
    if (!origin || !host) return reply(fail('SecurityError', 'Ключи доступа работают только на защищённых сайтах.'))
    // Signal API: сайт сообщает, что ключ(и) у него больше не те — сверяем наш сейф. RP ID берём
    // из самого сигнала (запроса create/get тут нет), поэтому ветка — до чтения pk.
    if (op === 'signal') return reply(signal(origin, msg))
    if (!safeStorage.isEncryptionAvailable()) return reply({ fallback: true })
    const pk = (msg.publicKey ?? {}) as Record<string, unknown>
    const rpRaw = op === 'create' ? (pk.rp as Record<string, unknown> | undefined)?.id : pk.rpId
    const rpId = (typeof rpRaw === 'string' && rpRaw ? rpRaw : host).toLowerCase()
    if (!rpAllowed(rpId, host)) return reply(fail('SecurityError', `Сайт ${host} не может работать с ключами для ${rpId}.`))
    const conditional = op === 'get' && msg.mediation === 'conditional'

    // Сначала валидируем новый запрос, и только потом снимаем предыдущий (невалидный вызов не должен обрывать активное окно).
    let parsedCreate: CreateOpts | undefined
    let parsedGet: GetOpts | undefined
    let candidates: Passkey[] = []
    if (op === 'create') {
      const o = parseCreate(pk)
      if ('ok' in o) return reply(o)
      // Сайт просит именно ключ безопасности — это к встроенному WebAuthn.
      if (o.crossPlatform) return reply({ fallback: true })
      parsedCreate = o
    } else {
      const o = parseGet(pk)
      if ('ok' in o) return reply(o)
      parsedGet = o
      const allow = new Set(o.allow.map((d) => b64u(d.id)))
      candidates = live()
        .filter((k) => k.rpId === rpId && (!allow.size || allow.has(k.credId)))
        .sort((a, b) => b.used - a.used || b.created - a.created)
    }

    // Одновременно — один запрос на вкладку: как в Chrome, новый снимает старый (иначе сайты с
    // авторетраем получали бы серию отказов, а старый запрос ждал бы свой таймаут зря).
    for (const prev of [...reqs.values()]) {
      if (prev.wc === wc) finish(prev, fail('AbortError', 'Запрос заменён новым.'))
    }

    const r: Req = { key, reqId, wc, frame, kind: op, conditional, origin, rpId, create: parsedCreate, get: parsedGet, candidates, done: reply }
    reqs.set(key, r)
    watch(wc)
    if (conditional) {
      // Запрос часто начинается после фокуса/загрузки настроек сайта: обновляем уже открытое поле.
      safeFrameSend(wc, frame, 'pk:conditional-changed')
      // Ждёт выбора в списке у поля входа — дольше обычного, но не вечно: SPA-переход не всегда
      // замечается навигацией, а забытый запрос держал бы вкладку «входящей» до закрытия.
      r.timer = setTimeout(() => finish(r, notAllowed()), 30 * 60_000)
      return
    }

    const timeout = Math.min(Math.max(Number(pk.timeout) || 300_000, 30_000), 600_000)
    r.timer = setTimeout(() => finish(r, notAllowed()), timeout)
    let kind: PasskeyPrompt['kind'] = op
    if (r.create) {
      const ex = new Set(r.create.exclude.map((d) => b64u(d.id)))
      if (live().some((k) => k.rpId === rpId && ex.has(k.credId))) kind = 'exists'
    } else if (!r.candidates.length) kind = 'none'
    r.prompt = {
      id: key,
      wcId: wc.id,
      kind,
      rpId,
      user: r.create ? { name: r.create.user.name, displayName: r.create.user.displayName } : undefined,
      accounts: r.candidates.map(account),
      synced: hooks.backedUp(),
      pinRequired: !!data.pin
    }
    if (data.pin) r.pinRequired = true
    hooks.ui('passkey-prompt', r.prompt)
  })
}

async function doCreate(r: Req): Promise<Result> {
  const o = r.create!
  const { privateKey, publicKey } = await generate(o.alg)
  // После асинхронной генерации ключа повторно проверяем, что вкладка и фрейм не ушли на другой сайт.
  if (r.wc.isDestroyed() || (r.frame && (r.frame.detached || r.frame.origin !== r.origin))) {
    return notAllowed()
  }
  // Секрет PRF рождается вместе с ключом: выводы шифрования сайтов считаем от него.
  const prfSecret = o.prf ? crypto.randomBytes(32) : null
  const credId = crypto.randomBytes(16)
  const authData = Buffer.concat([
    sha256(r.rpId),
    Buffer.from([flags(true)]),
    u32(0), // счётчик всегда 0: ключ синхронизируется, счётчик между устройствами смысла не имеет
    AAGUID,
    u16(credId.length),
    credId,
    coseKey(o.alg, publicKey)
  ])
  const attestation = cbor({ map: [['fmt', 'none'], ['attStmt', { map: [] }], ['authData', authData]] })
  const cd = clientData('webauthn.create', o.challenge, r)
  const now = Date.now()
  const userHandle = b64u(o.user.id)
  // Тот же пользователь на том же сайте — новый ключ заменяет старый (так требует WebAuthn); чистим prf/blob!
  for (const k of live()) {
    if (k.rpId === r.rpId && k.userHandle === userHandle) {
      Object.assign(k, { deleted: true, key: '', prf: undefined, blob: undefined, userName: '', displayName: '', t: now })
    }
  }
  const pkcs8 = (privateKey.export({ type: 'pkcs8', format: 'der' }) as Buffer).toString('base64')
  data.keys.push({
    id: 'pk' + crypto.randomBytes(9).toString('base64url'),
    rpId: r.rpId,
    credId: b64u(credId),
    userHandle,
    userName: o.user.name,
    displayName: o.user.displayName,
    alg: o.alg,
    key: safeStorage.encryptString(pkcs8).toString('base64'),
    ...(prfSecret ? { prf: safeStorage.encryptString(prfSecret.toString('base64')).toString('base64') } : {}),
    ...(o.largeBlobWrite !== undefined ? { blob: b64u(o.largeBlobWrite) } : {}),
    created: now,
    used: now,
    t: now
  })
  persist()
  const id = b64u(credId)
  const ext: Record<string, unknown> = {}
  if (o.credProps) ext.credProps = { rk: true }
  if (o.prf) ext.prf = { enabled: true, ...(o.prfEval && prfSecret ? { results: prfResults(prfSecret, o.prfEval) } : {}) }
  if (o.largeBlob) ext.largeBlob = { supported: true, ...(o.largeBlobWrite !== undefined ? { written: true } : {}) }
  return {
    ok: true,
    cred: {
      id,
      rawId: id,
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: b64u(cd),
        attestationObject: b64u(attestation),
        authenticatorData: b64u(authData),
        publicKey: b64u(publicKey.export({ type: 'spki', format: 'der' }) as Buffer),
        publicKeyAlgorithm: o.alg,
        transports: ['internal']
      },
      clientExtensionResults: ext
    }
  }
}

/** Доменное разделение PRF не даёт сайтам использовать HMAC вне WebAuthn. */
const prfResults = (secret: Buffer, e: PrfEval): { first: string; second?: string } => {
  const hmac = (salt: Buffer): string => b64u(crypto.createHmac('sha256', secret).update(sha256(Buffer.concat([Buffer.from('WebAuthn PRF\0'), salt]))).digest())
  return { first: hmac(e.first), ...(e.second ? { second: hmac(e.second) } : {}) }
}

const prfSecretOf = (k: Passkey): Buffer | null => {
  if (!k.prf) return null
  try {
    return Buffer.from(safeStorage.decryptString(Buffer.from(k.prf, 'base64')), 'base64')
  } catch {
    return null
  }
}

function doGet(r: Req, k: Passkey): Result {
  const o = r.get!
  const authData = Buffer.concat([sha256(r.rpId), Buffer.from([flags(false)]), u32(0)])
  const cd = clientData('webauthn.get', o.challenge, r)
  const sig = sign(k, Buffer.concat([authData, sha256(cd)]))
  if (!sig) return fail('NotAllowedError', 'Ключ не расшифровался — он создан под другой учётной записью Windows.')
  // Записываем largeBlob ТОЛЬКО после успешной подписи; поддерживаем и 0-байтовую запись (o.largeBlobWrite !== undefined).
  if (o.largeBlobWrite !== undefined) {
    k.blob = b64u(o.largeBlobWrite)
    k.t = Math.max(Date.now(), k.t + 1)
    k.used = Date.now()
    persist()
  } else {
    k.used = Date.now()
    file.write(data, 1000)
  }
  const ext: Record<string, unknown> = {}
  const secret = prfSecretOf(k)
  const evaluation = o.prfByCredential?.[k.credId] ?? o.prfEval
  if (evaluation) ext.prf = secret ? { results: prfResults(secret, evaluation) } : {}
  if (o.largeBlobRead) ext.largeBlob = { blob: k.blob ?? null }
  if (o.largeBlobWrite !== undefined) ext.largeBlob = { written: true }
  return {
    ok: true,
    cred: {
      id: k.credId,
      rawId: k.credId,
      authenticatorAttachment: 'platform',
      response: {
        clientDataJSON: b64u(cd),
        authenticatorData: b64u(authData),
        signature: b64u(sig),
        userHandle: k.userHandle
      },
      clientExtensionResults: ext
    }
  }
}

/** Ответ пользователя в окне Masaki. other — отдать запрос встроенному WebAuthn (ключ безопасности). */
export function answer(promptId: string, action: 'ok' | 'cancel' | 'other', recordId?: string, pin?: string): void {
  const r = reqs.get(String(promptId))
  if (!r || r.conditional) return
  if (r.frame && (r.frame.detached || r.frame.origin !== r.origin)) return finish(r, notAllowed())
  if (action === 'cancel') return finish(r, notAllowed())
  if (action === 'other') return finish(r, { fallback: true })
  if (r.prompt?.kind === 'exists') return finish(r, fail('InvalidStateError', 'Ключ доступа для этого аккаунта уже есть.'))
  if (r.prompt?.kind === 'none') return finish(r, notAllowed())

  const proceed = (): void => {
    if (!reqs.has(r.key)) return
    if (r.wc.isDestroyed() || (r.frame && (r.frame.detached || r.frame.origin !== r.origin))) return finish(r, notAllowed())
    if (r.kind === 'create') {
      // RSA-ключ создаётся до секунды — асинхронно. Ответ нужен ровно один, поэтому снимаем запрос со
      // учёта (навигация и новый запрос его больше не тронут) и доставляем результат, когда готов.
      reqs.delete(r.key)
      clearTimeout(r.timer)
      if (r.prompt) hooks.ui('passkey-prompt-close', r.prompt.id)
      void doCreate(r).then((res) => r.done(res), (e) => r.done(fail('UnknownError', String((e as Error)?.message ?? e))))
      return
    }
    const k = r.candidates.find((x) => x.id === recordId && !x.deleted)
    // Ключ могли удалить, пока окно висело (например, пришло удаление с другого устройства) — не молчать:
    // иначе страница ждала бы до таймаута, а кнопка «Войти» выглядела бы мёртвой.
    if (k) finish(r, doGet(r, k))
    else finish(r, notAllowed())
  }

  if (data.pin) {
    void verifyPin(pin).then((res) => {
      if (!reqs.has(r.key)) return
      if (!res.ok) {
        // Окно остаётся: интерфейс покажет «неверный PIN», можно попробовать снова.
        hooks.ui('passkey-pin-wrong', r.prompt?.id)
        return
      }
      proceed()
    })
    return
  }
  proceed()
}

/**
 * Signal API: сервер удалён ключ, перечислил действующие или уточнил имя пользователя — приводим
 * записи к тому же виду, чтобы список у поля и окно входа не предлагали удалённый на сайте ключ.
 */
function signal(origin: string, msg: Record<string, unknown>): Result {
  const host = hostOf(origin)
  if (!host) return fail('SecurityError', 'Ключи доступа работают только на защищённых сайтах.')
  const rpId = (str(msg.rpId, 253) || host).toLowerCase()
  if (!rpAllowed(rpId, host)) return fail('SecurityError', `Сайт ${host} не может работать с ключами для ${rpId}.`)
  const kind = str(msg.kind, 32)
  const now = Date.now()
  let dirty = false
  const markDeleted = (k: Passkey): void => {
    Object.assign(k, { deleted: true, key: '', prf: undefined, blob: undefined, userName: '', displayName: '', t: now })
    dirty = true
  }
  if (kind === 'unknown') {
    const credId = unb64u(msg.credentialId, 1023)
    if (!credId) return fail('TypeError', 'Нужен credentialId.')
    for (const k of live()) if (k.rpId === rpId && k.credId === b64u(credId)) markDeleted(k)
  } else if (kind === 'all') {
    const userHandle = str(msg.userId, 512)
    if (!Array.isArray(msg.allAcceptedCredentialIds)) return fail('TypeError', 'Неверный список ключей.')
    const accepted = msg.allAcceptedCredentialIds.map((id) => unb64u(id, 1023))
    if (accepted.some((id) => !id)) return fail('TypeError', 'Неверный список ключей.')
    const keep = new Set(accepted.map((id) => b64u(id!)))
    for (const k of live()) if (k.rpId === rpId && k.userHandle === userHandle && !keep.has(k.credId)) markDeleted(k)
  } else if (kind === 'user') {
    const userHandle = str(msg.userId, 512)
    const nextName = str(msg.name, 200)
    const nextDisplay = str(msg.displayName, 200)
    for (const k of live()) {
      if (k.rpId === rpId && k.userHandle === userHandle && (k.userName !== nextName || k.displayName !== nextDisplay)) {
        Object.assign(k, { userName: nextName, displayName: nextDisplay, t: now })
        dirty = true
      }
    }
  } else return fail('TypeError', 'Неизвестный вид сигнала.')
  if (dirty) persist()
  return { ok: true, cred: null }
}

/** Окна, которые уже ждут ответа: интерфейс перечитывает их при своей загрузке. */
export function prompts(): PasskeyPrompt[] {
  return [...reqs.values()].map((r) => r.prompt).filter((p): p is PasskeyPrompt => !!p)
}

/** Ключи для списка автозаполнения — если страница ждёт вход по ключу (mediation: conditional). */
export function conditionalItems(wc: WebContents, frame?: Electron.WebFrameMain): AutofillItem[] {
  const r = [...reqs.values()].find((x) => x.wc === wc && x.conditional && (!frame || x.frame === frame))
  if (!r) return []
  return r.candidates.filter((k) => !k.deleted).map((k) => ({ id: k.id, username: k.userName || k.displayName, host: r.rpId, passkey: true }))
}

/** Выбор ключа в списке автозаполнения у поля входа. */
export function useConditional(wc: WebContents, recordId: string): void {
  const r = [...reqs.values()].find((x) => x.wc === wc && x.conditional)
  const k = r?.candidates.find((x) => x.id === recordId && !x.deleted)
  if (!r || !k) return
  if (r.wc.isDestroyed() || (r.frame && (r.frame.detached || r.frame.origin !== r.origin))) {
    finish(r, notAllowed())
    return
  }
  if (data.pin) {
    r.conditional = false
    r.pinRequired = true
    r.candidates = [k]
    r.prompt = { id: r.key, wcId: wc.id, kind: 'get', rpId: r.rpId, accounts: [account(k)], synced: hooks.backedUp(), pinRequired: true }
    hooks.ui('passkey-prompt', r.prompt)
    return
  }
  finish(r, doGet(r, k))
  safeFrameSend(wc, r.frame, 'pk:used')
}

// ---------- Менеджер ----------

export function list(): PasskeyItem[] {
  return live()
    .map((k) => ({ id: k.id, rpId: k.rpId, userName: k.userName, displayName: k.displayName, created: k.created, used: k.used }))
    .sort((a, b) => a.rpId.localeCompare(b.rpId) || a.userName.localeCompare(b.userName))
}

export function remove(id: string): void {
  const k = data.keys.find((x) => x.id === id)
  if (!k || k.deleted) return
  Object.assign(k, { deleted: true, key: '', prf: undefined, blob: undefined, userName: '', displayName: '', t: Date.now() })
  persist()
}

// ---------- Для синхронизации ----------

/** Ключ для сейфа синхронизации: закрытый ключ открытым текстом, шифрует его уже ключ пользователя. */
export interface PlainPasskey {
  kind: 'passkey'
  id: string
  t: number
  deleted?: boolean
  rpId: string
  credId: string
  userHandle: string
  userName: string
  displayName: string
  alg: number
  /** Закрытый ключ PKCS#8 DER, base64url. */
  key: string
  /** Секрет PRF (base64url) — в сейфе шифруется ключом пользователя. */
  prf?: string
  /** Большой блоб сайта (base64url). */
  blob?: string
  created: number
}

export const isPlainPasskey = (x: object): x is PlainPasskey => (x as { kind?: unknown }).kind === 'passkey'

export function syncExport(): PlainPasskey[] {
  const out: PlainPasskey[] = []
  for (const k of data.keys) {
    let key = ''
    if (!k.deleted) {
      try {
        key = Buffer.from(safeStorage.decryptString(Buffer.from(k.key, 'base64')), 'base64').toString('base64url')
      } catch {
        // Сбой DPAPI на живом ключе: пропускаем его, чтобы не перезаписать рабочий ключ на других устройствах пустым!
        continue
      }
      if (!key) continue
    }
    out.push({
      kind: 'passkey',
      id: k.id,
      t: k.t,
      deleted: k.deleted,
      rpId: k.rpId,
      credId: k.credId,
      userHandle: k.userHandle,
      userName: k.deleted ? '' : k.userName,
      displayName: k.deleted ? '' : k.displayName,
      alg: k.alg,
      key,
      prf: k.prf && !k.deleted ? prfSecretOf(k)?.toString('base64url') ?? '' : '',
      blob: k.deleted ? undefined : k.blob,
      created: k.created
    })
  }
  return out
}

export function syncApply(items: PlainPasskey[]): void {
  let changed = false
  for (const r of items) {
    const k = data.keys.find((x) => x.id === r.id)
    if (k && k.t >= r.t) continue
    if (!r.deleted && (typeof r.key !== 'string' || !r.key || !SUPPORTED.includes(r.alg) || typeof r.rpId !== 'string')) continue
    const next: Passkey = {
      id: r.id,
      rpId: r.rpId,
      credId: r.credId,
      userHandle: r.userHandle,
      userName: r.deleted ? '' : r.userName,
      displayName: r.deleted ? '' : r.displayName,
      alg: r.alg,
      key: r.deleted ? '' : safeStorage.encryptString(Buffer.from(r.key, 'base64url').toString('base64')).toString('base64'),
      prf: r.deleted || !r.prf ? undefined : safeStorage.encryptString(Buffer.from(r.prf, 'base64url').toString('base64')).toString('base64'),
      blob: r.deleted ? undefined : r.blob,
      created: r.created || r.t,
      used: k?.used ?? 0,
      t: r.t,
      deleted: r.deleted || undefined
    }
    if (k) Object.assign(k, next)
    else data.keys.push(next)
    changed = true
  }
  if (!changed) return
  file.write(data, 200)
  hooks.ui('passkeys-changed')
}
