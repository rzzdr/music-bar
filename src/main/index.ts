import { app, globalShortcut, ipcMain, Menu, nativeImage, nativeTheme, shell, Tray, type NativeImage } from 'electron'
import {
    IPC,
    isSpotify,
    type BrowserName,
    type Cursor,
    type PlayerControl,
    type SearchCollection,
    type SearchKind,
    type Service,
    type SettingsSection,
    type TabSource,
    type TrackSource,
} from '../shared/ipc'
import {
    createLauncherWindow,
    focusLauncher,
    hideLauncher,
    holdThroughBlur,
    sendToLauncher,
    showLauncher,
    toggleLauncher,
} from './launcher-window'
import * as youtubeMusic from './youtube-music'
import * as players from './players'
import { fetchArtwork } from './artwork'
import { activateApp, frontmostApp } from './frontmost-app'
import { getSettings, updateSettings } from './settings'
import { closeSetup, isSetupOpen, showSetup } from './setup-window'
import { describe, logFile, logger } from './log'
import { canOpenAtLogin, isOpenAtLogin, openedAtLogin, refreshOpenAtLogin, setOpenAtLogin } from './login-item'
import { borrowSystemShortcut, returnSystemShortcuts } from './system-shortcuts'
import { installUpdate, startUpdater, updateReady } from './updater'
import { extensionDir, openExtensionsPage, startLinuxBridge } from './linux-transport'
import { resourcePath } from './resources'
import { isWayland } from './session'

const isMac = process.platform === 'darwin'

// macOS 27 gives ⌘⇧Space to Siri; Music Bar borrows it while running (see
// system-shortcuts.ts). If that fails, ⌥⇧Space opens the launcher too.
// Linux uses Ctrl for ⌘, as everywhere in the app.
const SHORTCUT = isMac ? 'Command+Shift+Space' : 'Control+Shift+Space'
const FALLBACK_SHORTCUT = 'Alt+Shift+Space'
const SETTINGS_SHORTCUT = 'CommandOrControl+,'

/**
 * `music-bar --toggle` does what the shortcut does. Wayland compositors don't
 * let apps take keys for themselves, so there the user binds a key to this
 * command instead; it reaches the running app as a second instance.
 */
const TOGGLE_FLAG = '--toggle'

let tray: Tray | null = null

const log = logger('app')

// Logged rather than shown as Electron's error dialog; the app keeps running.
process.on('uncaughtException', (error) => log.error('uncaught exception', error))
process.on('unhandledRejection', (reason) => log.error('unhandled rejection', reason))
app.on('render-process-gone', (_event, contents, { reason, exitCode }) =>
    log.error(`renderer gone (${contents.getURL()})`, { reason, exitCode }),
)
app.on('child-process-gone', (_event, { type, reason, exitCode }) =>
    log.error(`${type} process gone`, { reason, exitCode }),
)
// Warnings and errors from every window, uncaught renderer errors included.
app.on('web-contents-created', (_event, contents) => {
    contents.on('console-message', ({ level, message, sourceId, lineNumber }) => {
        if (level === 'warning' || level === 'error') {
            const where = `${contents.getURL().split('#')[1] ?? 'launcher'}: ${sourceId.split('/').pop()}:${lineNumber}`
            logger('renderer')[level === 'error' ? 'error' : 'warn'](message, where)
        }
    })
})

/**
 * Handles an IPC call for something the user did, logging it with its
 * arguments, how long it took and how it ended.
 */
function handleAction<Args extends unknown[]>(channel: string, action: (...args: Args) => unknown): void {
    ipcMain.handle(channel, async (_event, ...args) => {
        const started = Date.now()
        try {
            const result = await action(...(args as Args))
            log.info(`${channel} ok in ${Date.now() - started}ms`, ...args)
            return result
        } catch (error) {
            log.warn(`${channel} failed in ${Date.now() - started}ms: ${describe(error)}`, ...args)
            throw error
        }
    })
}

// A second copy (opening the app again, or `music-bar --toggle` on every
// key press under Wayland) hands its arguments to this one and quits. It
// must not start up meanwhile: on Linux that would replace the running
// copy's bridge socket and extension folder.
const isFirstInstance = app.requestSingleInstanceLock()
if (!isFirstInstance) {
    app.quit()
}

