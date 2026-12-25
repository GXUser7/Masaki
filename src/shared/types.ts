// Типы, общие для главного процесса, preload и интерфейса.

export type Scheme = 'system' | 'light' | 'dark'
/** violet | mint | peach — ручные; wallpaper — из обоев; custom — свой цвет; остальные — готовые по базовому цвету. */
export type PaletteId = string
export type GlassLevel = 's' | 'm' | 'l'
export type BackgroundMode = 'shapes' | 'wallpaper' | 'custom'
export type MemorySaverMode = 'balanced' | 'aggressive' | 'off'
export type PowerMode = 'active' | 'minimized' | 'tray'

export interface MemorySummary {
  totalMb: number
  privateMb: number
  browserMb: number
  gpuMb: number
  uiMb: number
  tabsMb: number
  processes: number
  liveWebviews: number
}

export type ClockStyle =
  | 'flex'
  | 'bubble'
  | 'metro'
  | 'analog'
  | 'serif'
  | 'condensed'
  | 'overlap'
  | 'numerals'
  | 'summary'

export type ClockColor = 'auto' | 'primary' | 'tertiary' | 'neutral'

export interface ClockSettings {
  style: ClockStyle
  color: ClockColor
  size: 'dynamic' | 'small'
  /** Только для «Стандартных»: скруглённые или острые цифры. */
  rounded: boolean
  /** Только для «Стандартных»: толщина 0..100, широкие тонкие ↔ узкие жирные, как ползунок на Pixel. */
  thickness: number
}

export interface Shortcut {
  title: string
  url: string
  /** Форма плитки из библиотеки M3 Expressive (имя из shapes.ts). */
  shape?: string
  /** Цвет фона плитки, '#rrggbb'. Нет поля — «Авто»: цвет берётся из значка сайта. */
  color?: string
  /** Папка закладок (как в Chrome): плитки группируются под заголовком папки. */
  folder?: string
}

/** Запрос сайта на доступ (геопозиция, камера, уведомления…), который показывает интерфейс. */
/** Окно страницы (alert / confirm / prompt): страница ждёт ответа, пока его не дадут в Masaki. */
export interface JsDialog {
  id: string
  wcId: number
  type: 'alert' | 'confirm' | 'prompt'
  message: string
  /** Значение по умолчанию у prompt. */
  value?: string
  /** Чей вопрос: хост у https, иначе со схемой. */
  origin: string
}

export interface PermissionPrompt {
  id: string
  origin: string
  kind: 'location' | 'camera' | 'mic' | 'media' | 'notifications' | 'clipboard' | 'other' | 'external'
  text: string
  wcId?: number
  externalUrl?: string
}

/** Экран или окно для демонстрации (getDisplayMedia). */
export interface DisplaySource {
  /** id из desktopCapturer: «screen:x:y» или «window:x:y». */
  id: string
  name: string
  /** Название монитора, разрешение и отметка основного либо тип окна. */
  detail?: string
  /** Значок приложения — помогает узнать окно с одинаковым заголовком. */
  icon?: string
  /** Снимок-превью, data: PNG. */
  thumb: string
  screen: boolean
}

/** Просмотр демонстрации: что и чей сайт. */
export interface DisplayAsk {
  wcId?: number
  id: string
  origin: string
  audio: boolean
  sources: DisplaySource[]
}

/** Выбор устройства из списка (USB / HID / последовательный порт / Bluetooth). */
export interface DeviceAsk {
  wcId?: number
  id: string
  kind: 'usb' | 'hid' | 'serial' | 'bluetooth'
  label: string
  origin: string
  devices: { id: string; name: string }[]
}

/** Сайт (или прокси) просит логин и пароль (HTTP Basic/Digest/NTLM). */
export interface AuthAsk {
  wcId?: number
  id: string
  host: string
  realm: string
  proxy: boolean
}

/** Запись проверки паролей: слабый, повторённый или давно не менявшийся. */
export interface PasswordAuditItem {
  id: string
  host: string
  username: string
  note: string
  weak?: boolean
  reused?: boolean
  old?: boolean
}

export interface PasswordAudit {
  weak: PasswordAuditItem[]
  reused: PasswordAuditItem[]
  old: PasswordAuditItem[]
}

/** Установленное приложение-сайт: окно без интерфейса Masaki, свой значок в панели задач. */
export interface AppInfo {
  id: string
  url: string
  name: string
  icon?: string
  hasShortcut?: boolean
}

/** Веб-обработчик протокола: сайт открывает ссылки схемы web+… по шаблону с %s. */
export interface WebHandler {
  scheme: string
  /** Шаблон адреса обработчика с %s — туда подставляется ссылка целиком. */
  url: string
  origin: string
  name?: string
  t: number
}

/** Адрес для автозаполнения (список у поля: что подставить одним выбором). */
export interface AddressItem {
  id: string
  name: string
  summary: string
  phone: string
  email: string
  organization: string
  street: string
  city: string
  state: string
  zip: string
  country: string
}

/** Карта в списке: номер показывается только последними цифрами. */
export interface CardItem {
  id: string
  nick: string
  holder: string
  last4: string
  expMonth: number
  expYear: number
}

export interface SitePermission {
  /** Полный origin — по нему решение и сбрасывается. */
  origin: string
  /** Как показать сайт: https — без схемы, http и порты — как есть. */
  site: string
  permission: string
  label: string
  allow: boolean
}

export interface GoogleAccount {
  name: string
  email: string
  photo: string
  /** Номер аккаунта для authuser=N. */
  index: number
}

