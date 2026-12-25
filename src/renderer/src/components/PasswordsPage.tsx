import { memo, useEffect, useMemo, useState } from 'react'
import type { AddressItem, CardItem, PasskeyItem, PasswordAudit, PasswordImportResult, PasswordItem } from '../../../shared/types'
import { settingsDataCache } from '../lib/settingsCache'
import { useStore } from '../store'
import { Icon } from './Icon'
import { Fav } from './parts'
import { passwordsWord, plural } from './PasswordUi'

const passkeysWord = (n: number): string => `${n} ${plural(n, ['ключ доступа', 'ключа доступа', 'ключей доступа'])}`

const GOOGLE_EXPORT = 'https://passwords.google.com/options'

function importText(r: PasswordImportResult | null): string | null {
  if (!r) return null
  if (r.error && !r.added && !r.updated) return r.error
  const parts = [`добавлено ${r.added}`]
  if (r.updated) parts.push(`обновлено ${r.updated}`)
  if (r.skipped) parts.push(`пропущено ${r.skipped}`)
  return 'Готово: ' + parts.join(', ') + '. ' + (r.error ?? 'Файл удалён.')
}

/** Как перенести пароли из Google: экспорт CSV, который Masaki заберёт сам. */
function GoogleHowTo({ open }: { open?: boolean }): React.JSX.Element {
  return (
    <details className="sy-how" open={open}>
      <summary>Перенести пароли из Google</summary>
      <ol>
        <li>
          Откройте{' '}
          <button className="sy-link" onClick={() => useStore.getState().newTab(GOOGLE_EXPORT)}>
            Google Password Manager → Настройки
          </button>{' '}
          (вы уже вошли в Google в Masaki).
        </li>
        <li>«Экспорт паролей» → «Экспорт» и подтвердите вход — файл скачается в Masaki.</li>
        <li>Masaki предложит перенести пароли и удалит файл с открытыми паролями.</li>
      </ol>
      <p className="hint pw-note">
        Passkey Google не экспортирует. Пароли, сохранённые потом на телефоне, сами сюда не придут — повторите экспорт.
      </p>
    </details>
  )
}

function Editor({ item, onDone }: { item?: PasswordItem; onDone: () => void }): React.JSX.Element {
  const [url, setUrl] = useState(item?.origin ?? '')
  const [username, setUsername] = useState(item?.username ?? '')
  const [password, setPassword] = useState('')
  const [note, setNote] = useState(item?.note ?? '')
  const [show, setShow] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const save = (): void => {
    void window.masaki.passwords.save({ id: item?.id, url, username, password: password || undefined, note }).then((r) => {
      if (r.ok) onDone()
      else setErr(r.error ?? 'Не получилось')
    })
  }
  return (
    <div className="pw-edit">
      <div className="pw-edit-row">
        <input placeholder="Сайт, например github.com" value={url} onChange={(e) => setUrl(e.target.value)} aria-label="Сайт" spellCheck={false} />
        <input placeholder="Логин" value={username} onChange={(e) => setUsername(e.target.value)} aria-label="Логин" spellCheck={false} />
      </div>
      <div className="pw-edit-row">
        <span className="pw-pass">
          <input
            type={show ? 'text' : 'password'}
            placeholder={item ? 'Новый пароль (пусто — не менять)' : 'Пароль'}
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            aria-label="Пароль"
            spellCheck={false}
            autoComplete="new-password"
          />
          <button className="ib" aria-label={show ? 'Скрыть пароль' : 'Показать пароль'} onClick={() => setShow(!show)}>
            <Icon name={show ? 'visibilityOff' : 'visibility'} />
          </button>
          {/* Генератор, как у Chrome при регистрации: 16 знаков, похожие 0O1lI исключены. */}
          <button
            className="ib"
            aria-label="Сгенерировать пароль"
            title="Сгенерировать пароль"
            onClick={() => void window.masaki.passwords.generate().then((p) => (setPassword(p), setShow(true)))}
          >
            <Icon name="sync" />
          </button>
        </span>
        <input placeholder="Заметка" value={note} onChange={(e) => setNote(e.target.value)} aria-label="Заметка" />
      </div>
      {err && <p className="err-text">{err}</p>}
      <div className="pw-edit-acts">
        <button className="perm-btn ghost" onClick={onDone}>
          Отмена
        </button>
        <button className="perm-btn primary" disabled={!url.trim() || (!item && !password)} onClick={save}>
          Сохранить
        </button>
      </div>
    </div>
  )
}

