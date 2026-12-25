import { contextBridge, ipcRenderer, webFrame, type IpcRendererEvent } from 'electron'
import type {
  AuthAsk,
  Command,
  CopiedInfo,
  DeviceAsk,
  DisplayAsk,
  DownloadInfo,
  ExtInstallPrompt,
  HistoryEntry,
  MasakiApi,
  PageMenuParams,
  PasskeyPrompt,
  PasswordCsv,
  PasswordOffer,
  PermissionPrompt,
  PowerMode,
  JsDialog,
  Settings,
  SyncState,
  UpdateState,
  WindowState
} from '../shared/types'

/** Сессия вкладок: 'persist:frost' обычно, 'frost-incognito' (в памяти) в инкогнито. */
const INCOGNITO = process.argv.includes('--masaki-incognito')
const TABS_PARTITION = (() => {
  const arg = process.argv.find((v) => v.startsWith('--masaki-partition='))
  if (arg) return arg.slice('--masaki-partition='.length)
  return INCOGNITO ? 'frost-incognito' : 'persist:frost'
})()

function listen<T>(channel: string, cb: (value: T) => void): () => void {
  const handler = (_e: IpcRendererEvent, value: T): void => cb(value)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

const api: MasakiApi = {
  appUrl: (() => {
    const arg = process.argv.find((v) => v.startsWith('--masaki-app-url='))
    return arg ? decodeURIComponent(arg.slice('--masaki-app-url='.length)) : null
  })(),
  partition: TABS_PARTITION,
  platform: process.platform,
  versions: {
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    node: process.versions.node
  },
  system: {
    launchUrl: () => ipcRenderer.invoke('system:launch-url'),
    relaunch: () => ipcRenderer.send('system:relaunch'),
    aiControl: () => ipcRenderer.invoke('system:ai-control'),
    defaultBrowser: () => ipcRenderer.invoke('system:default-browser'),
    makeDefault: () => ipcRenderer.invoke('system:make-default')
  },
  win: {
    minimize: () => ipcRenderer.send('win:minimize'),
    toggleMaximize: () => ipcRenderer.send('win:toggle-max'),
    close: () => ipcRenderer.send('win:close'),
    snap: (r) => ipcRenderer.send('win:snap', r),
    setFullScreen: (on) => ipcRenderer.send('win:fullscreen', on),
    onState: (cb) => {
      void ipcRenderer.invoke('win:state').then((s: WindowState) => cb(s))
      return listen<WindowState>('win-state', cb)
    }
  },
  update: {
    state: () => ipcRenderer.invoke('update:state'),
    check: () => ipcRenderer.send('update:check'),
    install: () => ipcRenderer.send('update:install'),
    onState: (cb) => listen<UpdateState>('update-state', cb)
  },
  onCommand: (cb) => listen<Command>('command', cb),
  navMouse: (dir) => ipcRenderer.send('nav:mouse', dir),
  settings: {
    get: () => ipcRenderer.invoke('settings:get'),
    set: (s) => ipcRenderer.send('settings:set', s),
    onChanged: (cb) => listen<Settings>('settings-changed', cb)
  },
  session: {
    load: () => ipcRenderer.invoke('session:load'),
    save: (s) => ipcRenderer.send('session:save', s)
  },
  tabMemory: {
    save: (id) => ipcRenderer.invoke('tab-memory:save', id),
    forget: (key) => ipcRenderer.send('tab-memory:forget', key)
  },
  history: {
    list: () => ipcRenderer.invoke('history:list'),
    add: (e) => ipcRenderer.send('history:add', e),
    remove: (e) => ipcRenderer.send('history:remove', e),
    clear: () => ipcRenderer.send('history:clear'),
    onChanged: (cb) => listen<HistoryEntry[]>('history-changed', cb)
  },
  downloads: {
    onUpdate: (cb) => listen<DownloadInfo>('download', cb),
    list: () => ipcRenderer.invoke('dl:list'),
    remove: (id) => ipcRenderer.invoke('dl:remove', id),
    clear: () => ipcRenderer.send('dl:clear'),
    retry: (id) => ipcRenderer.invoke('dl:retry', id),
    thumb: (id) => ipcRenderer.invoke('dl:thumb', id),
    openFolder: () => ipcRenderer.send('dl:folder'),
    defaultDir: () => ipcRenderer.invoke('dl:default-dir'),
    pickFolder: () => ipcRenderer.invoke('dl:pick-folder'),
    cancel: (id) => ipcRenderer.invoke('dl:cancel', id),
    pause: (id) => ipcRenderer.invoke('dl:pause', id),
    resume: (id) => ipcRenderer.invoke('dl:resume', id),
    open: (p) => ipcRenderer.send('dl:open', p),
    showInFolder: (p) => ipcRenderer.send('dl:show', p),
    drag: (p) => ipcRenderer.send('dl:drag', p)
  },
  site: {
    clearCookies: (wcId, expectedOrigin) => ipcRenderer.invoke('site:clear-cookies', wcId, expectedOrigin),
    clearData: (origin, opts) => ipcRenderer.invoke('site:clear-data', origin, opts),
    clearCache: () => ipcRenderer.invoke('site:clear-cache'),
    certError: (wcId) => ipcRenderer.invoke('site:cert-error', wcId),
    allowCert: (url) => ipcRenderer.invoke('site:allow-cert', url),
    revokeCert: (url) => ipcRenderer.invoke('site:revoke-cert', url),
    certAllowed: (url) => ipcRenderer.invoke('site:cert-allowed', url)
  },
  cert: {
    onRevoked: (cb) => listen<string>('cert:revoked', cb)
  },
  print: {
    printers: () => ipcRenderer.invoke('print:printers'),
    preview: (wcId, opts) => ipcRenderer.invoke('print:preview', wcId, opts),
    run: (wcId, opts) => ipcRenderer.invoke('print:run', wcId, opts),
    system: (wcId) => ipcRenderer.invoke('print:system', wcId),
    imageInfo: (wcId) => ipcRenderer.invoke('print:image-info', wcId)
  },
  memory: {
    stats: () => ipcRenderer.invoke('memory:stats'),
    purge: () => ipcRenderer.invoke('memory:purge'),
    clearUiCache: () => webFrame.clearCache(),
    ackSleepTabs: (reqId, count) => ipcRenderer.send('memory:sleep-tabs-ack', reqId, count)
  },
  tray: {
    hide: () => ipcRenderer.send('tray:hide'),
    show: () => ipcRenderer.send('tray:show'),
    uiReady: () => ipcRenderer.send('ui:ready'),
    onPowerMode: (cb) => listen<PowerMode>('power-mode', cb)
  },
  adblock: {
    set: (enabled) => ipcRenderer.invoke('adblock:set', enabled)
  },
  extensions: {
    list: () => ipcRenderer.invoke('ext:list'),
    add: () => ipcRenderer.invoke('ext:add'),
    addFile: (filePath) => ipcRenderer.invoke('ext:add-file', filePath),
    installStore: (id) => ipcRenderer.invoke('ext:install-store', id),
    remove: (id) => ipcRenderer.invoke('ext:remove', id),
    setEnabled: (id, on) => ipcRenderer.invoke('ext:enable', id, !!on),
    onChanged: (cb) => listen<void>('ext:changed', cb),
    onInstallPrompt: (cb) => listen<ExtInstallPrompt>('ext:install-prompt', cb),
    onInstallDismiss: (cb) => listen<string>('ext:install-dismiss', cb),
    answerInstall: (id, allow) => ipcRenderer.send('ext:install-answer', id, !!allow),
    activeTab: (wcId) => ipcRenderer.send('ext:active-tab', wcId),
    // Кнопки расширений живут в electron-chrome-extensions: спрашиваем его же каналом, указывая сессию вкладок.
    actions: async () => {
      await ipcRenderer.invoke('crx-msg-remote', TABS_PARTITION, 'browserAction.addObserver')
      return ipcRenderer.invoke('crx-msg-remote', TABS_PARTITION, 'browserAction.getState')
    },
    onActionsChanged: (cb) => listen<void>('browserAction.update', cb),
    activate: (id, tabId, anchor, alignment) =>
      void ipcRenderer.invoke('crx-msg-remote', TABS_PARTITION, 'browserAction.activate', {
        eventType: 'click',
        extensionId: id,
        tabId,
        anchorRect: anchor,
        alignment
      }),
    menuClick: (index) => ipcRenderer.send('ext:menu-click', index)
  },
  captureTab: (wcId) => ipcRenderer.invoke('tab:capture', wcId),
  favicon: (url) => ipcRenderer.invoke('favicon', url),
  faviconData: (iconUrl) => ipcRenderer.invoke('favicon:data', iconUrl),
  aiImage: (wcId, query, image) => ipcRenderer.invoke('ai:image', wcId, query, image),
  searchImage: (url) => ipcRenderer.invoke('search:image', url),
  learnFavicon: (pageUrl, iconUrl) => ipcRenderer.send('favicon:learn', pageUrl, iconUrl),
  onFaviconUpdated: (cb) => listen<string>('favicon-updated', cb),
  google: {
    accounts: () => ipcRenderer.invoke('google:accounts')
  },
  discord: {
    setTrack: (t) => ipcRenderer.send('discord:track', t)
  },
  incognito: INCOGNITO,
  openIncognito: (url) => ipcRenderer.send('incognito:open', url),
  profiles: {
    list: () => ipcRenderer.invoke('profiles:list'),
    open: (id) => ipcRenderer.send('profiles:open', id),
    create: () => ipcRenderer.invoke('profiles:create'),
    rename: (id, name) => ipcRenderer.send('profiles:rename', id, name),
    remove: (id) => ipcRenderer.invoke('profiles:remove', id)
  },
  sync: {
    state: () => ipcRenderer.invoke('sync:state'),
    onState: (cb) => listen<SyncState>('sync-state', cb),
    pickClient: () => ipcRenderer.invoke('sync:pick-client'),
    setClient: (id, secret) => ipcRenderer.invoke('sync:set-client', id, secret),
    removeClient: () => ipcRenderer.send('sync:remove-client'),
    signIn: (external, hint) => ipcRenderer.invoke('sync:sign-in', !!external, hint ?? ''),
    cancelSignIn: () => ipcRenderer.send('sync:cancel'),
    signOut: () => ipcRenderer.invoke('sync:sign-out'),
    syncNow: () => ipcRenderer.invoke('sync:now'),
    setOptions: (o) => ipcRenderer.send('sync:options', o),
    setDeviceName: (name) => ipcRenderer.send('sync:device-name', name),
    forgetDevice: (id) => ipcRenderer.invoke('sync:forget-device', id),
    wipe: () => ipcRenderer.invoke('sync:wipe'),
    setVaultKey: (passphrase) => ipcRenderer.invoke('sync:vault-key', passphrase),
    resetVault: () => ipcRenderer.invoke('sync:vault-reset')
  },
  passwords: {
    list: () => ipcRenderer.invoke('passwords:list'),
    reveal: (id) => ipcRenderer.invoke('passwords:reveal', id),
    copy: (id) => ipcRenderer.invoke('passwords:copy', id),
    save: (p) => ipcRenderer.invoke('passwords:save', p),
    remove: (id) => ipcRenderer.invoke('passwords:remove', id),
    importFile: () => ipcRenderer.invoke('passwords:import-file'),
    importDownloaded: (id) => ipcRenderer.invoke('passwords:import-downloaded', id),
    dismissCsv: (id) => ipcRenderer.send('passwords:dismiss-csv', id),
    onCsv: (cb) => listen<PasswordCsv>('passwords-csv', cb),
    onOffer: (cb) => listen<PasswordOffer>('passwords-offer', cb),
    answer: (id, action) => ipcRenderer.send('passwords:answer', id, action),
    fill: (wcId, id, token) => ipcRenderer.send('passwords:fill', wcId, id, token),
    never: () => ipcRenderer.invoke('passwords:never'),
    forgetNever: (origin) => ipcRenderer.send('passwords:forget-never', origin),
    onChanged: (cb) => listen<void>('passwords-changed', () => cb()),
    generate: (len) => ipcRenderer.invoke('passwords:generate', len),
    audit: () => ipcRenderer.invoke('passwords:audit'),
    exportCsv: () => ipcRenderer.invoke('passwords:export')
  },
  apps: {
    list: () => ipcRenderer.invoke('apps:list'),
    install: (url, name, icon) => ipcRenderer.invoke('apps:install', url, name, icon),
    open: (id) => ipcRenderer.invoke('apps:open', id),
    remove: (id) => ipcRenderer.send('apps:remove', id),
    shortcut: (id) => ipcRenderer.invoke('apps:shortcut', id)
  },
  handlers: {
    list: () => ipcRenderer.invoke('ph:list'),
    remove: (scheme, origin) => ipcRenderer.send('ph:remove', scheme, origin)
  },
  autofill: {
    addresses: () => ipcRenderer.invoke('af:addresses'),
    cards: () => ipcRenderer.invoke('af:cards'),
    saveAddress: (p) => ipcRenderer.invoke('af:save-address', p),
    saveCard: (p) => ipcRenderer.invoke('af:save-card', p),
    remove: (kind, id) => ipcRenderer.send('af:remove', kind, id),
    fill: (wcId, kind, id, token) => ipcRenderer.send('af:fill', wcId, kind, id, token),
    onChanged: (cb) => listen<void>('autofill-changed', () => cb())
  },
  passkeys: {
    list: () => ipcRenderer.invoke('passkeys:list'),
    remove: (id) => ipcRenderer.invoke('passkeys:remove', id),
    onChanged: (cb) => listen<void>('passkeys-changed', () => cb()),
    onPrompt: (cb) => listen<PasskeyPrompt>('passkey-prompt', cb),
    onPromptClose: (cb) => listen<string>('passkey-prompt-close', cb),
    prompts: () => ipcRenderer.invoke('passkeys:prompts'),
    answer: (id, action, account, pin) => ipcRenderer.send('passkeys:answer', id, action, account, pin),
    pinSet: () => ipcRenderer.invoke('passkeys:pin-state'),
    setPin: (pin, currentPin) => ipcRenderer.invoke('passkeys:set-pin', pin, currentPin),
    onPinWrong: (cb) => listen<string>('passkey-pin-wrong', cb),
    useConditional: (wcId, id) => ipcRenderer.send('passkeys:use', wcId, id)
  },
  chrome: {
    profiles: () => ipcRenderer.invoke('chrome:profiles'),
    import: (dir, what) => ipcRenderer.invoke('chrome:import', dir, what)
  },
  onPageMenu: (cb) => listen<PageMenuParams>('page-menu', cb),
  permissions: {
    onPrompt: (cb) => listen<PermissionPrompt>('permission', cb),
    onDismiss: (cb) => listen<string>('permission-dismiss', cb),
    answer: (id, allow, remember) => ipcRenderer.send('permission:answer', id, allow, remember),
    list: () => ipcRenderer.invoke('permission:list'),
    forget: (origin, permission) => ipcRenderer.send('permission:forget', origin, permission)
  },
  jsDialogs: {
    onShow: (cb) => listen<JsDialog>('js-dialog', cb),
    onClose: (cb) => listen<string>('js-dialog-close', cb),
    answer: (id, ok, value, mute) => ipcRenderer.send('js:answer', id, ok, value, mute)
  },
  devices: {
    displayAsks: () => ipcRenderer.invoke('devices:asks').then((r: { display: DisplayAsk[] }) => r.display),
    onDisplayAsk: (cb) => listen<DisplayAsk>('display-ask', cb),
    onDisplayDismiss: (cb) => listen<string>('display-dismiss', cb),
    answerDisplay: (id, sourceId) => ipcRenderer.send('display:answer', id, sourceId),
    deviceAsks: () => ipcRenderer.invoke('devices:asks').then((r: { device: DeviceAsk[] }) => r.device),
    onDeviceAsk: (cb) => listen<DeviceAsk>('device-ask', cb),
    onDeviceDismiss: (cb) => listen<string>('device-dismiss', cb),
    answerDevice: (id, deviceId) => ipcRenderer.send('device:answer', id, deviceId),
    authAsks: () => ipcRenderer.invoke('devices:asks').then((r: { auth: AuthAsk[] }) => r.auth),
    onAuthAsk: (cb) => listen<AuthAsk>('auth-ask', cb),
    onAuthDismiss: (cb) => listen<string>('auth-dismiss', cb),
    answerAuth: (id, username, password) => ipcRenderer.send('auth:answer', id, username, password)
  },
  pageAction: (wcId, a) => ipcRenderer.send('page:action', wcId, a),
  uiEdit: (cmd) => ipcRenderer.send('ui:edit', cmd),
  copyText: (text, title) => ipcRenderer.send('clipboard:write', text, title),
  onCopied: (cb) => listen<CopiedInfo>('copied', cb),
  cursor: () => ipcRenderer.invoke('cursor'),
  dnd: {
    start: () => ipcRenderer.send('dnd:start'),
    end: () => ipcRenderer.send('dnd:end')
  },
  suggest: (q) => ipcRenderer.invoke('suggest', q),
  wallpaper: () => ipcRenderer.invoke('wallpaper'),
  pickWallpaper: () => ipcRenderer.invoke('wallpaper:pick'),
  customWallpaper: () => ipcRenderer.invoke('wallpaper:custom'),
  mediaArt: (url) => ipcRenderer.invoke('media:art', url)
}

contextBridge.exposeInMainWorld('masaki', api)