/** Сведения о видео под курсором при правом клике (ловит preload/guest.ts даже сквозь оверлеи и ссылки). */
export interface PageVideoHint {
  /** Прямой адрес (https/http/blob/file) элемента <video> или его <source>. */
  src: string
  /** Дополнительные адреса из <source>, если их несколько. */
  sources: string[]
  /** Обложка (poster) — помогает сопоставить нужный поток на лентах вроде Pinterest. */
  poster: string
  /** Адрес документа (фрейма или страницы), где живёт видео. */
  pageUrl: string
  /** Адрес ближайшей ссылки (карточка пина/поста в ленте), если видео внутри неё. */
  linkUrl: string
  /** Подпись видео или заголовок страницы — для понятного имени файла. */
  title: string
  paused: boolean
  muted: boolean
  loop: boolean
  controls: boolean
  width: number
  height: number
  /** Координаты курсора внутри этого фрейма (CSS px). */
  cx: number
  cy: number
}

/** То, что нужно интерфейсу, чтобы нарисовать своё контекстное меню страницы. */
export interface PageMenuParams {
  wcId: number
  x: number
  y: number
  linkURL: string
  linkText: string
  srcURL: string
  mediaType: string
  isEditable: boolean
  selectionText: string
  misspelledWord: string
  dictionarySuggestions: string[]
  editFlags: { canCut: boolean; canCopy: boolean; canPaste: boolean; canUndo: boolean; canRedo: boolean }
  mediaFlags: {
    isPaused: boolean
    isMuted: boolean
    isLooping: boolean
    isControlsVisible: boolean
    canToggleControls: boolean
    canShowPictureInPicture: boolean
    hasAudio: boolean
  }
  pageURL: string
  frameURL: string
  /** Видео, найденное под курсором (в том числе под прозрачными слоями и ссылками). */
  video?: PageVideoHint
  canGoBack: boolean
  canGoForward: boolean
  /** Пункты расширений (chrome.contextMenus). */
  extItems?: ExtMenuItem[]
}

/** Что попало в буфер обмена — для плашки «Скопировано». image — уменьшенная копия data:. */
export interface CopiedInfo {
  /** Заголовок плашки: «Скопировано», «Адрес ссылки скопирован», «Вырезано»… */
  title: string
  text?: string
  image?: string
  /** Подпись вместо самого текста — когда показывать его нельзя (пароль). */
  note?: string
}

export type PageAction =
  | { type: 'edit'; cmd: 'cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo' }
  | { type: 'replace'; word: string }
  | { type: 'add-word'; word: string }
  | { type: 'copy-image'; x: number; y: number; srcURL?: string; frameURL?: string }
  | { type: 'download'; url: string; saveAs?: boolean }
  | { type: 'download-video'; video: PageVideoHint }
  | { type: 'save-page' }
  | { type: 'print'; wcId?: number }
  | { type: 'inspect'; x: number; y: number }
  | { type: 'back' }
  | { type: 'forward' }
  | { type: 'reload' }
  | { type: 'media'; op: 'pip' | 'loop' | 'controls' | 'mute' | 'play'; x: number; y: number; frameURL?: string; cx?: number; cy?: number }
  | { type: 'copy-frame'; x: number; y: number; frameURL?: string; cx?: number; cy?: number }
  | { type: 'paste-plain' }
  | { type: 'pdf' }

export interface AddonSettings {
  /** Прозрачные сайты, как моды Zen: фон страницы прозрачный, видно матовое стекло. */
  glass: {
    enabled: boolean
    /** soft — только фон страницы; strong — ещё и крупные контейнеры сайта. */
    strength: 'soft' | 'strong'
    /** Насколько прозрачен собственный цвет сайта, 20..90 %. */
    opacity: number
    /** «Как у панели»: под сайтом то же стекло, что у боковой панели, вместо своего цвета сайта. */
    match: boolean
    /** Сайты, где прозрачность выключена. */
    exclude: string[]
  }
  adblock: { enabled: boolean }
  /** Статус «Слушает YouCloud» в Discord. Своё у компьютера (Discord на нём) — не синхронизируется. */
  discord: { enabled: boolean }
  /** Пути к распакованным расширениям Chrome. */
  extensions: string[]
  /** Закреплённые кнопки расширений (id) — видны в адресной капсуле. Своё у каждого компьютера. */
  pinnedExtensions: string[]
  /** Отключённые расширения: не загружаются, но остаются установленными. */
  disabledExtensions: { id: string; name: string; path: string }[]
}

export interface ExtensionInfo {
  id: string
  name: string
  version: string
  path: string
  /** Установлено из Chrome Web Store (обновляется само); иначе — распакованное из папки. */
  store: boolean
  enabled: boolean
  description?: string
  /** Значок картинкой data:. */
  icon?: string
  /** Страница параметров расширения (chrome-extension://…). */
  options?: string
  /** Горячие клавиши из manifest.commands (для показа на странице «Аддоны»). */
  commands?: { name: string; description?: string; shortcut?: string }[]
}

/** Запрос «добавить расширение?» — из Chrome Web Store, перед установкой. */
export interface ExtInstallPrompt {
  id: string
  name: string
  icon?: string
  /** Что расширение сможет делать — человеческими словами. */
  permissions: string[]
}

/** Пункт расширения в контекстном меню страницы (chrome.contextMenus); щелчок — по index. */
export interface ExtMenuItem {
  index: number
  label: string
  type: 'normal' | 'checkbox' | 'radio' | 'separator'
  checked: boolean
  enabled: boolean
  children?: ExtMenuItem[]
}

/** Свойства кнопки расширения (chrome.action): общие и свои для отдельных вкладок. */
export interface ExtActionInfo {
  title?: string
  popup?: string
  /** Текст значка-бейджа, цвет фона и цвет текста. */
  text?: string
  color?: string
  textColor?: string
  /** Меняется, когда расширение сменило картинку кнопки. */
  iconModified?: number
}

export interface ExtAction extends ExtActionInfo {
  id: string
  tabs: Record<string, ExtActionInfo>
}

export interface ExtActionsState {
  /** id webContents активной вкладки. */
  activeTabId?: number
  actions: ExtAction[]
}