// Until browsers are chosen, and then until Music Bar is first opened with
// its shortcut, every way into Music Bar leads to setup.
const needsSetup = () => getSettings().browsers === null || getSettings().awaitingShortcut

function openMusicBar(): void {
    // An open setup window comes forward, e.g. on a click on the Dock icon
    // it adds.
    if (needsSetup() || isSetupOpen()) showSetup()
    else showLauncher()
}

/**
 * Runs an action that may make a browser tab. The browser comes forward when
 * a tab is made; `returnFocus` puts the app the user was in back in front and
 * gives the launcher the keyboard again. The launcher stays up through all
 * that, so what it showed still shows.
 */
async function throughNewTab<T>(run: (returnFocus: () => Promise<void>) => Promise<T>): Promise<T> {
    const previousApp = await frontmostApp()
    const returnFocus = async () => {
        if (previousApp && previousApp.pid !== process.pid) await activateApp(previousApp)
        focusLauncher()
    }
    holdThroughBlur(15_000)
    return run(returnFocus).finally(() => holdThroughBlur(0))
}

function openSettings(section?: SettingsSection): void {
    // Settings takes focus next. app.hide() would switch to the previous app
    // a moment after settings appears, and take focus away from it.
    hideLauncher({ returnFocus: false })
    showSetup(section)
}

/** A menu icon from an SF Symbol, sharp on Retina and tinted like menu text. */
function menuIcon(symbol: string): NativeImage {
    const source = nativeImage.createFromNamedImage(symbol)
    const icon = nativeImage.createEmpty()
    for (const scaleFactor of [1, 2]) {
        const buffer = source.resize({ height: 16 * scaleFactor, quality: 'best' }).toPNG()
        icon.addRepresentation({ scaleFactor, buffer })
    }
    icon.setTemplateImage(true)
    return icon
}

function openFromShortcut(): void {
    if (getSettings().browsers === null) return showSetup()
    if (getSettings().awaitingShortcut) {
        // Setup's last screen asked for this press: the user has the
        // shortcut now, so setup is over.
        updateSettings({ awaitingShortcut: false })
        log.info('opened with the shortcut for the first time')
        return void closeSetup().then(showLauncher)
    }
    toggleLauncher()
}

app.on('second-instance', (_event, argv) => (argv.includes(TOGGLE_FLAG) ? openFromShortcut() : openMusicBar()))
// Opening the app again from Spotlight, Finder or Launchpad while it runs
// reopens it rather than starting a second copy. Show the launcher, like
// Raycast, instead of quietly taking focus with nothing on screen.
app.on('activate', openMusicBar)

function createTray(): void {
    // A template image: macOS tints it for light and dark menu bars and picks
    // trayTemplate@2x.png on Retina screens. Linux panels can't tint, so they
    // get the note on its dark circle, which shows on light and dark panels
    // alike. Packaged builds carry both in Resources (extraResource in
    // forge.config.ts).
    const icon = nativeImage.createFromPath(resourcePath(isMac ? 'trayTemplate.png' : 'tray.png'))
    icon.setTemplateImage(isMac)
    tray = new Tray(icon)
    tray.setToolTip('Music Bar')
    updateTrayMenu()
}

/** The menu bar menu; rebuilt when an update is ready to offer the restart. */
function updateTrayMenu(): void {
    const update = updateReady()
    tray?.setContextMenu(
        Menu.buildFromTemplate([
            ...(update
                ? [
                      { label: `Restart to Update to ${update}`, click: installUpdate },
                      { type: 'separator' as const },
                  ]
                : []),
            // On Wayland the key is whatever the user bound in their compositor.
            { label: 'Open Music Bar', accelerator: isWayland ? undefined : SHORTCUT, click: openMusicBar },
            {
                label: 'Settings…',
                icon: isMac ? menuIcon('gearshape') : undefined,
                accelerator: SETTINGS_SHORTCUT,
                click: () => openSettings(),
            },
            { label: 'Show Log File', click: () => shell.showItemInFolder(logFile()) },
            { type: 'separator' },
            { label: 'Quit Music Bar', role: 'quit' },
        ]),
    )
}

