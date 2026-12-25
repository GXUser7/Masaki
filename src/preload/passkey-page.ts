/**
 * Ключи доступа Masaki в мире страницы: подменяет navigator.credentials.create/get для publicKey
 * и отдаёт запрос главному процессу через bridge (функция изолированного мира, её пробрасывает
 * contextBridge). Функция сериализуется (contextBridge.executeInMainWorld), поэтому всё нужное —
 * внутри неё: никаких импортов и ссылок наружу.
 *
 * Двоичные данные через мост идут строками base64url. Ответ превращается в объекты с прототипами
 * PublicKeyCredential и AuthenticatorAttestationResponse / AuthenticatorAssertionResponse —
 * так их принимают и библиотеки сайтов (instanceof, toJSON, getTransports, getPublicKey…).
 */
export function installPasskeys(bridge: (op: string, json: string) => Promise<string>): void {
  const PKC = window.PublicKeyCredential
  const Container = window.CredentialsContainer
  if (!PKC || !Container || !window.isSecureContext) return
  const proto = Container.prototype
  const origCreate = proto.create
  const origGet = proto.get

  const enc = (bs: unknown): string => {
    let u: Uint8Array
    if (bs instanceof ArrayBuffer) u = new Uint8Array(bs)
    else if (ArrayBuffer.isView(bs)) u = new Uint8Array(bs.buffer, bs.byteOffset, bs.byteLength)
    else throw new TypeError("Failed to execute: value is not of type '(ArrayBuffer or ArrayBufferView)'.")
    let s = ''
    for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i])
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  }
  const dec = (s: string): ArrayBuffer => {
    const b = atob(s.replace(/-/g, '+').replace(/_/g, '/'))
    const u = new Uint8Array(b.length)
    for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i)
    return u.buffer
  }
  type Desc = { type?: string; id: unknown; transports?: string[] }
  const descs = (list: unknown): { type?: string; id: string }[] =>
    Array.isArray(list) ? (list as Desc[]).map((d) => ({ type: d.type, id: enc(d.id) })) : []
  // Свойства — записываемые: так их можно заменить, как у настоящего PublicKeyCredential (там это методы и
  // поля прототипа). @github/webauthn-json (browser-ponyfill — на GitHub) делает credential.toJSON = …, и в
  // строгом режиме неизменяемое свойство бросало TypeError — ключ создавался в Masaki, а до сайта не доходил.
  const define = (o: object, props: Record<string, unknown>): void => {
    for (const k of Object.keys(props)) Object.defineProperty(o, k, { value: props[k], enumerable: true, configurable: true, writable: true })
  }

  type Wire = {
    id: string
    rawId: string
    authenticatorAttachment: string
    clientExtensionResults: Record<string, unknown>
    response: Record<string, string | number | string[] | null>
  }
  const build = (create: boolean, c: Wire): PublicKeyCredential => {
    const r = c.response
    const resp = Object.create(create ? AuthenticatorAttestationResponse.prototype : AuthenticatorAssertionResponse.prototype) as object
    define(resp, { clientDataJSON: dec(r.clientDataJSON as string) })
    let json: Record<string, unknown>
    if (create) {
      const authData = dec(r.authenticatorData as string)
      const spki = r.publicKey ? dec(r.publicKey as string) : null
      const transports = (r.transports as string[]).slice()
      define(resp, {
        attestationObject: dec(r.attestationObject as string),
        getTransports: () => transports.slice(),
        getAuthenticatorData: () => authData.slice(0),
        getPublicKey: () => (spki ? spki.slice(0) : null),
        getPublicKeyAlgorithm: () => r.publicKeyAlgorithm
      })
      json = {
        clientDataJSON: r.clientDataJSON,
        attestationObject: r.attestationObject,
        authenticatorData: r.authenticatorData,
        transports,
        publicKey: r.publicKey,
        publicKeyAlgorithm: r.publicKeyAlgorithm
      }
    } else {
      define(resp, {
        authenticatorData: dec(r.authenticatorData as string),
        signature: dec(r.signature as string),
        userHandle: r.userHandle ? dec(r.userHandle as string) : null
      })
      json = { clientDataJSON: r.clientDataJSON, authenticatorData: r.authenticatorData, signature: r.signature, userHandle: r.userHandle ?? undefined }
    }
    const cred = Object.create(PKC.prototype) as PublicKeyCredential
    const ext = c.clientExtensionResults ?? {}
    const extensionResults = (): Record<string, unknown> => {
      const out = JSON.parse(JSON.stringify(ext)) as Record<string, any>
      if (out.prf?.results) {
        out.prf.results.first = dec(out.prf.results.first)
        if (out.prf.results.second) out.prf.results.second = dec(out.prf.results.second)
      }
      if (typeof out.largeBlob?.blob === 'string') out.largeBlob.blob = dec(out.largeBlob.blob)
      return out
    }
    define(cred, {
      id: c.id,
      rawId: dec(c.rawId),
      type: 'public-key',
      authenticatorAttachment: c.authenticatorAttachment,
      response: resp,
      getClientExtensionResults: extensionResults,
      toJSON: () => ({ id: c.id, rawId: c.rawId, type: 'public-key', authenticatorAttachment: c.authenticatorAttachment, clientExtensionResults: ext, response: json })
    })
    return cred
  }

  let seq = 0
  const run = (
    op: 'create' | 'get',
    payload: Record<string, unknown>,
    options: CredentialCreationOptions | CredentialRequestOptions,
    orig: (o: unknown) => Promise<Credential | null>,
    self: CredentialsContainer
  ): Promise<Credential | null> =>
    new Promise((resolve, reject) => {
      const signal = options.signal
      const aborted = (): unknown => signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
      if (signal?.aborted) return reject(aborted())
      const id = ++seq + '-' + Math.random().toString(36).slice(2, 10)
      let done = false
      const onAbort = (): void => {
        if (done) return
        done = true
        void bridge('abort', JSON.stringify({ id })).catch(() => undefined)
        reject(aborted())
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      bridge(op, JSON.stringify({ id, ...payload })).then(
        (text) => {
          if (done) return
          done = true
          signal?.removeEventListener('abort', onAbort)
          try {
            const r = JSON.parse(text) as { ok?: boolean; fallback?: boolean; name?: string; message?: string; cred?: Wire }
            // «Ключ безопасности…» — запрос уходит встроенному WebAuthn как есть.
            if (r.fallback) return resolve(orig.call(self, options))
            if (!r.ok || !r.cred) {
              return reject(r.name === 'TypeError' ? new TypeError(r.message) : new DOMException(r.message ?? '', r.name ?? 'NotAllowedError'))
            }
            resolve(build(op === 'create', r.cred))
          } catch (e) {
            // Бросок внутри fulfilled-ветки отклонил бы лишь внутреннюю цепочку, а внешнее обещание
            // осталось бы висеть навсегда — страница «зависла на входе». Отвечаем отказом.
            reject(new DOMException(String((e as Error)?.message ?? e), 'NotAllowedError'))
          }
        },
        () => {
          if (done) return
          done = true
          reject(new DOMException('The operation either timed out or was not allowed.', 'NotAllowedError'))
        }
      )
    })

  const create = function (this: CredentialsContainer, options?: CredentialCreationOptions): Promise<Credential | null> {
    const pk = options?.publicKey
    if (!options || !pk) return origCreate.call(this, options)
    // «Тихое» создание ключа после входа паролем пока не поддерживаем — внятный NotSupportedError,
    // согласовый с getClientCapabilities (conditionalCreate: false), а не «пользователь отказал».
    if ((options as { mediation?: string }).mediation === 'conditional') {
      return Promise.reject(new DOMException('Silent credential creation is not supported.', 'NotSupportedError'))
    }
    let payload: Record<string, unknown>
    try {
      const sel = pk.authenticatorSelection
      const ext = (pk.extensions ?? {}) as {
        credProps?: boolean
        prf?: true | { eval?: { first?: BufferSource; second?: BufferSource } }
        largeBlob?: { support?: 'required' | 'preferred'; write?: BufferSource }
      }
      payload = {
        publicKey: {
          rp: { id: pk.rp?.id, name: pk.rp?.name },
          user: { id: enc(pk.user?.id), name: pk.user?.name, displayName: pk.user?.displayName },
          challenge: enc(pk.challenge),
          pubKeyCredParams: (pk.pubKeyCredParams ?? []).map((p) => ({ type: p.type, alg: p.alg })),
          timeout: pk.timeout,
          excludeCredentials: descs(pk.excludeCredentials),
          authenticatorSelection: sel
            ? { authenticatorAttachment: sel.authenticatorAttachment, residentKey: sel.residentKey, userVerification: sel.userVerification }
            : undefined,
          attestation: pk.attestation,
          extensions: {
            credProps: !!ext.credProps,
            ...(ext.prf ? { prf: typeof ext.prf === 'object' && ext.prf.eval ? { eval: { first: enc(ext.prf.eval.first), second: ext.prf.eval.second ? enc(ext.prf.eval.second) : undefined } } : {} } : {}),
            ...(ext.largeBlob ? { largeBlob: { support: ext.largeBlob.support, ...(ext.largeBlob.write ? { write: enc(ext.largeBlob.write) } : {}) } } : {})
          }
        }
      }
    } catch (e) {
      return Promise.reject(e)
    }
    return run('create', payload, options, origCreate as (o: unknown) => Promise<Credential | null>, this)
  }

  const get = function (this: CredentialsContainer, options?: CredentialRequestOptions): Promise<Credential | null> {
    const pk = options?.publicKey
    if (!options || !pk) return origGet.call(this, options)
    let payload: Record<string, unknown>
    try {
      const ext = (pk.extensions ?? {}) as {
        prf?: { eval?: { first?: BufferSource; second?: BufferSource }; evalByCredential?: Record<string, { first: BufferSource; second?: BufferSource }> }
        largeBlob?: { read?: boolean; write?: BufferSource }
      }
      payload = {
        mediation: options.mediation,
        publicKey: {
          challenge: enc(pk.challenge),
          timeout: pk.timeout,
          rpId: pk.rpId,
          allowCredentials: descs(pk.allowCredentials),
          userVerification: pk.userVerification,
          extensions: {
            ...(ext.prf ? { prf: {
              ...(ext.prf.eval ? { eval: { first: enc(ext.prf.eval.first), second: ext.prf.eval.second ? enc(ext.prf.eval.second) : undefined } } : {}),
              ...(ext.prf.evalByCredential ? { evalByCredential: Object.fromEntries(Object.entries(ext.prf.evalByCredential).map(([id, e]) => [id, { first: enc(e.first), ...(e.second ? { second: enc(e.second) } : {}) }])) } : {})
            } } : {}),
            ...(ext.largeBlob ? { largeBlob: { read: ext.largeBlob.read, ...(ext.largeBlob.write ? { write: enc(ext.largeBlob.write) } : {}) } } : {})
          }
        }
      }
    } catch (e) {
      return Promise.reject(e)
    }
    return run('get', payload, options, origGet as (o: unknown) => Promise<Credential | null>, this)
  }

  const method = (o: object, name: string, fn: unknown): void => {
    Object.defineProperty(o, name, { value: fn, writable: true, configurable: true, enumerable: false })
  }
  method(proto, 'create', create)
  method(proto, 'get', get)
  // Спрашиваем у главного процесса, доступен ли платформенный аутентификатор (в инкогнито — false).
  const checkPlatformAvailable = (): Promise<boolean> =>
    bridge('signal', JSON.stringify({ kind: 'capabilities' }))
      .then((text) => {
        try {
          const parsed = JSON.parse(text) as { available?: boolean }
          return parsed.available !== false
        } catch {
          return true
        }
      })
      .catch(() => false)
  // Сайты показывают «Создать ключ доступа» и вход по ключу в автозаполнении, только если платформа это умеет.
  method(PKC, 'isUserVerifyingPlatformAuthenticatorAvailable', () => checkPlatformAvailable())
  method(PKC, 'isConditionalMediationAvailable', () => checkPlatformAvailable())
  const caps = (PKC as unknown as { getClientCapabilities?: () => Promise<Record<string, boolean>> }).getClientCapabilities
  if (caps) {
    method(PKC, 'getClientCapabilities', () =>
      Promise.all([caps.call(PKC).catch(() => ({})), checkPlatformAvailable()]).then(([c, available]) => ({
        ...c,
        conditionalCreate: false,
        conditionalGet: available,
        hybridTransport: false,
        passkeyPlatformAuthenticator: available,
        userVerifyingPlatformAuthenticator: available,
        prf: available,
        largeBlob: available,
        'extension:prf': available,
        'extension:largeBlob': available
      }))
    )
  }
  // Signal API принимает строки base64url, в отличие от create/get, и возвращает Promise<void>.
  const encodedId = (v: unknown): string => {
    if (typeof v !== 'string' || !/^[A-Za-z0-9_-]+$/.test(v) || enc(dec(v)) !== v) throw new TypeError('Expected a base64url string.')
    return v
  }
  const signal = async (data: Record<string, unknown>): Promise<void> => {
    if (typeof data.rpId !== 'string' || !data.rpId) throw new TypeError('rpId is required.')
    const r = JSON.parse(await bridge('signal', JSON.stringify(data))) as { ok?: boolean; name?: string; message?: string }
    if (!r.ok) throw r.name === 'TypeError' ? new TypeError(r.message) : new DOMException(r.message, r.name ?? 'SecurityError')
  }
  method(PKC, 'signalUnknownCredential', async (d: { rpId: string; credentialId: string }) => {
    await signal({ kind: 'unknown', rpId: d?.rpId, credentialId: encodedId(d?.credentialId) })
  })
  method(PKC, 'signalAllAcceptedCredentials', async (d: { rpId: string; userId: string; allAcceptedCredentialIds: string[] }) => {
    if (!Array.isArray(d?.allAcceptedCredentialIds)) throw new TypeError('allAcceptedCredentialIds is required.')
    await signal({ kind: 'all', rpId: d.rpId, userId: encodedId(d.userId), allAcceptedCredentialIds: d.allAcceptedCredentialIds.map(encodedId) })
  })
  method(PKC, 'signalCurrentUserDetails', async (d: { rpId: string; userId: string; name: string; displayName: string }) => {
    if (typeof d?.name !== 'string' || typeof d?.displayName !== 'string') throw new TypeError('name and displayName are required.')
    await signal({ kind: 'user', rpId: d.rpId, userId: encodedId(d.userId), name: d.name, displayName: d.displayName })
  })
}