export interface Settings {
  scheme: Scheme
  palette: PaletteId
  /** Базовый цвет для палитры «Свой цвет». */
  customColor: string
  glass: GlassLevel
  background: BackgroundMode
  sidebarCollapsed: boolean
  /** Кнопки окна спрятаны в язычок. */
  windowButtonsTucked: boolean
  aiDefault: boolean
  clock: ClockSettings
  shortcuts: Shortcut[]
  favorites: Shortcut[]
  /** Плитки избранного в цвете темы, а не в цветах значков сайтов (свой цвет плитки главнее). */
  favThemed: boolean
  /** То же для ярлыков новой вкладки. */
  scThemed: boolean
  addons: AddonSettings
  /** Через сколько часов неактивные вкладки уходят в архив; 0 — никогда. */
  archiveAfter: number
  /** Через сколько минут выгружать фоновые страницы из памяти; 0 — никогда. Своё у устройства. */
  sleepAfter: number
  /** Порт отладки Chromium для ИИ-агентов (Claude Code через chrome-devtools-mcp). Своё у устройства, работает с перезапуска. */
  aiControl: boolean
  /** Своя папка для скачивания файлов (пусто — системная папка «Загрузки»). Своё у устройства. */
  downloadDir: string
  /** Всегда спрашивать, куда сохранить файл, перед каждой загрузкой. */
  downloadAskPath: boolean
  /** Индивидуальный масштаб по хосту сайта (ключ — hostOf(url), значение — zoomLevel Chromium; 0 не хранится). */
  siteZooms: Record<string, number>
  /** Режим экономии RAM/VRAM: ограничивает число одновременно живых фоновых вкладок и ускоряет очистку кэшей. */
  memorySaver: MemorySaverMode
  /** Показывать иконку Masaki в системном трее Windows. */
  trayEnabled: boolean
  /** Сворачивать окно в трей при нажатии крестика вместо полного закрытия. */
  trayOnClose: boolean
  /** Глубокий сон в трее: выгружать неактивные (и не играющие) вкладки и GPU-слои для минимального потребления RAM/VRAM. */
  trayDeepSleep: boolean
}

export const defaultSettings: Settings = {
  scheme: 'dark',
  palette: 'mint',
  customColor: '#7E57C2',
  glass: 'l',
  background: 'shapes',
  sidebarCollapsed: false,
  windowButtonsTucked: false,
  aiDefault: false,
  favThemed: false,
  scThemed: false,
  archiveAfter: 0,
  sleepAfter: 15,
  aiControl: false,
  downloadDir: '',
  downloadAskPath: false,
  siteZooms: {},
  memorySaver: 'balanced',
  trayEnabled: true,
  trayOnClose: false,
  trayDeepSleep: true,
  clock: { style: 'flex', color: 'auto', size: 'dynamic', rounded: true, thickness: 45 },
  shortcuts: [
    { title: 'YouTube', url: 'https://www.youtube.com/' },
    { title: 'GitHub', url: 'https://github.com/' },
    { title: 'Gmail', url: 'https://mail.google.com/' },
    { title: 'Карты', url: 'https://www.google.com/maps' },
    { title: 'Википедия', url: 'https://ru.wikipedia.org/' }
  ],
  addons: {
    glass: { enabled: false, strength: 'strong', opacity: 55, match: true, exclude: [] },
    adblock: { enabled: false },
    discord: { enabled: false },
    extensions: [],
    pinnedExtensions: [],
    disabledExtensions: []
  },
  favorites: [
    { title: 'Google', url: 'https://www.google.com/' },
    { title: 'YouTube', url: 'https://www.youtube.com/' },
    { title: 'GitHub', url: 'https://github.com/' },
    { title: 'Переводчик', url: 'https://translate.google.com/' }
  ]
}

export interface SavedTab {
  url: string
  title: string
  favicon?: string
  /** Группа вкладок (id из SavedSession.groups). */
  group?: string
}

/** Группа вкладок в боковой панели: имя, цвет, свёрнута ли. */
export interface TabGroup {
  id: string
  name: string
  color: string
  collapsed: boolean
}

/** Вкладка, убранная в архив за неактивность: ищется в палитре. */
export interface ArchivedTab {
  url: string
  title: string
  favicon?: string
  time: number
}

export interface SavedSession {
  tabs: SavedTab[]
  active: number
  groups?: TabGroup[]
  archive?: ArchivedTab[]
}

export interface HistoryEntry {
  url: string
  title: string
  time: number
}

/** Профиль Chrome, из которого можно перенести данные. */
export interface ChromeProfile {
  dir: string
  name: string
  bookmarks: number
  shortcuts: number
  history: boolean
}

export interface ChromeImportResult {
  bookmarks: Shortcut[]
  shortcuts: Shortcut[]
  /** Сколько страниц истории добавилось. */
  history: number
  error?: string
}

export interface DownloadInfo {
  id: string
  filename: string
  url: string
  path: string
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'
  /** interrupted до done ещё можно отменить; завершённый объект больше не используется. */
  canCancel: boolean
  /** Живой DownloadItem стоит на паузе; состояние Chromium при этом остаётся progressing. */
  paused: boolean
  /** Можно продолжить паузу или временно прерванную загрузку без создания новой записи. */
  canResume: boolean
  received: number
  total: number
  startedAt: number
  /** Когда закончилась (готово, отменена, прервана). */
  endedAt?: number
  /** Хост страницы, с которой скачали; нет — скачано по прямой ссылке. */
  page?: string
  mime?: string
  /** Файл ещё лежит на диске: приходит в списке истории и у только что завершённых. */
  exists?: boolean
}

// ---------- Синхронизация через Google Диск ----------