function Row({ it, editing, onEdit }: { it: PasswordItem; editing: boolean; onEdit: (id: string | null) => void }): React.JSX.Element {
  const [shown, setShown] = useState<string | null>(null)
  const [copied, setCopied] = useState(false)
  const [confirm, setConfirm] = useState(false)
  useEffect(() => {
    if (!copied) return
    const t = window.setTimeout(() => setCopied(false), 1500)
    return () => window.clearTimeout(t)
  }, [copied])
  // Показанный пароль сам прячется через 30 с или при переключении окна.
  useEffect(() => {
    if (shown === null) return
    const hide = (): void => setShown(null)
    const onVis = (): void => {
      if (document.hidden) hide()
    }
    const t = window.setTimeout(hide, 30_000)
    window.addEventListener('blur', hide)
    document.addEventListener('visibilitychange', onVis)
    return () => {
      window.clearTimeout(t)
      window.removeEventListener('blur', hide)
      document.removeEventListener('visibilitychange', onVis)
    }
  }, [shown !== null])
  if (editing) return <Editor item={it} onDone={() => onEdit(null)} />
  return (
    <div className="pw-row">
      <Fav url={it.origin} title={it.host} />
      <span className="pw-t">
        <b>{it.host}</b>
        <small>{it.username || 'без логина'}</small>
      </span>
      <span className={'pw-dots' + (shown !== null ? ' on' : '')}>{shown ?? '••••••••••'}</span>
      {confirm ? (
        <>
          <button className="perm-btn ghost" onClick={() => setConfirm(false)}>
            Нет
          </button>
          <button className="perm-btn sy-danger" onClick={() => void window.masaki.passwords.remove(it.id)}>
            Удалить
          </button>
        </>
      ) : (
        <>
          <button
            className="ib"
            aria-label={shown !== null ? 'Скрыть пароль' : 'Показать пароль'}
            title={shown !== null ? 'Скрыть' : 'Показать'}
            onClick={() => (shown !== null ? setShown(null) : void window.masaki.passwords.reveal(it.id).then(setShown))}
          >
            <Icon name={shown !== null ? 'visibilityOff' : 'visibility'} />
          </button>
          <button
            className={'ib' + (copied ? ' on' : '')}
            aria-label="Скопировать пароль"
            title={copied ? 'Скопировано — через минуту уберётся из буфера' : 'Скопировать'}
            onClick={() =>
              void window.masaki.passwords.copy(it.id).then((ok) => {
                setCopied(ok)
                // Сам пароль на плашке не показываем — только чей он.
                if (ok) useStore.getState().showCopied({ title: 'Пароль скопирован', note: `${it.username || it.host} · уберётся из буфера через минуту` })
              })
            }
          >
            <Icon name={copied ? 'check' : 'copy'} />
          </button>
          <button className="ib" aria-label="Изменить" title="Изменить" onClick={() => onEdit(it.id)}>
            <Icon name="edit" />
          </button>
          <button className="ib" aria-label="Удалить" title="Удалить" onClick={() => setConfirm(true)}>
            <Icon name="delete" />
          </button>
        </>
      )}
    </div>
  )
}

function PasskeyRow({ it }: { it: PasskeyItem }): React.JSX.Element {
  const [confirm, setConfirm] = useState(false)
  const name = it.displayName || it.userName || 'без имени'
  const date = new Date(it.created).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric' })
  return (
    <div className="pw-row">
      <Fav url={'https://' + it.rpId} title={it.rpId} />
      <span className="pw-t">
        <b>{it.rpId}</b>
        <small>
          {name}
          {it.userName && it.userName !== name ? ` · ${it.userName}` : ''}
        </small>
      </span>
      <span className="pw-dots pk-date">создан {date}</span>
      {confirm ? (
        <>
          <button className="perm-btn ghost" onClick={() => setConfirm(false)}>
            Нет
          </button>
          <button className="perm-btn sy-danger" onClick={() => void window.masaki.passkeys.remove(it.id)}>
            Удалить
          </button>
        </>
      ) : (
        <button
          className="ib"
          aria-label={`Удалить ключ доступа для ${it.rpId}`}
          title="Удалить ключ. На сайте он останется в списке — уберите его и там"
          onClick={() => setConfirm(true)}
        >
          <Icon name="delete" />
        </button>
      )}
    </div>
  )
}