app.whenReady().then(() => {
    if (!isFirstInstance) return
    log.info(`Music Bar ${app.getVersion()} started`, {
        electron: process.versions.electron,
        os: `${process.platform} ${process.getSystemVersion()}`,
        ...(process.platform === 'linux' && { session: isWayland ? 'wayland' : 'x11' }),
        arch: process.arch,
        packaged: app.isPackaged,
        openedAtLogin,
        openAtLogin: isOpenAtLogin(),
        installed: youtubeMusic.installedBrowsers(),
        chosen: getSettings().browsers,
        spotify: getSettings().spotify,
    })
    // Replaces Electron's default menu, whose Hide item owns ⌘H before the
    // launcher sees it (⌘H is "previous"). The Edit menu keeps copy/paste
    // working in the search box, and ⌘, opens settings from the launcher.
    // Elsewhere a menu would show as a bar in every window: none, and the
    // launcher handles Ctrl+, itself.
    Menu.setApplicationMenu(
        isMac ? Menu.buildFromTemplate([
            {
                label: app.name,
                submenu: [
                    { label: 'Settings…', accelerator: SETTINGS_SHORTCUT, click: () => openSettings() },
                    { type: 'separator' },
                    { role: 'quit' },
                ],
            },
            { role: 'editMenu' },
        ]) : null,
    )
    // Covers `pnpm dev`, where LSUIElement from forge.config.ts does not apply.
    app.dock?.hide()
    // Always dark for now: drives both the vibrancy material and the
    // renderer's prefers-color-scheme.
    nativeTheme.themeSource = 'dark'

    // Before anything reads a tab: on Linux, tabs are reached through the
    // browser extension, which connects to the bridge.
    if (process.platform === 'linux') startLinuxBridge()
    createLauncherWindow()
    createTray()
    refreshOpenAtLogin()
    startUpdater(() => {
        updateTrayMenu()
        sendToLauncher(IPC.updateReady)
    })
    // Opening the app shows setup the first time, then the launcher. Not the
    // launcher at login, which starts quietly in the menu bar, or in
    // `pnpm dev`, which restarts the app on every main-process change.
    if (needsSetup()) showSetup()
    else if (app.isPackaged && !openedAtLogin) showLauncher()

    ipcMain.on(IPC.launcherHide, () => hideLauncher())
    ipcMain.handle(IPC.nowPlayingGet, () => players.getNowPlaying())
    ipcMain.handle(IPC.nowPlayingGetFollowed, () => players.getFollowedNowPlaying())
    // Reads poll every second or so and aren't logged per call;
    // youtube-music.ts logs when what they find changes.
    handleAction(IPC.nowPlayingControl, (source: TrackSource, control: PlayerControl) =>
        players.control(source, control),
    )
    handleAction(IPC.nowPlayingSetPlaying, (source: TrackSource, playing: boolean) =>
        players.setPlaying(source, playing),
    )
    handleAction(IPC.nowPlayingLoadTab, (source: TabSource) => youtubeMusic.loadTab(source))
    handleAction(IPC.nowPlayingSetLoop, (source: TrackSource, enabled: boolean) => players.setLoop(source, enabled))
    handleAction(IPC.openYouTubeMusic, (browser: BrowserName) =>
        throughNewTab((returnFocus) => youtubeMusic.openYouTubeMusic(browser, returnFocus)),
    )
    // A YouTube Music song in a private window is liked from a new normal tab.
    handleAction(IPC.nowPlayingLike, (source: TrackSource) =>
        isSpotify(source) ? players.like(source) : throughNewTab((returnFocus) => players.like(source, returnFocus)),
    )
    ipcMain.on(IPC.setupShow, (_event, section?: SettingsSection) => openSettings(section))
    ipcMain.handle(IPC.loginItemGet, () => ({ enabled: isOpenAtLogin(), available: canOpenAtLogin() }))
    handleAction(IPC.loginItemSet, (enabled: boolean) => setOpenAtLogin(enabled))
    ipcMain.handle(IPC.setupGet, async () => ({
        installed: await Promise.all(
            youtubeMusic.installedBrowsers().map(async (browser) => ({
                browser,
                icon: await youtubeMusic.browserIcon(browser),
            })),
        ),
        chosen: getSettings().browsers,
        awaitingShortcut: getSettings().awaitingShortcut,
        spotifyInstalled: players.spotifyInstalled(),
        spotify: getSettings().spotify,
    }))
    handleAction(IPC.setupSetBrowsers, (browsers: BrowserName[]) => updateSettings({ browsers }))
    ipcMain.handle(IPC.setupCheck, (_event, browser: BrowserName) => youtubeMusic.checkBrowser(browser))
    handleAction(IPC.setupOpenBrowser, (browser: BrowserName) => youtubeMusic.openBrowser(browser))
    ipcMain.handle(IPC.setupOpenAutomationSettings, () =>
        shell.openExternal('x-apple.systempreferences:com.apple.preference.security?Privacy_Automation'),
    )
    // Linux: setting up the browser extension.
    ipcMain.handle(IPC.setupGetExtensionFolder, () => extensionDir())
    handleAction(IPC.setupShowExtensionFolder, async () => {
        const failure = await shell.openPath(extensionDir())
        if (failure) throw new Error(failure)
    })
    handleAction(IPC.setupOpenExtensionsPage, (browser: BrowserName) => openExtensionsPage(browser))
    ipcMain.on(IPC.setupFinish, () => {
        updateSettings({ awaitingShortcut: true })
        // Not the whole settings: they hold the Spotify sign-in.
        const { browsers, spotify } = getSettings()
        log.info('setup finished', { browsers, spotify })
    })
    ipcMain.handle(IPC.updateGet, () => updateReady())
    ipcMain.on(IPC.updateInstall, installUpdate)
    ipcMain.handle(IPC.artworkFetch, (_event, url: string) => fetchArtwork(url))
    ipcMain.handle(IPC.searchSuggest, (_event, query: string) => players.suggest(query))
    ipcMain.handle(IPC.searchRun, (_event, query: string) => players.search(query))
    // Reads, logged only when they fail (the query stays out of the log).
    ipcMain.handle(IPC.searchMore, (_event, service: Service, query: string, kind: SearchKind, cursor: string) =>
        players.searchMore(service, query, kind, cursor),
    )
    ipcMain.handle(IPC.collectionSongs, (_event, collection: SearchCollection, cursor: Cursor) =>
        players.collectionSongs(collection, cursor),
    )
    handleAction(IPC.collectionPlay, (collection: SearchCollection, fromId: string | null) =>
        players.playCollection(collection, fromId),
    )
    handleAction(IPC.collectionQueue, (collection: SearchCollection) => players.queueCollection(collection))
    handleAction(IPC.playNow, (service: Service, id: string) => players.playNow(service, id))
    handleAction(IPC.playNext, (service: Service, id: string) => players.playNext(service, id))
    handleAction(IPC.showTab, (source: TrackSource) => players.showTab(source))
    handleAction(IPC.startRadio, (source: TrackSource) => players.startRadio(source))
    handleAction(IPC.startRadioFromSong, (service: Service, id: string) => players.startRadioFromSong(service, id))
    ipcMain.handle(IPC.spotifyGet, () => players.spotifyInfo())
    handleAction(IPC.spotifySetEnabled, (enabled: boolean) => players.setSpotifyEnabled(enabled))
    handleAction(IPC.spotifyOpen, () => players.openSpotify())
    // The Client ID isn't logged: handleAction logs arguments.
    ipcMain.handle(IPC.spotifyConnect, async (_event, clientId: string) => {
        try {
            await players.connectSpotify(clientId)
        } catch (error) {
            log.warn(`spotify sign-in failed: ${describe(error)}`)
            throw error
        }
    })
    handleAction(IPC.spotifyDisconnect, () => players.disconnectSpotify())
    handleAction(IPC.spotifyOpenDashboard, () => shell.openExternal('https://developer.spotify.com/dashboard'))

    if (isWayland) {
        log.info(`Wayland: the launcher opens with \`${TOGGLE_FLAG}\`, from a key bound in the compositor`)
        return
    }
    const borrowed = borrowSystemShortcut(SHORTCUT)
    for (const shortcut of borrowed ? [SHORTCUT] : [SHORTCUT, FALLBACK_SHORTCUT]) {
        if (!globalShortcut.register(shortcut, openFromShortcut)) {
            log.warn(`couldn't register ${shortcut}; another app may own it`)
        }
    }
})

app.on('will-quit', () => {
    globalShortcut.unregisterAll()
    returnSystemShortcuts()
})

// Background app: closing the launcher must never quit it.
app.on('window-all-closed', () => {})