/** Что синхронизировать. Названия групп совпадают с полями в prefs.json на Диске. */
export interface SyncOptions {
  /** Избранное и ярлыки новой вкладки. */
  bookmarks: boolean
  /** Оформление, часы, AI Mode, аддоны. */
  settings: boolean
  history: boolean
  /** Открытые вкладки: этот компьютер показывает свои и видит вкладки других устройств. */
  tabs: boolean
  /** Пароли — только зашифрованными ключом пользователя (Google их прочитать не может). */
  passwords: boolean
}

export interface SyncAccount {
  email: string
  name: string
  photo: string
}

/** Другое устройство с Masaki в том же аккаунте и его открытые вкладки. */
export interface SyncDevice {
  id: string
  name: string
  platform: string
  updated: number
  tabs: SavedTab[]
}

export interface SyncState {
  /** Свой ключ Google (OAuth-клиент): название проекта или хвост client_id; null — своего ключа нет. */
  client: string | null
  /** В сборку вшит ключ Masaki: свой ключ не нужен, вход — одной кнопкой. */
  builtinKey: boolean
  account: SyncAccount | null
  /** off — не вошли; waiting — ждём подтверждения входа во вкладке Google; signin — Google отозвал вход. */
  status: 'off' | 'waiting' | 'idle' | 'syncing' | 'error' | 'signin'
  lastSync: number
  error: string
  options: SyncOptions
  deviceName: string
  devices: SyncDevice[]
  /**
   * Пароли: off — выключены; checking — смотрим, есть ли они уже на Диске; needs-new — придумать ключ
   * шифрования; needs-key — ввести ключ, заданный на другом устройстве; ready — синхронизируются.
   */
  vault: 'off' | 'checking' | 'needs-new' | 'needs-key' | 'ready'
  vaultError: string
}

// ---------- Пароли ----------

/** Сохранённый пароль без самого пароля: интерфейс получает его только по запросу «показать». */
export interface PasswordItem {
  id: string
  origin: string
  host: string
  username: string
  note: string
  updated: number
  used: number
}

/** Предложение сохранить пароль после входа на сайт (сам пароль остаётся в главном процессе). */
export interface PasswordOffer {
  wcId?: number
  id: string
  host: string
  username: string
  /** true — для этого логина пароль уже был, предлагаем обновить. */
  update: boolean
}

/** Скачанный файл экспорта паролей (Google Password Manager, Chrome), который можно перенести. */
export interface PasswordCsv {
  id: string
  filename: string
  count: number
}

export interface PasswordImportResult {
  added: number
  updated: number
  skipped: number
  error?: string
}

/** Строка списка автозаполнения: сохранённый пароль или ключ доступа (passkey). */
export interface AutofillItem {
  id: string
  username: string
  host: string
  passkey?: boolean
  /** Адрес или карта: заполнит всю форму, а не одно поле. */
  kind?: 'address' | 'card'
}

/** Поле входа на странице получило фокус: где показать список аккаунтов для автозаполнения. */
export interface AutofillRequest {
  /** Непрозрачный токен документа, выданный main; не адрес и не id со слов страницы. */
  frameToken?: string
  rect: { x: number; y: number; w: number; h: number }
  /** devicePixelRatio страницы: вместе с масштабом окна даёт масштаб вкладки. */
  dpr: number
  items: AutofillItem[]
  role: 'username' | 'password'
}

// ---------- Ключи доступа (passkey) ----------

/** Сохранённый ключ доступа без самого ключа. */
export interface PasskeyItem {
  id: string
  rpId: string
  userName: string
  displayName: string
  created: number
  used: number
}

/** Запрос сайта, который подтверждает пользователь в окне Masaki поверх вкладки. */
export interface PasskeyPrompt {
  id: string
  /** webContents вкладки, которая спрашивает. */
  wcId: number
  /** create — создать; get — войти; exists — ключ уже есть; none — ключей для сайта нет. */
  kind: 'create' | 'get' | 'exists' | 'none'
  rpId: string
  user?: { name: string; displayName: string }
  accounts: { id: string; userName: string; displayName: string }[]
  /** Ключи уходят в шифрованный сейф на Google Диске. */
  synced: boolean
  /** Включён PIN сейфа: окно спросит его перед подтверждением. */
  pinRequired?: boolean
}