/** Раздел «Проверка паролей»: слабые, повторённые на разных сайтах и старые. */
function AuditSection({ rev }: { rev: number }): React.JSX.Element {
  const [report, setReport] = useState<PasswordAudit | null>(null)
  const [open, setOpen] = useState(false)
  useEffect(() => {
    if (open) void window.masaki.passwords.audit().then(setReport)
  }, [open, rev])
  const total = report ? report.weak.length + report.reused.length + report.old.length : 0
  const group = (title: string, hint: string, list: typeof report extends null ? never : NonNullable<typeof report>['weak']) =>
    list.length > 0 && (
      <div className="pw-audit-group">
        <b>{title}</b>
        {list.map((it) => (
          <div key={it.id + title} className="pw-audit-row lift">
            <Fav url={'https://' + it.host} title={it.host} />
            <span className="pw-t">
              <b>{it.host}</b>
              <small>{it.username || 'без логина'}</small>
            </span>
            <small className="pw-audit-why">{hint}</small>
          </div>
        ))}
      </div>
    )
  return (
    <section>
      <h2>Проверка паролей</h2>
      <p className="hint">
        {report
          ? total === 0
            ? 'Слабых, повторённых и старых паролей не нашлось.'
            : `Замечаний: ${total}.`
          : 'Проверяет сейф: короткие пароли без цифр, один и тот же пароль на разных сайтах и те, что не менялись больше года.'}
      </p>
      <button className="tonal" onClick={() => setOpen(!open)}>
        <Icon name={open ? 'close' : 'check'} />
        {open ? 'Скрыть' : 'Проверить'}
      </button>
      {report && open && (
        <div className="pw-audit">
          {group('Слабые', 'короче 10 знаков или без цифр', report.weak)}
          {group('Повторённые', 'тот же пароль стоит на другом сайте', report.reused)}
          {group('Старые', 'не менялись больше года', report.old)}
        </div>
      )}
    </section>
  )
}

/** Форма адреса: однострочная сетка, всё необязательно, кроме чего-то одного заполненного. */
function AddressEditor({ item, onDone }: { item?: AddressItem; onDone: () => void }): React.JSX.Element {
  const [f, setF] = useState<Record<string, string>>({
    name: item?.name ?? '',
    organization: item?.organization ?? '',
    street: item?.street ?? '',
    city: item?.city ?? '',
    state: item?.state ?? '',
    zip: item?.zip ?? '',
    country: item?.country ?? '',
    phone: item?.phone ?? '',
    email: item?.email ?? ''
  })
  const [err, setErr] = useState<string | null>(null)
  const set = (k: string) => (e: React.ChangeEvent<HTMLInputElement>) => setF({ ...f, [k]: e.target.value })
  const save = (): void => {
    void window.masaki.autofill.saveAddress({ id: item?.id, ...f }).then((r) => {
      if (r.ok) onDone()
      else setErr(r.error ?? 'Не получилось')
    })
  }
  const field = (k: string, label: string) => (
    <input placeholder={label} value={f[k]} onChange={set(k)} aria-label={label} spellCheck={false} />
  )
  return (
    <div className="pw-edit">
      <div className="pw-edit-row">{field('name', 'Имя и фамилия')}{field('organization', 'Организация')}</div>
      <div className="pw-edit-row"><textarea value={f.street} onChange={(e) => setF({ ...f, street: e.target.value })} placeholder="Улица, дом, квартира" aria-label="Улица, дом, квартира" rows={2} /></div>
      <div className="pw-edit-row">{field('city', 'Город')}{field('state', 'Регион')}{field('zip', 'Индекс')}</div>
      <div className="pw-edit-row">{field('country', 'Страна')}{field('phone', 'Телефон')}{field('email', 'Почта')}</div>
      {err && <p className="err-text">{err}</p>}
      <div className="pw-edit-acts">
        <button className="perm-btn ghost" onClick={onDone}>Отмена</button>
        <button className="perm-btn primary" onClick={save}>Сохранить</button>
      </div>
    </div>
  )
}