/** Команды, которые главный процесс шлёт интерфейсу (хоткеи, контекстное меню, мышь). */
export type Command =
  | { type: 'new-tab' }
  | { type: 'close-tab' }
  | { type: 'reopen-tab' }
  | { type: 'next-tab' }
  | { type: 'prev-tab' }
  | { type: 'tab-index'; index: number }
  | { type: 'palette'; withUrl: boolean }
  | { type: 'toggle-sidebar' }
  /** wcId — вкладка, где нажали боковую кнопку мыши (при двух вкладках рядом она не обязательно активная). */
  | { type: 'back'; wcId?: number }
  | { type: 'forward'; wcId?: number }
  | { type: 'reload'; hard?: boolean }
  | { type: 'find' }
  /** wcId — вкладка под курсором при Ctrl+колесе, иначе активная. */
  | { type: 'zoom'; delta: 1 | -1 | 0; wcId?: number }
  | { type: 'devtools' }
  | { type: 'settings' }
  | { type: 'addons' }
  | { type: 'save-page' }
  | { type: 'view-source' }
  | { type: 'print'; wcId?: number }
  | { type: 'escape' }
  | { type: 'open-url'; url: string; background?: boolean; eager?: boolean; referrer?: string }
  | { type: 'search'; text: string; ai?: boolean }
  /** Закрыть вкладки, адрес которых начинается так (служебная страница входа в синхронизацию). */
  | { type: 'close-tabs'; prefix: string }
  /** Вкладку открыли ради скачивания файла, страницы в ней так и не появилось — закрыть, как Chrome. */
  | { type: 'close-empty-tab'; wcId: number }
  /** Поиск по вкладкам (Ctrl+Shift+A) — палитра в режиме вкладок. */
  | { type: 'tab-search' }
  /** Закрыть вкладку входа (YouCloud) и вернуться во вкладку then, если она ещё открыта. */
  | { type: 'close-wc'; wcId: number; then?: number }
  /** Сделать активной вкладку с этим webContents (просьба расширения, chrome.tabs.update). */
  | { type: 'activate-wc'; wcId: number }
  /** Остановить загрузку страницы (клавиша «Стоп» на клавиатуре). */
  | { type: 'stop' }
  /** Звёздочка: добавить страницу в избранное или убрать (Ctrl+D). */
  | { type: 'favorite' }
  /** История — палитра без запроса, как кнопка «История» в панели (Ctrl+H). */
  | { type: 'history' }
  /** Загрузки (Ctrl+J): всплывающее окно открывается и закрывается тем же сочетанием. */
  | { type: 'downloads' }
  /** Меню Masaki (Alt+F, Alt+E, F10). */
  | { type: 'menu' }
  /** Переставить активную вкладку на одно место влево или вправо (Ctrl+Shift+PageUp/PageDown). */
  | { type: 'move-tab'; delta: -1 | 1 }
  /** Следующее или предыдущее совпадение поиска на странице; поиск закрыт — открыть его (F3, Ctrl+G). */
  | { type: 'find-next'; back?: boolean }
  /** Новое окно инкогнито (Ctrl+Shift+N). */
  | { type: 'incognito' }
  /** Настоящий звук во вкладке по сигналу Chromium audio-state-changed (без немых промо-видео). */
  | { type: 'tab-audio'; wcId: number; audible: boolean }
  /** Чистый экран: скрыть и боковую панель, и док, убрать скруглённые углы — только сайт (Ctrl+Shift+B). */
  | { type: 'toggle-clean-view' }
  /** Запрос главного процесса немедленно усыпить безопасные вкладки (из трея, глубокого сна или кнопки в настройках). */
  | { type: 'sleep-tabs'; includeActive?: boolean; reqId?: string }

export interface CertErrorInfo {
  url: string
  host: string
  error: string
  issuer?: string
  subject?: string
  validExpiry?: number
}

export interface PrinterInfo {
  name: string
  displayName: string
  isDefault: boolean
  status: number
}

export type PrintPaperSize = 'A4' | 'A5' | 'A3' | 'Letter' | 'Legal'
export type PrintMarginsMode = 'default' | 'minimum' | 'none' | 'custom'

export interface PrintOptions {
  /** Пусто или '__pdf__' — сохранить как PDF. */
  deviceName: string
  landscape: boolean
  paperSize: PrintPaperSize
  margins: PrintMarginsMode
  /** Свои поля в мм (используются при margins === 'custom'). */
  marginMm?: { top: number; bottom: number; left: number; right: number }
  /** Масштаб в процентах (10..200). */
  scale: number
  /** Пусто — все страницы; иначе диапазон вида «1-3, 5». */
  pageRanges: string
  color: boolean
  printBackground: boolean
  headersFooters: boolean
  copies: number
  duplex: 'simplex' | 'longEdge' | 'shortEdge'
}

export interface WindowState {
  maximized: boolean
  fullscreen: boolean
}

/** Порт отладки Chromium для «Управления для ИИ» — его же пишут в настройках MCP-сервера агента. */
export const AI_PORT = 9222

/** Что играет в YouCloud — для статуса в Discord. Время — в секундах; position — на момент отправки. */
export interface DiscordTrack {
  title: string
  artist: string
  album: string
  artwork: string
  playing: boolean
  duration: number | null
  position: number | null
}

/** Профиль Masaki, как в Chrome: своя папка данных и своё окно (src/main/profiles.ts). */
export interface ProfileInfo {
  /** default — основной профиль. */
  id: string
  name: string
  /** Аккаунт Google профиля — для аватара в списке; пусто, если в Google не вошли. */
  email: string
  photo: string
  /** Цвет буквы, пока нет аватара. */
  color: string
  /** Профиль этого окна. */
  current: boolean
}

/** Masaki среди браузеров Windows (src/main/defaultBrowser.ts). */
export interface DefaultBrowserState {
  /** Windows: на других системах выбор браузера устроен иначе, кнопки нет. */
  supported: boolean
  registered: boolean
  isDefault: boolean
}

/** Порт отладки для ИИ в этом запуске: port 0 — выключен; listening — Chromium его открыл (не занят другой программой). */
export interface AiControlState {
  port: number
  listening: boolean
}

/** Обновления Masaki (main/updater.ts). */
export interface UpdateState {
  /** auto — скачивает и ставит сам; notify — только предлагает скачать (сборка без установщика, Mac); off — нечем или незачем. */
  mode: 'auto' | 'notify' | 'off'
  status: 'idle' | 'checking' | 'latest' | 'available' | 'downloading' | 'ready' | 'error'
  /** Версия, которая работает сейчас. */
  current: string
  /** Новая версия, когда она есть. */
  version?: string
  percent?: number
  error?: string
  checkedAt?: number
  /** Почему Masaki не ставит обновления сам (или вовсе не проверяет) — для настроек. */
  note?: string
}