/** Форма карты: номер проверяется Луном, хранится зашифрованным Windows, в списке — последние 4 цифры. */
function CardEditor({ item, onDone }: { item?: CardItem; onDone: () => void }): React.JSX.Element {
  const [holder, setHolder] = useState(item?.holder ?? '')
  const [number, setNumber] = useState('')
  const [exp, setExp] = useState(item?.expMonth ? `${String(item.expMonth).padStart(2, '0')}/${String(item.expYear).slice(-2)}` : '')
  const [nick, setNick] = useState(item?.nick ?? '')
  const [err, setErr] = useState<string | null>(null)
  const save = (): void => {
    void window.masaki.autofill.saveCard({ id: item?.id, holder, number, exp, nick }).then((r) => {
      if (r.ok) onDone()
      else setErr(r.error ?? 'Не получилось')
    })
  }
  return (
    <div className="pw-edit">
      <div className="pw-edit-row">
        <span className="pw-pass">
          <input
            placeholder={item ? `Новый номер (•••• ${item.last4})` : 'Номер карты'}
            value={number}
            onChange={(e) => setNumber(e.target.value)}
            aria-label="Номер карты"
            inputMode="numeric"
            spellCheck={false}
            autoComplete="off"
          />
        </span>
        <input placeholder="Имя держателя" value={holder} onChange={(e) => setHolder(e.target.value)} aria-label="Имя держателя" spellCheck={false} />
      </div>
      <div className="pw-edit-row">
        <input placeholder="Срок ММ/ГГ" value={exp} onChange={(e) => setExp(e.target.value)} aria-label="Срок действия" inputMode="numeric" spellCheck={false} />
        <input placeholder="Название (например, «Личная»)" value={nick} onChange={(e) => setNick(e.target.value)} aria-label="Название карты" />
      </div>
      {err && <p className="err-text">{err}</p>}
      <div className="pw-edit-acts">
        <button className="perm-btn ghost" onClick={onDone}>Отмена</button>
        <button className="perm-btn primary" disabled={!item && !holder.trim() && !number.trim()} onClick={save}>Сохранить</button>
      </div>
    </div>
  )
}

/** Разделы «Адреса» и «Карты»: списки с правкой, подстановка у полей форм на сайтах. */
function AutofillSection(): React.JSX.Element {
  const rev = useStore((s) => s.pwRev)
  const [addresses, setAddresses] = useState<AddressItem[]>([])
  const [cards, setCards] = useState<CardItem[]>([])
  const [editing, setEditing] = useState<string | null>(null) // 'new-address' | 'new-card' | id
  useEffect(() => {
    void window.masaki.autofill.addresses().then(setAddresses)
    void window.masaki.autofill.cards().then(setCards)
  }, [rev])
  return (
    <section>
      <h2>Адреса и карты</h2>
      <p className="hint">
        Подставляются у полей форм: адрес — в поля имени, телефона, улицы и индекса; карта — в поля оплаты.
        Номер карты хранится зашифрованным Windows и заполняет форму только по вашему выбору.
      </p>
      <div className="pw-bar-tools">
        <button className="tonal" onClick={() => setEditing(editing === 'new-address' ? null : 'new-address')}>
          <Icon name="add" /> Адрес
        </button>
        <button className="tonal" onClick={() => setEditing(editing === 'new-card' ? null : 'new-card')}>
          <Icon name="add" /> Карта
        </button>
      </div>
      {editing === 'new-address' && <AddressEditor onDone={() => setEditing(null)} />}
      {editing === 'new-card' && <CardEditor onDone={() => setEditing(null)} />}
      <div className="pw-list">
        {addresses.map((a) =>
          editing === a.id ? (
            <AddressEditor key={a.id} item={a} onDone={() => setEditing(null)} />
          ) : (
            <div key={a.id} className="pw-row">
              <Fav url="about:blank" title="Адрес" />
              <span className="pw-t">
                <b>{a.name || 'Адрес'}</b>
                <small>{[a.summary, a.phone, a.email].filter(Boolean).join(' · ')}</small>
              </span>
              <button className="ib" aria-label="Изменить адрес" title="Изменить" onClick={() => setEditing(a.id)}>
                <Icon name="edit" />
              </button>
              <button className="ib" aria-label="Удалить адрес" title="Удалить" onClick={() => window.masaki.autofill.remove('address', a.id)}>
                <Icon name="delete" />
              </button>
            </div>
          )
        )}
        {cards.map((c) =>
          editing === c.id ? (
            <CardEditor key={c.id} item={c} onDone={() => setEditing(null)} />
          ) : (
            <div key={c.id} className="pw-row">
              <Fav url="about:blank" title="Карта" />
              <span className="pw-t">
                <b>{c.nick || c.holder || 'Карта'}</b>
                <small>
                  •••• {c.last4}
                  {c.expMonth ? ` · ${String(c.expMonth).padStart(2, '0')}/${String(c.expYear).slice(-2)}` : ''}
                  {c.holder ? ` · ${c.holder}` : ''}
                </small>
              </span>
              <button className="ib" aria-label="Изменить карту" title="Изменить" onClick={() => setEditing(c.id)}>
                <Icon name="edit" />
              </button>
              <button className="ib" aria-label="Удалить карту" title="Удалить" onClick={() => window.masaki.autofill.remove('card', c.id)}>
                <Icon name="delete" />
              </button>
            </div>
          )
        )}
        {!addresses.length && !cards.length && <p className="hint">Пока ничего нет — добавьте адрес или карту.</p>}
      </div>
    </section>
  )
}

/** Строка «PIN-код» в разделе ключей: окно подтверждения спрашивает его, если задан. */
function PinRow(): React.JSX.Element {
  const [set, setSet] = useState<boolean | null>(null)
  const [mode, setMode] = useState<'idle' | 'edit' | 'remove'>('idle')
  const [cur, setCur] = useState('')
  const [a, setA] = useState('')
  const [b, setB] = useState('')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  useEffect(() => {
    void window.masaki.passkeys.pinSet().then(setSet)
  }, [])
  if (set === null) return <p className="hint">…</p>
  const close = (): void => {
    setMode('idle')
    setCur('')
    setA('')
    setB('')
    setErr(null)
  }
  const save = (): void => {
    if (set && !cur) return setErr('Введите текущий PIN')
    if (a !== b) return setErr('PIN не совпал')
    setBusy(true)
    void window.masaki.passkeys
      .setPin(a, set ? cur : undefined)
      .then((r) => {
        if (r.ok) {
          setSet(!!a)
          close()
        } else setErr(r.error ?? 'Не получилось')
      })
      .finally(() => setBusy(false))
  }
  const removePin = (): void => {
    if (!cur) return setErr('Введите текущий PIN')
    setBusy(true)
    void window.masaki.passkeys
      .setPin(null, cur)
      .then((r) => {
        if (r.ok) {
          setSet(false)
          close()
        } else setErr(r.error ?? 'Не получилось убрать PIN')
      })
      .finally(() => setBusy(false))
  }
  return (
    <div className="pw-row">
      <span className="fav fv4">
        <Icon name="lock" />
      </span>
      <span className="pw-t">
        <b>PIN-код ключей</b>
        <small>{set ? 'Перед каждым подтверждением окно спросит PIN' : 'Дополнительное подтверждение перед созданием и входом по ключу'}</small>
        {mode === 'idle' && err && <small className="err-text">{err}</small>}
      </span>
      {mode === 'edit' ? (
        <span className="pw-pin-edit">
          {set && (
            <input
              type="password"
              placeholder="Текущий PIN"
              value={cur}
              inputMode="numeric"
              autoComplete="current-password"
              aria-label="Текущий PIN"
              onChange={(e) => (setCur(e.target.value), setErr(null))}
            />
          )}
          <input type="password" placeholder="Новый PIN" value={a} inputMode="numeric" autoComplete="new-password" aria-label="Новый PIN" onChange={(e) => (setA(e.target.value), setErr(null))} />
          <input type="password" placeholder="Ещё раз" value={b} inputMode="numeric" autoComplete="new-password" aria-label="Повторите PIN" onChange={(e) => (setB(e.target.value), setErr(null))} onKeyDown={(e) => e.key === 'Enter' && save()} />
          {err && <small className="err-text">{err}</small>}
          <button className="perm-btn primary" disabled={busy || a.length < 4 || a !== b || (set && !cur)} onClick={save}>
            {set ? 'Сменить' : 'Задать'}
          </button>
          <button className="perm-btn ghost" onClick={close}>
            Отмена
          </button>
        </span>
      ) : mode === 'remove' ? (
        <span className="pw-pin-edit">
          <input
            type="password"
            placeholder="Текущий PIN"
            value={cur}
            inputMode="numeric"
            autoComplete="current-password"
            aria-label="Текущий PIN"
            autoFocus
            onChange={(e) => (setCur(e.target.value), setErr(null))}
            onKeyDown={(e) => e.key === 'Enter' && removePin()}
          />
          {err && <small className="err-text">{err}</small>}
          <button className="perm-btn sy-danger" disabled={busy || !cur} onClick={removePin}>
            Убрать PIN
          </button>
          <button className="perm-btn ghost" onClick={close}>
            Отмена
          </button>
        </span>
      ) : (
        <>
          <button className="ib" aria-label={set ? 'Сменить PIN' : 'Задать PIN'} title={set ? 'Сменить PIN' : 'Задать PIN'} onClick={() => (setErr(null), setCur(''), setA(''), setB(''), setMode('edit'))}>
            <Icon name="edit" />
          </button>
          {set && (
            <button
              className="ib"
              aria-label="Убрать PIN"
              title="Убрать PIN — подтверждение останется, но без кода"
              onClick={() => (setErr(null), setCur(''), setMode('remove'))}
            >
              <Icon name="delete" />
            </button>
          )}
        </>
      )}
    </div>
  )
}