export interface MasakiApi {
  /** Окно установленного сайта: локальная оболочка с webview и теми же диалогами Masaki. */
  appUrl: string | null
  /** Партиция сессии вкладок: 'persist:frost' обычно, 'frost-incognito' (только в памяти) в инкогнито. */
  partition: string
  platform: string
  versions: { electron: string; chrome: string; node: string }
  win: {
    minimize(): void
    toggleMaximize(): void
    close(): void
    /** Поставить окно в долю рабочей области экрана (свои раскладки вместо Snap Layouts). */
    snap(r: { x: number; y: number; w: number; h: number }): void
    setFullScreen(on: boolean): void
    onState(cb: (s: WindowState) => void): () => void
  }
  onCommand(cb: (c: Command) => void): () => void
  system: {
    /** Адрес, с которым Masaki запустили (ссылка из другой программы); отдаётся один раз. */
    launchUrl(): Promise<string | null>
    relaunch(): void
    aiControl(): Promise<AiControlState>
    defaultBrowser(): Promise<DefaultBrowserState>
    /** Зарегистрироваться в Windows и открыть «Приложения по умолчанию» на странице Masaki. */
    makeDefault(): Promise<{ ok: boolean; error?: string }>
  }
  update: {
    state(): Promise<UpdateState>
    /** Проверить сейчас (кнопка в настройках). */
    check(): void
    /** Поставить скачанное и перезапуститься; без установщика или на Mac — открыть страницу выпуска. */
    install(): void
    onState(cb: (s: UpdateState) => void): () => void
  }
  /** Боковая кнопка мыши над самим интерфейсом (над страницей её ловит preload/guest.ts): назад или вперёд в активной вкладке. */
  navMouse(dir: 'back' | 'forward'): void
  settings: {
    get(): Promise<Settings>
    set(s: Settings): void
    /** Настройки поменялись не из интерфейса (пришли синхронизацией). */
    onChanged(cb: (s: Settings) => void): () => void
  }
  session: {
    load(): Promise<SavedSession | null>
    save(s: SavedSession): void
  }
  tabMemory: {
    save(wcId: number): Promise<string | null>
    forget(key: string): void
  }
  history: {
    list(): Promise<HistoryEntry[]>
    add(e: HistoryEntry): void
    /** Убрать одну запись (крестик у строки истории, как в Chrome). */
    remove(e: HistoryEntry): void
    clear(): void
    onChanged(cb: (h: HistoryEntry[]) => void): () => void
  }
  downloads: {
    onUpdate(cb: (d: DownloadInfo) => void): () => void
    /** Вся история загрузок, свежие сверху; у завершённых — есть ли файл на диске сейчас. */
    list(): Promise<DownloadInfo[]>
    /** Убрать запись из списка (файл остаётся). Идущую загрузку убрать нельзя. */
    remove(id: string): Promise<boolean>
    /** Очистить список, кроме идущих загрузок. */
    clear(): void
    /** Скачать снова по той же ссылке; прежняя запись уходит. */
    retry(id: string): Promise<boolean>
    /** Миниатюра скачанной картинки (data:) или null. */
    thumb(id: string): Promise<string | null>
    /** Открыть папку загрузок в проводнике. */
    openFolder(): void
    /** Системная папка «Загрузки» по умолчанию (для подсказки в настройках). */
    defaultDir(): Promise<string>
    /** Выбрать свою папку для скачивания файлов. */
    pickFolder(): Promise<string | null>
    cancel(id: string): Promise<boolean>
    pause(id: string): Promise<boolean>
    resume(id: string): Promise<boolean>
    open(path: string): void
    showInFolder(path: string): void
    /** Начать перетаскивание скачанного файла из списка загрузок в проводник или сайт. */
    drag(path: string): void
  }
  /** Данные сайтов: очистить для одного адреса или кэш целиком (команды палитры), плюс исключения SSL-сертификатов. */
  site: {
    /** Только куки сайта открытой вкладки и его поддоменов; хранилища и кэш остаются. */
    clearCookies(wcId: number, expectedOrigin: string): Promise<{ ok: boolean; site?: string; reloaded?: boolean; error?: string }>
    clearData(origin: string, opts?: { keepCookies?: boolean }): Promise<void>
    clearCache(): Promise<void>
    certError(wcId: number): Promise<CertErrorInfo | null>
    allowCert(url: string): Promise<{ ok: boolean }>
    revokeCert(url: string): Promise<{ ok: boolean }>
    certAllowed(url: string): Promise<boolean>
  }
  cert: {
    /** Уведомление всех окон об отзыве исключения SSL-сертификата для хоста. */
    onRevoked(cb: (host: string) => void): () => void
  }
  /** Стилизованная печать Masaki с живым предпросмотром и настройкой масштаба. */
  print: {
    printers(): Promise<PrinterInfo[]>
    preview(wcId: number, opts: PrintOptions): Promise<{ ok: boolean; pdf?: Uint8Array; pages?: number; error?: string }>
    run(wcId: number, opts: PrintOptions): Promise<{ ok: boolean; savedPath?: string; canceled?: boolean; error?: string }>
    system(wcId: number): Promise<void>
    imageInfo(wcId: number): Promise<{ isImage: boolean; width: number; height: number } | null>
  }
  /** Оптимизация RAM/VRAM и режим системного трея. */
  memory: {
    stats(): Promise<MemorySummary>
    purge(): Promise<{ beforeMb: number; afterMb: number; unloaded: number; liveAfter: number }>
    clearUiCache(): void
    ackSleepTabs(reqId: string, count: number): void
  }
  tray: {
    hide(): void
    show(): void
    uiReady(): void
    onPowerMode(cb: (mode: PowerMode) => void): () => void
  }
  adblock: {
    /** Включить или выключить блокировку; при первом включении скачиваются фильтры. */
    set(enabled: boolean): Promise<{ ok: boolean; error?: string }>
  }
  extensions: {
    list(): Promise<ExtensionInfo[]>
    /** Выбрать папку распакованного расширения и загрузить его. */
    add(): Promise<{ ok: boolean; ext?: ExtensionInfo; error?: string } | null>
    /** Выбрать файл .crx или .zip с расширением (или передать путь напрямую), распаковать в профиль и загрузить. */
    addFile(filePath?: string): Promise<{ ok: boolean; ext?: ExtensionInfo; error?: string } | null>
    /** Установить расширение из Chrome Web Store по его 32-буквенному id. */
    installStore(id: string): Promise<ExtensionInfo | null>
    /** Удалить: из магазина — вместе с файлами, распакованное — только из Masaki. */
    remove(id: string): Promise<void>
    setEnabled(id: string, on: boolean): Promise<void>
    /** Список расширений поменялся (установили из магазина, обновилось, удалили). */
    onChanged(cb: () => void): () => void
    /** Магазин спрашивает, ставить ли расширение; ответ — answerInstall. */
    onInstallPrompt(cb: (p: ExtInstallPrompt) => void): () => void
    onInstallDismiss(cb: (id: string) => void): () => void
    answerInstall(id: string, allow: boolean): void
    /** Активная вкладка поменялась (id её webContents) — для chrome.tabs и состояния кнопок. */
    activeTab(wcId: number): void
    /** Кнопки расширений (chrome.action) и их обновления. */
    actions(): Promise<ExtActionsState>
    onActionsChanged(cb: () => void): () => void
    /** Нажатие на кнопку расширения: всплывающее окно у anchor или chrome.action.onClicked. */
    activate(id: string, tabId: number, anchor: { x: number; y: number; width: number; height: number }, alignment: string): void
    /** Щелчок по пункту расширения в контекстном меню страницы. */
    menuClick(index: number): void
  }
  /** Снимок страницы вкладки для превью при наведении (data URL, ширина 480). */
  captureTab(wcId: number): Promise<string | null>
  /** Значок сайта (data URL), как на плитках новой вкладки Chrome. */
  favicon(url: string): Promise<string | null>
  /** Значок вкладки по его адресу — копией data:, чтобы интерфейс мог разобрать пиксели. */
  faviconData(iconUrl: string): Promise<string | null>
  /** Спросить AI Mode о картинке (data:image/…) во вкладке wcId: через Google Lens, ответ — AI Mode с вопросом. */
  aiImage(wcId: number, query: string, image: string): Promise<boolean>
  /** Байты картинки для переноса в поиск; renderer декодирует веб-форматы до показа. */
  searchImage(url: string): Promise<string | null>
  /** Запомнить значок, который сайт сам показал во вкладке: он точнее значка из сервиса Google. */
  learnFavicon(pageUrl: string, iconUrl: string): void
  onFaviconUpdated(cb: (host: string) => void): () => void
  google: {
    accounts(): Promise<GoogleAccount[]>
  }
  discord: {
    /** Что играет в YouCloud (null — ничего): главный процесс показывает это в Discord, если аддон включён. */
    setTrack(t: DiscordTrack | null): void
  }
  /** Это окно инкогнито: временные куки, без истории, сессии и синхронизации. */
  incognito: boolean
  /** Открыть окно инкогнито (уже открыто — адрес или новая вкладка в нём). */
  openIncognito(url?: string): void
  profiles: {
    list(): Promise<ProfileInfo[]>
    /** Открыть окно профиля (или показать, если уже открыто). */
    open(id: string): void
    /** Новый профиль — сразу в своём окне. */
    create(): Promise<ProfileInfo>
    rename(id: string, name: string): void
    remove(id: string): Promise<{ ok: boolean; error?: string }>
  }
  sync: {
    state(): Promise<SyncState>
    onState(cb: (s: SyncState) => void): () => void
    /** Выбрать JSON-файл OAuth-клиента, скачанный из Google Cloud. */
    pickClient(): Promise<{ ok: boolean; error?: string } | null>
    setClient(id: string, secret: string): Promise<{ ok: boolean; error?: string }>
    removeClient(): void
    /**
     * Вход: страница Google открывается вкладкой Masaki (external — в системном браузере).
     * hint — почта аккаунта, в который уже вошли: Google не спрашивает, какой выбрать.
     */
    signIn(external?: boolean, hint?: string): Promise<{ ok: boolean; error?: string }>
    cancelSignIn(): void
    signOut(): Promise<void>
    syncNow(): Promise<void>
    setOptions(o: Partial<SyncOptions>): void
    setDeviceName(name: string): void
    forgetDevice(id: string): Promise<void>
    /** Удалить с Диска всё, что туда положил Masaki. */
    wipe(): Promise<{ ok: boolean; error?: string }>
    /** Ключ шифрования паролей: новый (если на Диске паролей ещё нет) или уже заданный на другом устройстве. */
    setVaultKey(passphrase: string): Promise<{ ok: boolean; error?: string }>
    /** Забыли ключ: удалить пароли с Диска и задать новый ключ (на компьютерах пароли останутся). */
    resetVault(): Promise<{ ok: boolean; error?: string }>
  }
  passwords: {
    list(): Promise<PasswordItem[]>
    /** Сам пароль — только для показа в менеджере паролей. */
    reveal(id: string): Promise<string | null>
    /** Скопировать пароль в буфер обмена (через минуту он оттуда уберётся). */
    copy(id: string): Promise<boolean>
    save(p: { id?: string; url: string; username: string; password?: string; note?: string }): Promise<{ ok: boolean; error?: string }>
    remove(id: string): Promise<void>
    importFile(): Promise<PasswordImportResult | null>
    /** Перенести скачанный файл экспорта и удалить его с диска. */
    importDownloaded(id: string): Promise<PasswordImportResult>
    dismissCsv(id: string): void
    onCsv(cb: (c: PasswordCsv) => void): () => void
    onOffer(cb: (o: PasswordOffer) => void): () => void
    answer(id: string, action: 'save' | 'never' | 'dismiss'): void
    /** Вписать логин и пароль в страницу вкладки (wcId — webContents вкладки). */
    fill(wcId: number, id: string, frameToken?: string): void
    never(): Promise<string[]>
    forgetNever(origin: string): void
    onChanged(cb: () => void): () => void
    /** Случайный пароль для нового входа. */
    generate(len?: number): Promise<string>
    /** Проверка сейфа: слабые, повторённые и старые пароли. */
    audit(): Promise<PasswordAudit>
    /** Экспорт CSV открытым текстом (файл выбирает пользователь). */
    exportCsv(): Promise<{ ok: boolean; error?: string; count?: number }>
  }
  /** Приложения-сайты и обработчики протоколов. */
  apps: {
    list(): Promise<AppInfo[]>
    install(url: string, name?: string, icon?: string): Promise<{ ok: boolean; shortcut?: boolean; error?: string }>
    open(id: string): Promise<{ ok: boolean; error?: string }>
    remove(id: string): void
    /** Ярлык на рабочем столе (создаёт Windows Shell API с иконкой сайта). */
    shortcut(id: string): Promise<{ ok: boolean; error?: string }>
  }
  handlers: {
    list(): Promise<WebHandler[]>
    remove(scheme: string, origin: string): void
  }
  /** Адреса и карты для автозаполнения; номер карты зашифрован Windows. */
  autofill: {
    addresses(): Promise<AddressItem[]>
    cards(): Promise<CardItem[]>
    saveAddress(p: Record<string, string | undefined> & { id?: string }): Promise<{ ok: boolean; error?: string }>
    saveCard(p: { id?: string; holder?: string; number?: string; exp?: string; nick?: string }): Promise<{ ok: boolean; error?: string }>
    remove(kind: 'address' | 'card', id: string): void
    /** Вписать выбранную запись в поля формы вкладки (wcId — webContents вкладки). */
    fill(wcId: number, kind: 'address' | 'card', id: string, frameToken?: string): void
    onChanged(cb: () => void): () => void
  }
  passkeys: {
    list(): Promise<PasskeyItem[]>
    remove(id: string): Promise<void>
    onChanged(cb: () => void): () => void
    onPrompt(cb: (p: PasskeyPrompt) => void): () => void
    onPromptClose(cb: (id: string) => void): () => void
    /** Окна ключей, которые уже ждут ответа: перечитать при загрузке интерфейса. */
    prompts(): Promise<PasskeyPrompt[]>
    /** ok — создать / войти выбранным аккаунтом (account — id записи); other — ключ безопасности. */
    answer(id: string, action: 'ok' | 'cancel' | 'other', account?: string, pin?: string): void
    /** Включён ли PIN сейфа; setPin(null, currentPin) — убрать. */
    pinSet(): Promise<boolean>
    setPin(pin: string | null, currentPin?: string): Promise<{ ok: boolean; error?: string }>
    onPinWrong(cb: (id: string) => void): () => void
    /** Ключ выбран в списке автозаполнения у поля входа (wcId — webContents вкладки). */
    useConditional(wcId: number, id: string): void
  }
  chrome: {
    profiles(): Promise<ChromeProfile[]>
    import(dir: string, what: { bookmarks: boolean; shortcuts: boolean; history: boolean }): Promise<ChromeImportResult>
  }
  onPageMenu(cb: (p: PageMenuParams) => void): () => void
  permissions: {
    onPrompt(cb: (p: PermissionPrompt) => void): () => void
    onDismiss(cb: (id: string) => void): () => void
    answer(id: string, allow: boolean, remember: boolean): void
    list(): Promise<SitePermission[]>
    forget(origin: string, permission: string): void
  }
  /** Окна страниц вместо системных: показать, снять, ответить (mute — больше не показывать до перехода). */
  jsDialogs: {
    onShow(cb: (d: JsDialog) => void): () => void
    onClose(cb: (id: string) => void): () => void
    answer(id: string, ok: boolean, value?: string, mute?: boolean): void
  }
  /** Экран, устройства и вход по паролю: сайт спрашивает — Masaki спрашивает пользователя. */
  devices: {
    displayAsks(): Promise<DisplayAsk[]>
    onDisplayAsk(cb: (a: DisplayAsk) => void): () => void
    onDisplayDismiss(cb: (id: string) => void): () => void
    /** sourceId null — отказ. */
    answerDisplay(id: string, sourceId: string | null): void
    deviceAsks(): Promise<DeviceAsk[]>
    onDeviceAsk(cb: (a: DeviceAsk) => void): () => void
    onDeviceDismiss(cb: (id: string) => void): () => void
    /** Без deviceId — отказ. */
    answerDevice(id: string, deviceId?: string): void
    authAsks(): Promise<AuthAsk[]>
    onAuthAsk(cb: (a: AuthAsk) => void): () => void
    onAuthDismiss(cb: (id: string) => void): () => void
    /** Без логина и пароля — отказ (страница покажет ошибку 401). */
    answerAuth(id: string, username?: string, password?: string): void
  }
  pageAction(wcId: number, a: PageAction): void
  uiEdit(cmd: 'cut' | 'copy' | 'paste' | 'selectAll' | 'undo' | 'redo'): void
  /** Текст в буфер обмена; после записи придёт onCopied с этим заголовком. */
  copyText(text: string, title?: string): void
  /** Что-то скопировали: страница (Ctrl+C, кнопка сайта, меню), картинка, адрес — показать плашку. */
  onCopied(cb: (c: CopiedInfo) => void): () => void
  /** Положение курсора относительно окна — нужно там, где страница во вкладке «съедает» уход мыши. */
  cursor(): Promise<{ x: number; y: number }>
  /** Сигналы начала и конца HTML5-перетаскивания для сброса зависшего состояния Chromium на Windows. */
  dnd: {
    start(): void
    end(): void
  }
  suggest(q: string): Promise<string[]>
  wallpaper(): Promise<string | null>
  /** Своя картинка фона: выбрать файл (копия ляжет в профиль) и прочитать сохранённую. */
  pickWallpaper(): Promise<string | null>
  customWallpaper(): Promise<string | null>
  /** Обложка того, что играет во вкладке, — data: (для цвета мини-плеера). */
  mediaArt(url: string): Promise<string | null>
}