/** masaki://passwords — менеджер паролей. */
export function PasswordsPage(): React.JSX.Element {
  const rev = useStore((s) => s.pwRev)
  const sync = useStore((s) => s.sync)
  const [items, setItems] = useState<PasswordItem[] | null>(null)
  const [keys, setKeys] = useState<PasskeyItem[]>([])
  const [never, setNever] = useState<string[]>([])
  const [q, setQ] = useState('')
  const [editing, setEditing] = useState<string | null>(null)
  const [msg, setMsg] = useState<string | null>(null)

  useEffect(() => {
    void window.masaki.passwords.list().then(setItems)
    void window.masaki.passkeys.list().then(setKeys)
    void window.masaki.passwords.never().then(setNever)
  }, [rev])

  const shown = useMemo(() => {
    const low = q.trim().toLowerCase()
    if (!items || !low) return items ?? []
    return items.filter((i) => i.host.toLowerCase().includes(low) || i.username.toLowerCase().includes(low) || i.note.toLowerCase().includes(low))
  }, [items, q])
  const shownKeys = useMemo(() => {
    const low = q.trim().toLowerCase()
    if (!low) return keys
    return keys.filter((k) => k.rpId.includes(low) || k.userName.toLowerCase().includes(low) || k.displayName.toLowerCase().includes(low))
  }, [keys, q])

  const synced = sync?.account && sync.vault === 'ready'
  return (
    <div className="settings pw-page">
      <div className="set-inner">
        <h1>Пароли</h1>
        <section>
          <p className="hint">
            {items ? passwordsWord(items.length) : '…'} · хранятся на этом компьютере зашифрованными Windows
            {synced ? ' и синхронизируются через Google Диск под вашим ключом.' : '.'}
          </p>
          <div className="pw-bar-tools">
            <span className="pw-search">
              <Icon name="search" />
              <input placeholder="Поиск по сайту или логину" value={q} onChange={(e) => setQ(e.target.value)} aria-label="Поиск паролей" />
            </span>
            <button className="tonal" onClick={() => setEditing('new')}>
              <Icon name="add" />
              Добавить
            </button>
            <button className="tonal" onClick={() => void window.masaki.passwords.importFile().then((r) => setMsg(importText(r)))}>
              <Icon name="download" />
              Импорт CSV…
            </button>
            <button
              className="tonal"
              onClick={() =>
                void window.masaki.passwords.exportCsv().then((r) => {
                  if (r.error) setMsg(r.error)
                  else if (r.count != null) setMsg(`Экспортировано ${r.count} в CSV — в файле пароли открытым текстом.`)
                })
              }
            >
              <Icon name="doc" />
              Экспорт CSV…
            </button>
          </div>
          {msg && <p className="hint ci-done">{msg}</p>}
          {editing === 'new' && <Editor onDone={() => setEditing(null)} />}
          {items && items.length === 0 ? <GoogleHowTo open /> : <GoogleHowTo />}
          {!sync?.account && (
            <p className="hint pw-note">
              Чтобы пароли были и на других компьютерах, включите синхронизацию паролей в{' '}
              <button className="sy-link" onClick={() => useStore.getState().openSettings()}>
                настройках
              </button>
              .
            </p>
          )}
          <div className="pw-list">
            {shown.map((it) => (
              <Row key={it.id} it={it} editing={editing === it.id} onEdit={setEditing} />
            ))}
            {items && items.length > 0 && shown.length === 0 && <p className="hint">Ничего не нашлось.</p>}
          </div>
        </section>
        <AuditSection rev={rev} />
        <AutofillSection />
        <section>
          <h2>Ключи доступа</h2>
          <p className="hint">
            {keys.length ? passkeysWord(keys.length) + '. ' : ''}
            Вход без пароля: сайт предлагает «Создать ключ доступа» (passkey), Masaki создаёт его и потом входит им
            сам — в окне поверх страницы или в списке у поля входа. Закрытый ключ не покидает Masaki
            {synced ? ', а на Диск уходит зашифрованным вашим ключом паролей.' : '.'}
          </p>
          <PinRow />
          {keys.length > 0 && (
            <div className="pw-list">
              {shownKeys.map((k) => (
                <PasskeyRow key={k.id} it={k} />
              ))}
              {shownKeys.length === 0 && <p className="hint">Ничего не нашлось.</p>}
            </div>
          )}
        </section>
        {never.length > 0 && (
          <section>
            <h2>Не предлагать сохранять</h2>
            <div className="sc-edit">
              {never.map((o) => (
                <div key={o} className="sc-item">
                  <span className="sc-item-t">
                    <b>{o.replace(/^https?:\/\/(www\.)?/, '')}</b>
                  </span>
                  <button
                    className="ib"
                    aria-label={`Снова предлагать для ${o}`}
                    title="Снова предлагать сохранять"
                    onClick={() => {
                      window.masaki.passwords.forgetNever(o)
                      setNever(never.filter((x) => x !== o))
                    }}
                  >
                    <Icon name="delete" />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}
      </div>
    </div>
  )
}

/** Раздел «Пароли» в настройках: сколько сохранено и куда идти. */
export const PasswordsSummary = memo(function PasswordsSummary(): React.JSX.Element {
  const rev = useStore((s) => s.pwRev)
  const [count, setCount] = useState<number | null>(() => settingsDataCache.passwordCount)
  const [msg, setMsg] = useState<string | null>(null)
  useEffect(() => {
    void window.masaki.passwords.list().then((l) => {
      settingsDataCache.passwordCount = l.length
      setCount(l.length)
    })
  }, [rev])
  return (
    <>
      <div className="set-row">
        <span>
          {count === null ? 'Пароли' : passwordsWord(count)}
          <small>Masaki подставляет их на сайтах и предлагает сохранить новые. Хранятся зашифрованными Windows.</small>
        </span>
        <button className="tonal" onClick={() => useStore.getState().openPasswords()}>
          <Icon name="key" />
          Открыть пароли
        </button>
        <button className="tonal" onClick={() => void window.masaki.passwords.importFile().then((r) => setMsg(importText(r)))}>
          <Icon name="download" />
          Импорт CSV…
        </button>
      </div>
      {msg && <p className="hint ci-done">{msg}</p>}
      <GoogleHowTo />
    </>
  )
})
