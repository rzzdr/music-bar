import { randomUUID } from 'crypto'
import type { BrowserName, BrowserSetupState, LikeResult, NowPlaying, PlayerControl, SearchCollection, TabTrack, TabSource } from '../shared/ipc'
import { getSettings } from './settings'
import { describe, logger } from './log'
import { linuxTransport } from './linux-transport'
import { macTransport } from './mac-transport'
import type { BrowserRead, RawTab, TabResult, TabTransport } from './tab-transport'

// Talks to YouTube Music by running JavaScript inside its tab, in an
// isolated world, on background tabs too. The way in depends on the
// platform (tab-transport.ts): AppleScript's `execute javascript` on macOS,
// which needs View → Developer → Allow JavaScript from Apple Events turned on
// once per browser; Music Bar's browser extension on Linux.

const transport: TabTransport = process.platform === 'darwin' ? macTransport : linuxTransport

// Chromium holds back loading media in a hidden page that has never played
// any (a tab restored at launch, or one Music Bar just opened): a play request
// leaves the video unpaused with nothing loaded (readyState 0) until the tab
// is shown. A page that has played media loads fine from the background, so
// the check remembers playback: YouTube's video firing 'playing', or a song
// paused partway through (a restored song starts at 0). That keeps an
// ordinary song change (readyState briefly 0) from counting as asleep.
const IS_ASLEEP_JS = `((video) => {
    if (!video) return false;
    if (!video.__musicBarWatched) {
        video.__musicBarWatched = true;
        video.addEventListener('playing', () => { window.__musicBarPlayed = true; });
    }
    if (video.readyState >= 2 && (video.currentTime > 0 || !video.paused)) window.__musicBarPlayed = true;
    return video.readyState === 0 && document.visibilityState === 'hidden' && !window.__musicBarPlayed;
})(document.querySelector('video'))`

// A new Audio element holding a quarter second of silence (all-zero samples,
// not muted): it counts as playing sound while being inaudible.
const SILENT_AUDIO_JS = `(() => {
    const rate = 8000;
    const samples = rate / 4;
    const wav = new DataView(new ArrayBuffer(44 + samples * 2));
    const text = (offset, value) => [...value].forEach((c, i) => wav.setUint8(offset + i, c.charCodeAt(0)));
    text(0, 'RIFF');
    wav.setUint32(4, 36 + samples * 2, true);
    text(8, 'WAVE');
    text(12, 'fmt ');
    wav.setUint32(16, 16, true);
    wav.setUint16(20, 1, true);
    wav.setUint16(22, 1, true);
    wav.setUint32(24, rate, true);
    wav.setUint32(28, rate * 2, true);
    wav.setUint16(32, 2, true);
    wav.setUint16(34, 16, true);
    text(36, 'data');
    wav.setUint32(40, samples * 2, true);
    const url = URL.createObjectURL(new Blob([wav.buffer], { type: 'audio/wav' }));
    const audio = new Audio(url);
    audio.addEventListener('ended', () => URL.revokeObjectURL(url));
    return audio;
})()`

// YouTube Music is testing a redesigned player (signed out, at least). Its
// controls live in ytmusic-wiz-player-controls instead of the old
// ytmusic-player-bar. A page has one or the other, so each selector lists
// both and matches whichever exists.
const PLAY_PAUSE_BUTTON = 'ytmusic-player-bar #play-pause-button, .ytmusicPlayerControlsPlayPauseButton button'
const REPEAT_BUTTON = 'ytmusic-player-bar .repeat, .ytmusicPlayerControlsRepeatButton button'

// The repeat mode: 'NONE', 'ALL' or 'ONE'. The old player bar has it as an
// attribute. The new player only shows it on its repeat button: pressed for
// all and one, and only the "one" icon draws a 1 (the label is localized).
const REPEAT_MODE_JS = `(() => {
    const bar = document.querySelector('ytmusic-player-bar');
    if (bar) return bar.getAttribute('repeat-mode') || 'NONE';
    const button = document.querySelector('.ytmusicPlayerControlsRepeatButton button');
    if (!button || button.getAttribute('aria-pressed') !== 'true') return 'NONE';
    const icon = button.querySelector('path')?.getAttribute('d') || '';
    return icon.includes('M13 15V8') || /\\bone\\b/i.test(button.getAttribute('aria-label') || '') ? 'ONE' : 'ALL';
})()`

// Returns '' when the tab has no track loaded, else the track as JSON.
// During an ad, YouTube's player gets the ad-showing class and the song info
// is the ad's; the player bar's play button and slider stop working.
// Position and duration come from the player bar's progress slider, not the
// <video>: YouTube Music plays songs back to back through one media stream,
// so the video's currentTime keeps counting across songs.
// isPlaying needs more than "not paused": a restored background tab can be
// told to play while Chromium holds off loading media until it is opened,
// leaving the video unpaused with no data (readyState 0). readyState 2 means
// data for the current position, which buffering stalls keep.
// playBlocked: the browser refused to start sound in this page (see
// AUTOPLAY_PROBE); a click or keypress in the page lifts that.
const READ_TRACK_JS = `(() => {
    const m = navigator.mediaSession.metadata;
    if (!m || !m.title) return '';
    const video = document.querySelector('video');
    const slider = document.querySelector('ytmusic-player-bar #progress-bar');
    // The new player's slider is a plain range input, in seconds.
    const range = !slider && document.querySelector('input.ytMusicMiniPlayerProgressBar');
    const art = [...m.artwork].sort((a, b) => parseInt(b.sizes) - parseInt(a.sizes))[0];
    return JSON.stringify({
        title: m.title,
        artist: m.artist,
        album: m.album,
        artworkUrl: art ? art.src : null,
        isPlaying: !!video && !video.paused && !video.ended && video.readyState >= 2,
        isLoading: !!video && !video.paused && !video.ended && video.readyState < 2,
        repeatMode: ${REPEAT_MODE_JS},
        isAsleep: ${IS_ASLEEP_JS},
        position: Number(range ? range.value : slider?.getAttribute('aria-valuenow')) || 0,
        duration: Number(range ? range.max : slider?.getAttribute('aria-valuemax')) || null,
        readAt: Date.now(),
        isAd: !!document.querySelector('#movie_player.ad-showing'),
        playBlocked: !!window.__musicBarBlocked && !navigator.userActivation.hasBeenActive && !(video && !video.paused),
    });
})()`

const CONTROL_SELECTORS: Record<PlayerControl, string> = {
    previous: 'ytmusic-player-bar .previous-button, .ytmusicPlayerControlsPreviousButton button',
    next: 'ytmusic-player-bar .next-button, .ytmusicPlayerControlsNextButton button',
}

const installed = new Set(transport.installedBrowsers())

/** Launches a browser. */
export function openBrowser(browser: BrowserName): void {
    if (installed.has(browser)) transport.openBrowser(browser)
}

/** Supported browsers on this computer, in the order setup lists them. */
export function installedBrowsers(): BrowserName[] {
    return transport.browsers.filter((browser) => installed.has(browser))
}

export const browserIcon = (browser: BrowserName) => transport.browserIcon(browser)

/**
 * The browsers Music Bar talks to: the ones chosen in setup that are still
 * installed. Nothing before setup, so no browser gets a permission prompt
 * the user didn't ask for.
 */
function enabledBrowsers(): BrowserName[] {
    return (getSettings().browsers ?? []).filter((browser) => installed.has(browser))
}

const log = logger('youtube-music')

// What each thing polled was last logged as, so polls log changes only.
const lastLogged = new Map<string, string>()

function logChange(subject: string, state: string, ...details: unknown[]): void {
    if (lastLogged.get(subject) === state) return
    log.info(`${subject}: ${lastLogged.get(subject) ?? 'unknown'} → ${state}`, ...details)
    lastLogged.set(subject, state)
}

// How long one tab gets to answer before it counts as not loaded. Without a
// limit, one unloaded tab hangs the whole read.
const TAB_ANSWER_SECONDS = 1
// A tab that didn't answer is skipped until this long after, so a read
// doesn't spend a second on every inactive tab every time.
const INACTIVE_RETRY_MS = 30_000
const inactiveUntil = new Map<string, number>()
const tabKey = (source: TabSource) => `${source.browser}:${source.windowId}:${source.tabId}`
// A tab that answered this recently and then times out is busy (loading a
// new song can block its page for over a second), not unloaded: browsers
// don't unload a tab that was just playing or being controlled.
const BUSY_GRACE_MS = 60_000
const lastAnswered = new Map<string, number>()
const recentlyAnswered = (source: TabSource) => Date.now() - (lastAnswered.get(tabKey(source)) ?? 0) < BUSY_GRACE_MS

// The tab Music Bar follows: the last one seen playing or controlled. Without
// this, a pause or the gap between songs hands the card to whichever other
// YT Music tab happens to have a paused track loaded.
let followed: TabSource | null = null
// The browser of the last followed tab; listed first when offering to open one.
let lastUsedBrowser: BrowserName | null = null
// The followed tab's last track, shown while it briefly has no metadata
// between songs.
let followedTrack: TabTrack | null = null

// Every YT Music tab seen by the last read; searches fall back to these when
// nothing is followed yet.
let knownTabs: TabSource[] = []

function isSameTab(a: TabSource, b: TabSource): boolean {
    return a.browser === b.browser && a.windowId === b.windowId && a.tabId === b.tabId
}

function follow(track: TabTrack): TabTrack {
    followed = track.source
    lastUsedBrowser = track.source.browser
    followedTrack = track
    return track
}

async function readBrowser(browser: BrowserName, timeoutMs?: number): Promise<BrowserRead> {
    const now = Date.now()
    const skipIds = [...inactiveUntil]
        .filter(([key, retryAt]) => key.startsWith(`${browser}:`) && retryAt > now)
        .map(([key]) => Number(key.split(':').at(-1)))

    let raw: Awaited<ReturnType<TabTransport['readTabs']>>
    try {
        raw = await transport.readTabs(browser, READ_TRACK_JS, skipIds, TAB_ANSWER_SECONDS, timeoutMs)
    } catch (error) {
        // Failing as a whole (e.g. not authorized) means the browser is open:
        // the running check itself needs no permission.
        const code = error && typeof error === 'object' && 'code' in error ? (error.code as number | string | null) : null
        return { browser, running: true, results: [{ error: describe(error), code }] }
    }

    const results = raw.tabs.map((tab: RawTab): TabResult => {
        if (tab.kind === 'error') return { code: tab.code, error: tab.message }
        const source: TabSource = { browser, windowId: tab.windowId, tabId: tab.tabId }
        if (tab.kind === 'skipped') return { source, track: null, loaded: false }
        if (tab.kind === 'unloaded') {
            // Busy: counts as loaded with nothing read, so the card keeps
            // the followed tab's last track.
            if (recentlyAnswered(source)) return { source, track: null, loaded: true, busy: true }
            inactiveUntil.set(tabKey(source), Date.now() + INACTIVE_RETRY_MS)
            return { source, track: null, loaded: false }
        }
        inactiveUntil.delete(tabKey(source))
        lastAnswered.set(tabKey(source), Date.now())
        if (!tab.json) return { source, track: null, loaded: true }
        const track: TabTrack = { ...JSON.parse(tab.json), source }
        return { source, track, loaded: true }
    })
    return { browser, running: raw.running, results, probe: raw.probe }
}

/** Sums up one open browser's read for the browser status list. */
const browserStatus = (read: BrowserRead) => transport.status(read)

// A setup check can sit on macOS's permission prompt until the user answers
// it, and killing osascript early would cut the prompt short.
const PERMISSION_PROMPT_TIMEOUT_MS = 120_000

/**
 * Where one browser stands for setup. Its first check is what makes macOS
 * ask the user to let Music Bar control it.
 */
export async function checkBrowser(browser: BrowserName): Promise<BrowserSetupState> {
    if (!installed.has(browser)) throw new Error('Unsupported browser')
    const started = Date.now()
    const read = await readBrowser(browser, PERMISSION_PROMPT_TIMEOUT_MS)
    const status = read.running ? browserStatus(read) : null
    // A slow check most likely sat on macOS's permission prompt.
    logChange(`setup check ${browser}`, status?.state ?? 'not-running', `took ${Date.now() - started}ms`, status ?? '')
    return status?.state ?? 'not-running'
}

export async function getNowPlaying(): Promise<NowPlaying> {
    const reads = await Promise.all(enabledBrowsers().map((browser) => readBrowser(browser)))
    for (const read of reads) {
        const status = read.running ? browserStatus(read) : null
        const tabs = read.results.filter((result) => 'source' in result).length
        logChange(read.browser, status?.state ?? 'not running', status?.message ?? '', `${tabs} YT Music tab(s)`)
    }
    // The browser last played from comes first, for "open YouTube Music in…".
    const browsers = reads
        .filter((read) => read.running)
        .map(browserStatus)
        .sort((a, b) => Number(b.browser === lastUsedBrowser) - Number(a.browser === lastUsedBrowser))
    const nowPlaying = chooseNowPlaying(reads.flatMap((read) => read.results))
    // Status only: what's playing stays out of the log.
    logChange('now playing', nowPlaying.status, nowPlaying.status === 'error' ? nowPlaying.message : '')
    return { ...nowPlaying, browsers }
}

/** Picks what the card shows from every YT Music tab's read. */
function chooseNowPlaying(results: TabResult[]): NowPlaying {
    const tabs = results.flatMap((result) => ('source' in result ? [result] : []))
    // Loaded tabs first, so search and play now avoid a tab that can't answer.
    knownTabs = [...tabs.filter((tab) => tab.loaded), ...tabs.filter((tab) => !tab.loaded)].map((tab) => tab.source)
    const tracks = tabs.flatMap((tab) => (tab.track ? [tab.track] : []))
    const current = followed
    const isFollowed = (source: TabSource) => current !== null && isSameTab(source, current)
    const followedTab = tabs.find((tab) => isFollowed(tab.source))
    // Tab ids don't survive a browser restart or a closed tab; a followed
    // tab that's gone would leave search and play now aimed at nothing.
    if (current && !followedTab) {
        followed = null
        followedTrack = null
    }

    // A playing tab always wins, the followed one first if several play.
    const playing =
        tracks.find((track) => track.isPlaying && isFollowed(track.source)) ??
        tracks.find((track) => track.isPlaying)
    if (playing) return { status: 'track', track: follow(playing) }

    // Nothing plays: stay on the followed tab while it is still open.
    if (followedTab && !followedTab.loaded) return { status: 'unloaded', source: followedTab.source }
    if (followedTab) {
        const track = followedTab.track ? follow(followedTab.track) : followedTrack
        // A busy tab's last read may be out of date, so its state is unknown.
        if (track) return { status: 'track', track: followedTab.busy ? { ...track, isLoading: true } : track }
    }

    if (tracks[0]) return { status: 'track', track: tracks[0] }

    const unloaded = tabs.find((tab) => !tab.loaded)
    if (unloaded) return { status: 'unloaded', source: unloaded.source }

    for (const result of results) {
        if ('error' in result) return { status: 'error', message: result.error }
    }
    return { status: 'none' }
}

/**
 * Reads only the followed tab: one quick call instead of a full scan, so the
 * launcher shows current state the moment it opens and right after an action.
 * Null when nothing is followed or the tab doesn't answer; the full read
 * covers those cases.
 */
export async function getFollowedNowPlaying(): Promise<NowPlaying | null> {
    const source = followed
    if (!source || (inactiveUntil.get(tabKey(source)) ?? 0) > Date.now()) return null
    try {
        const json = await executeInTab(source, READ_TRACK_JS, TAB_ANSWER_SECONDS)
        if (!json) return null
        return { status: 'track', track: follow({ ...JSON.parse(json), source }) }
    } catch {
        return null
    }
}

/** The tab to search and play in: the followed one, else any YT Music tab. */
export async function defaultTab(): Promise<TabSource | null> {
    if (!followed && knownTabs.length === 0) await getNowPlaying()
    return followed ?? knownTabs[0] ?? null
}

/**
 * Checks a tab from the renderer before it goes anywhere near a script:
 * a browser this platform supports, and whole-number ids.
 */
function checkSource(source: TabSource): void {
    if (!transport.browsers.includes(source.browser) || !Number.isInteger(source.windowId) || !Number.isInteger(source.tabId)) {
        throw new Error('Invalid tab')
    }
}

export const tabsUnavailableMessage = () => transport.openHint

/**
 * Runs JavaScript in one specific tab and returns its result as text. A tab
 * that doesn't answer in time (often one the browser hasn't loaded) fails:
 * with AppleScript's "AppleEvent timed out" error on macOS.
 */
async function executeInTab(source: TabSource, js: string, timeoutSeconds = 3): Promise<string> {
    // The source can come back from the renderer, so it goes through a strict
    // check before it is spliced into a script.
    checkSource(source)
    const result = await transport.executeInTab(source, js, timeoutSeconds)
    lastAnswered.set(tabKey(source), Date.now())
    return result
}

const ASYNC_POLL_MS = 80

/**
 * Runs an async function body in a tab and returns what it resolves to.
 * `execute javascript` cannot await, so the body's promise parks its result
 * on the page's window and later calls collect it. The window object belongs
 * to the browser's isolated script world, which persists between calls but
 * is invisible to the page.
 */
export async function evaluateAsyncInTab(source: TabSource, body: string, timeoutMs = 8000): Promise<string> {
    const id = randomUUID()
    await executeInTab(
        source,
        `(() => {
            const slots = (window.__musicBar ??= {});
            slots['${id}'] = { done: false };
            (async () => { ${body} })().then(
                (value) => { slots['${id}'] = { done: true, value: String(value) }; },
                (error) => { slots['${id}'] = { done: true, error: String(error) }; },
            );
        })()`,
    )

    const collect = `(() => {
        const slot = window.__musicBar && window.__musicBar['${id}'];
        if (!slot || !slot.done) return '';
        delete window.__musicBar['${id}'];
        return JSON.stringify(slot);
    })()`
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, ASYNC_POLL_MS))
        const output = await executeInTab(source, collect)
        if (!output) continue
        const slot: { value?: string; error?: string } = JSON.parse(output)
        if (slot.error !== undefined) throw new Error(slot.error)
        return slot.value ?? ''
    }
    throw new Error('YouTube Music took too long to respond')
}

// Actions run one at a time so rapid presses reach the page in order.
let actionQueue: Promise<unknown> = Promise.resolve()

const WAKE_TIMEOUT_MS = 3000
const LOAD_TAB_TIMEOUT_MS = 10_000
const SHOW_POLL_MS = 100

/**
 * Shows a tab in its window until `isReady` holds, then switches back to the
 * tab that was in front. Brave only loads restored tabs, and Chromium only
 * loads media, once a tab has been shown; after that both keep working from
 * the background.
 */
async function showTabUntil(
    source: TabSource,
    isReady: () => Promise<boolean>,
    timeoutMs: number,
    failure: string,
): Promise<void> {
    const previousTabId = await transport.activateTab(source)
    try {
        const deadline = Date.now() + timeoutMs
        while (Date.now() < deadline) {
            if (await isReady()) return
            await new Promise((resolve) => setTimeout(resolve, SHOW_POLL_MS))
        }
        throw new Error(failure)
    } finally {
        // Switch back only if the user hasn't moved to another tab meanwhile.
        if (/^\d+$/.test(previousTabId)) await transport.restoreTab(source, previousTabId)
    }
}

/** Wakes a tab whose media Chromium is holding back (see IS_ASLEEP_JS); measured at about 0.6s. */
// A song that's merely still loading looks asleep for a moment; asleep twice,
// this far apart, means Chromium is holding it.
const WAKE_RECHECK_MS = 600

async function wakeIfAsleep(source: TabSource): Promise<void> {
    const isAsleep = async () => (await executeInTab(source, `String(${IS_ASLEEP_JS})`)) === 'true'
    if (!(await isAsleep())) return
    await new Promise((resolve) => setTimeout(resolve, WAKE_RECHECK_MS))
    if (!(await isAsleep())) return
    log.info('tab asleep, showing it to wake its media', source)
    await showTabUntil(
        source,
        async () => Number(await executeInTab(source, `String(document.querySelector('video')?.readyState ?? 0)`)) >= 2,
        WAKE_TIMEOUT_MS,
        `${source.browser} hasn't loaded this YouTube Music tab yet. Open it once to start playback.`,
    )
}

/** Gets the browser to load a tab it restored or discarded without loading. */
export async function loadTab(source: TabSource): Promise<void> {
    checkSource(source)
    await enqueue(() =>
        showTabUntil(
            source,
            async () => {
                try {
                    // The tab answers once its page runs; the app element means YT Music is up.
                    return (await executeInTab(source, `String(!!document.querySelector('ytmusic-app'))`, 1)) === 'true'
                } catch {
                    return false
                }
            },
            LOAD_TAB_TIMEOUT_MS,
            `${source.browser} didn't load the YouTube Music tab. Open it once, then try again.`,
        ),
    )
    inactiveUntil.delete(tabKey(source))
}

/**
 * Whether the browser lets this page start sound. Chromium refuses until the
 * user has clicked or typed in the page, unless the site has enough "media
 * engagement": Chrome ships a list that includes YouTube Music, Brave earns
 * it with use, and Helium (no Google services) starts with neither. Scripted
 * clicks don't count as interacting, so the player just stays paused.
 *
 * Plays the silent clip and watches for the refusal, which comes at once. An
 * allowed clip in a hidden, never-played tab stays pending instead (Chromium
 * holds its media back), so pending counts as allowed. Sets
 * window.__musicBarBlocked for reads to report.
 */
const AUTOPLAY_PROBE = `
    if (window.__musicBarPlayed || navigator.userActivation.hasBeenActive) return 'allowed';
    const audio = ${SILENT_AUDIO_JS};
    const result = await Promise.race([
        audio.play().then(() => 'allowed', (error) => (error.name === 'NotAllowedError' ? 'blocked' : 'allowed')),
        new Promise((resolve) => setTimeout(() => resolve('allowed'), 500)),
    ]);
    audio.pause();
    window.__musicBarBlocked = result === 'blocked';
    return result;`

async function isPlaybackBlocked(source: TabSource): Promise<boolean> {
    try {
        const blocked = (await evaluateAsyncInTab(source, AUTOPLAY_PROBE, 3000)) === 'blocked'
        if (blocked) log.info('browser blocked playback until the page is clicked', source)
        return blocked
    } catch (error) {
        log.warn(`autoplay probe failed: ${describe(error)}`, source)
        return false // Can't tell; let the action try.
    }
}

/** Runs actions one at a time so rapid presses reach the page in order. */
function enqueue(action: () => Promise<void>): Promise<void> {
    const run = actionQueue.then(action)
    actionQueue = run.catch(() => {})
    return run
}

/**
 * Runs a user action in one specific tab and starts following that tab.
 * Actions that start playback pass wake, so a tab Chromium hasn't loaded yet
 * gets woken right after the action asks it to play. A tab the browser won't
 * let play still gets the action, so the song is there to start by hand, but
 * isn't woken: showing it wouldn't help. Reads then report playBlocked.
 */
/**
 * Runs an action's script in the tab, in turn with other actions. With
 * `async`, the script is an async function body (see evaluateAsyncInTab).
 */
async function runInTab(source: TabSource, js: string, { wake = false, async = false } = {}): Promise<void> {
    // Whatever the user just acted on is the tab to follow.
    if (!followed || !isSameTab(followed, source)) {
        followed = source
        followedTrack = null
    }
    lastUsedBrowser = source.browser
    await enqueue(async () => {
        const blocked = wake && (await isPlaybackBlocked(source))
        if (async) await evaluateAsyncInTab(source, js)
        else await executeInTab(source, js)
        if (wake && !blocked) await wakeIfAsleep(source)
    })
}

/**
 * Brings a tab to the front, browser included, for the user to interact
 * with: the way past a browser that won't let the page play on its own.
 */
export async function showTab(source: TabSource): Promise<void> {
    checkSource(source)
    await transport.showTab(source)
}

export async function control(source: TabSource, action: PlayerControl): Promise<void> {
    if (!(action in CONTROL_SELECTORS)) throw new Error('Invalid player control')
    await runInTab(source, `document.querySelector('${CONTROL_SELECTORS[action]}')?.click()`, {
        wake: true,
    })
}

export async function setPlaying(source: TabSource, playing: boolean): Promise<void> {
    if (typeof playing !== 'boolean') throw new Error('Invalid play request')
    // Sets a state rather than toggling, so a repeated or late request can't
    // flip playback the wrong way. During an ad the player bar's button does
    // nothing, so the video is played or paused directly; YouTube's player
    // follows it. (Clicking an ad's video could open the advertiser's site.)
    await runInTab(
        source,
        `(() => {
            const video = document.querySelector('video');
            if (!video || video.paused !== ${playing}) return;
            if (document.querySelector('#movie_player.ad-showing')) {
                if (${playing}) video.play(); else video.pause();
                return;
            }
            document.querySelector('${PLAY_PAUSE_BUTTON}')?.click();
        })()`,
        { wake: playing },
    )
}

export async function setLoop(source: TabSource, enabled: boolean): Promise<void> {
    if (typeof enabled !== 'boolean') throw new Error('Invalid loop request')
    // The repeat button only cycles (off → all → one → off), so click until
    // the mode matches; three clicks cover the whole cycle. The old player
    // bar shows a click at once, the new player a render later, so each
    // click waits for the mode to change. The mode from before looping lives
    // on the page so each tab restores its own.
    await runInTab(
        source,
        `const button = document.querySelector('${REPEAT_BUTTON}');
        if (!button) return;
        const readMode = () => ${REPEAT_MODE_JS};
        const mode = readMode();
        let target = 'ONE';
        if (${enabled}) {
            if (mode !== 'ONE') window.__musicBarModeBeforeLoop = mode;
        } else {
            if (mode !== 'ONE') return;
            target = window.__musicBarModeBeforeLoop === 'ALL' ? 'ALL' : 'NONE';
            delete window.__musicBarModeBeforeLoop;
        }
        for (let i = 0; i < 3 && readMode() !== target; i++) {
            const before = readMode();
            button.click();
            for (let wait = 0; wait < 20 && readMode() === before; wait++) {
                await new Promise((resolve) => setTimeout(resolve, 50));
            }
        }`,
        { async: true },
    )
}

const VIDEO_ID = /^[\w-]{11}$/

/**
 * Defines `innerTube(endpoint, payload)` for an async script (see
 * evaluateAsyncInTab). InnerTube is YouTube's internal API, the
 * /youtubei/v1/ endpoints its own pages call; called from inside a YT Music
 * tab, requests carry the user's session. Scripts run in an isolated world
 * without the page's `ytcfg`, so client config is read from the page's
 * inline scripts, and the request is signed with the SAPISIDHASH header the
 * page itself sends when logged in. Resolves with the response text.
 */
export const INNERTUBE_JS = `
    const innerTube = async (endpoint, payload) => {
        const html = [...document.scripts].map((script) => script.textContent).join(' ');
        const config = (key) => (html.match(new RegExp('"' + key + '":"([^"]+)"')) || [])[1];
        const cookie = (name) => (document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]+)')) || [])[1];
        const headers = { 'Content-Type': 'application/json' };
        const sapisid = cookie('SAPISID') || cookie('__Secure-3PAPISID');
        if (sapisid) {
            const timestamp = Math.floor(Date.now() / 1000);
            const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(timestamp + ' ' + sapisid + ' ' + location.origin));
            const hash = [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
            headers['Authorization'] = 'SAPISIDHASH ' + timestamp + '_' + hash;
            headers['X-Origin'] = location.origin;
            headers['X-Goog-AuthUser'] = '0';
        }
        const context = { client: {
            clientName: 'WEB_REMIX',
            clientVersion: config('INNERTUBE_CLIENT_VERSION'),
            hl: config('HL'),
            gl: config('GL'),
            visitorData: config('VISITOR_DATA'),
        } };
        const response = await fetch('/youtubei/v1/' + endpoint + '?prettyPrint=false', {
            method: 'POST',
            credentials: 'include',
            headers,
            body: JSON.stringify({ context, ...payload }),
        });
        if (!response.ok) throw new Error('YouTube Music ' + endpoint + ' failed (' + response.status + ')');
        return await response.text();
    };`

/** The followed tab, for actions on a song from search. */
async function tabForSong(videoId: string): Promise<TabSource> {
    if (!VIDEO_ID.test(videoId)) throw new Error('Invalid video id')
    const tab = await defaultTab()
    if (!tab) throw new Error(transport.openHint)
    return tab
}

/**
 * Wraps code so it runs in the page's own world, where YouTube Music's
 * components live; `execute javascript` itself runs in an isolated world. The
 * code goes in a <script> carrying the page's CSP nonce, built through a
 * Trusted Types policy because the page requires them for script text.
 * Each script runs at the page's top level, so the code is wrapped in a
 * function: a bare `const` would stay declared and break the next injection.
 */
function inPageWorld(code: string): string {
    return `(() => {
        const policy = (window.__musicBarPolicy ??= trustedTypes.createPolicy('music-bar', { createScript: (text) => text }));
        const script = document.createElement('script');
        script.nonce = document.querySelector('script[nonce]')?.nonce ?? '';
        script.textContent = policy.createScript(${JSON.stringify(`(() => { ${code} })()`)});
        document.documentElement.appendChild(script);
        script.remove();
    })()`
}

/** Plays a song right away in the followed tab, replacing the current one. */
export async function playNow(videoId: string): Promise<void> {
    const tab = await tabForSong(videoId)
    // Asks the page's own router to open the song, the same event its links
    // fire, so it starts without a page reload.
    await runInTab(
        tab,
        `document.querySelector('ytmusic-app').dispatchEvent(new CustomEvent('yt-navigate', {
            bubbles: true,
            composed: true,
            detail: { endpoint: { watchEndpoint: { videoId: '${videoId}' } } },
        }))`,
        { wake: true },
    )
}

/** Queues a song right after the current one, like the menu's "Play next". */
export async function playNext(videoId: string): Promise<void> {
    const tab = await tabForSong(videoId)
    // Queue edits have no event hook: the menu item runs its command through
    // app internals. So this builds the same hidden menu item, with the
    // command the real "Play next" carries, and runs its tap handler. A
    // scripted click() only sometimes registers as a tap, so it calls onTap
    // directly. On an empty queue the command plays the song instead.
    await runInTab(
        tab,
        inPageWorld(`
            const item = document.createElement('ytmusic-menu-service-item-renderer');
            item.data = {
                text: { runs: [{ text: 'Play next' }] },
                icon: { iconType: 'QUEUE_PLAY_NEXT' },
                serviceEndpoint: {
                    queueAddEndpoint: {
                        queueTarget: { videoId: '${videoId}', onEmptyQueue: { watchEndpoint: { videoId: '${videoId}' } } },
                        queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO',
                    },
                },
            };
            item.hidden = true;
            document.querySelector('ytmusic-app').appendChild(item);
            item.onTap(new CustomEvent('tap'));
            setTimeout(() => item.remove(), 1000);
        `),
    )
}

const PLAYLIST_ID = /^[\w-]{2,}$/

/**
 * The playlist id that plays an album or playlist from search, checked: it
 * comes from the renderer and goes into a script.
 */
function playableId(collection: SearchCollection): string {
    const id = collection?.playlistId
    if (collection?.service !== 'youtube-music' || !id || !PLAYLIST_ID.test(id)) throw new Error("This can't be played")
    return id
}

/**
 * Plays an album or playlist in the followed tab, from the start or from
 * one of its songs, the way clicking it on its page does: the same
 * navigation event play now uses, with the playlist.
 */
export async function playCollection(collection: SearchCollection, fromVideoId?: string | null): Promise<void> {
    const playlistId = playableId(collection)
    if (fromVideoId && !VIDEO_ID.test(fromVideoId)) throw new Error('Invalid video id')
    const tab = await defaultTab()
    if (!tab) throw new Error(transport.openHint)
    const endpoint = fromVideoId ? { watchEndpoint: { videoId: fromVideoId, playlistId } } : { watchPlaylistEndpoint: { playlistId } }
    await runInTab(
        tab,
        `document.querySelector('ytmusic-app').dispatchEvent(new CustomEvent('yt-navigate', {
            bubbles: true,
            composed: true,
            detail: { endpoint: ${JSON.stringify(endpoint)} },
        }))`,
        { wake: true },
    )
}

/**
 * Queues a whole album or playlist after the current song, as its menu's
 * "Play next" does (see playNext); on an empty queue it plays.
 */
export async function queueCollection(collection: SearchCollection): Promise<void> {
    const playlistId = playableId(collection)
    const tab = await defaultTab()
    if (!tab) throw new Error(transport.openHint)
    await runInTab(
        tab,
        inPageWorld(`
            const item = document.createElement('ytmusic-menu-service-item-renderer');
            item.data = {
                text: { runs: [{ text: 'Play next' }] },
                icon: { iconType: 'QUEUE_PLAY_NEXT' },
                serviceEndpoint: {
                    queueAddEndpoint: {
                        queueTarget: { playlistId: '${playlistId}', onEmptyQueue: { watchEndpoint: { playlistId: '${playlistId}' } } },
                        queueInsertPosition: 'INSERT_AFTER_CURRENT_VIDEO',
                    },
                },
            };
            item.hidden = true;
            document.querySelector('ytmusic-app').appendChild(item);
            item.onTap(new CustomEvent('tap'));
            setTimeout(() => item.remove(), 1000);
        `),
    )
}

/**
 * Script that starts a radio the way the menu's "Start mix" does: the same
 * navigation event play now uses, with the mix playlist (RDAMVM + video id)
 * and the params the real menu item carries. Expects `videoId` in scope.
 */
const START_RADIO_JS = `
    if (videoId) {
        document.querySelector('ytmusic-app').dispatchEvent(new CustomEvent('yt-navigate', {
            bubbles: true,
            composed: true,
            detail: { endpoint: { watchEndpoint: { videoId, playlistId: 'RDAMVM' + videoId, params: 'wAEB' } } },
        }));
    }`

/** Starts a radio from the song playing in a tab, replacing its queue. */
export async function startRadio(source: TabSource): Promise<void> {
    // The page URL doesn't always carry the current song's id (e.g. on a
    // library page with the mini player), but YouTube's player knows it; it
    // lives in the page world.
    await runInTab(
        source,
        inPageWorld(`
            const videoId = document.querySelector('#movie_player')?.getVideoData?.().video_id;
            ${START_RADIO_JS}
        `),
        { wake: true },
    )
}

/** Starts a radio from a search result in the followed tab. */
export async function startRadioFromSong(videoId: string): Promise<void> {
    const tab = await tabForSong(videoId)
    await runInTab(tab, `(() => { const videoId = '${videoId}'; ${START_RADIO_JS} })()`, { wake: true })
}

const YT_MUSIC_HOME = 'https://music.youtube.com/'

/**
 * Plays a quarter second of silence in the page. Chromium only loads new media in a hidden page that has played
 * something, and this counts while being inaudible; it has to run while the
 * tab is on screen, since a never-played hidden page holds this clip back too.
 * Sets window.__musicBarPrimed to 'played', or 'rejected: …'; returns 'true'.
 */
const SILENT_PRIMER_JS = `(() => {
    const audio = ${SILENT_AUDIO_JS};
    window.__musicBarPrimed = 'pending';
    audio.addEventListener('playing', () => {
        window.__musicBarPrimed = 'played';
        window.__musicBarPlayed = true;
    });
    audio.play().catch((error) => {
        if (error.name === 'NotAllowedError') window.__musicBarBlocked = true;
        window.__musicBarPrimed = 'rejected: ' + error.message;
    });
    return 'true';
})()`
const OPEN_TAB_TIMEOUT_MS = 15_000
const SHOW_TAB_TIMEOUT_MS = 3000
const OPEN_TAB_POLL_MS = 100

/** Runs a check in a tab, false while the tab can't answer (e.g. mid-navigation). */
async function checkInTab(source: TabSource, js: string): Promise<boolean> {
    try {
        return (await executeInTab(source, js, 1)) === 'true'
    } catch {
        return false
    }
}

/** Resolves once a new tab has loaded YouTube Music. */
async function waitForYouTubeMusic(source: TabSource): Promise<void> {
    const deadline = Date.now() + OPEN_TAB_TIMEOUT_MS
    while (!(await checkInTab(source, `String(document.readyState === 'complete' && !!document.querySelector('ytmusic-app'))`))) {
        if (Date.now() > deadline) throw new Error(`YouTube Music didn't finish loading in ${source.browser}`)
        await new Promise((resolve) => setTimeout(resolve, OPEN_TAB_POLL_MS))
    }
}

/**
 * Opens YouTube Music in a new tab of the browser's front window without
 * bringing the browser forward, and resolves once it's running there.
 *
 * Chromium only loads new media in a hidden page that has already played
 * something, and the page that counts is YouTube Music's own (it loads in a
 * fresh page process, so showing the tab mid-navigation doesn't help). So
 * the tab opens in the background, loads, and is then shown just long enough
 * to play an inaudible primer (about half a second) before the window
 * switches back. After that, play, skip and play now all load from the
 * background. A browser with no windows gets a new one, which stays.
 */
export async function openYouTubeMusic(browser: BrowserName, afterTabMade?: () => Promise<void>): Promise<void> {
    if (!enabledBrowsers().includes(browser)) throw new Error('Unsupported browser')
    await enqueue(async () => {
        const { windowId, tabId, placement } = await transport.openTab(browser, YT_MUSIC_HOME)
        // Making a tab can bring the browser forward (it does on macOS);
        // afterTabMade hands focus back to the app the user was in.
        await afterTabMade?.()
        const source: TabSource = { browser, windowId, tabId }
        const started = Date.now()
        log.info(`made a YT Music tab (${placement})`, source)

        await waitForYouTubeMusic(source)
        log.info(`YT Music loaded in ${Date.now() - started}ms`)
        const check = (js: string) => checkInTab(source, js)

        // While the tab is on screen, play a moment of silence so the page
        // counts as having played media; then songs load from the background.
        let primerStarted = false
        const primed = async () => {
            if (!(await check(`String(document.visibilityState === 'visible')`))) return false
            if (!primerStarted) {
                primerStarted = await check(SILENT_PRIMER_JS)
                return false
            }
            // Rejected (e.g. autoplay blocked) still ends the wait: the first
            // play then falls back to the wake.
            return check(`String(window.__musicBarPrimed !== 'pending')`)
        }
        if (placement === 'background') {
            await showTabUntil(source, primed, SHOW_TAB_TIMEOUT_MS, `Couldn't show the YouTube Music tab in ${browser}`)
        } else {
            const deadline = Date.now() + SHOW_TAB_TIMEOUT_MS
            while (!(await primed()) && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, OPEN_TAB_POLL_MS))
            }
        }
        const primer = await executeInTab(source, `String(window.__musicBarPrimed)`).catch(describe)
        log.info(`primer ${primer}`)
        followed = source
        followedTrack = null
        lastUsedBrowser = browser
        knownTabs = [source, ...knownTabs]
    })
}

/**
 * Expression for the video id of the tab's current song, or ''. YouTube's
 * player knows it, in the page world; the page URL doesn't always carry it
 * (e.g. on a library page with the mini player), but is the fallback.
 */
const CURRENT_VIDEO_ID_JS = `(() => {
    ${inPageWorld(`document.documentElement.dataset.musicBarVideoId = document.querySelector('#movie_player')?.getVideoData?.().video_id || ''`)};
    const id = document.documentElement.dataset.musicBarVideoId || new URLSearchParams(location.search).get('v') || '';
    delete document.documentElement.dataset.musicBarVideoId;
    return id;
})()`

/**
 * Async script that likes a song unless it already is, from a tab signed in
 * to YouTube Music. Returns 'liked', 'alreadyLiked' or 'signedOut'.
 *
 * When the song is the tab's current one, it goes through the player bar's
 * like button, so the page shows it liked too. A tab still loading the song
 * gets a few seconds for that button (waits are timed, not counted: a hidden
 * tab runs timers about once a second). Otherwise (the redesigned player, whose
 * signed-in like button nobody has seen yet) it goes through InnerTube:
 * the like status from `next`, as the watch page gets it, then `like/like`.
 */
function likeJs(videoId: string): string {
    return `
        const videoId = '${videoId}';
        const giveUpAt = Date.now() + 3000;
        while (document.querySelector('ytmusic-player-bar')) {
            const button = document.querySelector('ytmusic-player-bar ytmusic-like-button-renderer');
            const ready = button?.hasAttribute('like-status');
            const current = ${CURRENT_VIDEO_ID_JS};
            if (ready && current === videoId) {
                if (button.getAttribute('like-status') === 'LIKE') return 'alreadyLiked';
                button.querySelector('#button-shape-like button').click();
                return 'liked';
            }
            if ((ready && current && current !== videoId) || Date.now() > giveUpAt) break;
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (!/(?:^|; )(?:SAPISID|__Secure-3PAPISID)=/.test(document.cookie)) return 'signedOut';
        ${INNERTUBE_JS}
        const next = JSON.parse(await innerTube('next', { videoId }));
        const actions = next.playerOverlays?.playerOverlayRenderer?.actions ?? [];
        const status = actions.find((action) => action.likeButtonRenderer)?.likeButtonRenderer.likeStatus;
        if (status === 'LIKE') return 'alreadyLiked';
        await innerTube('like/like', { target: { videoId } });
        return 'liked';
    `
}

/**
 * The song in a tab of the browser's normal (not private) windows: a tab
 * already on it, else a new background tab. Making a tab can bring the
 * browser forward; afterTabMade hands focus back.
 */
async function songInNormalTab(
    browser: BrowserName,
    videoId: string,
    afterTabMade?: () => Promise<void>,
): Promise<{ source: TabSource; opened: boolean }> {
    const found = await transport.normalTabFor(browser, `https://music.youtube.com/watch?v=${videoId}`, `v=${videoId}`)
    if (found.opened) await afterTabMade?.()
    return { source: { browser, windowId: found.windowId, tabId: found.tabId }, opened: found.opened }
}

/**
 * Likes the song playing in a tab. A private window has no account to like
 * with, so the song opens in a normal tab of the same browser, paused, and
 * is liked there.
 */
export async function likeNowPlaying(
    source: TabSource,
    afterTabMade?: () => Promise<void>,
): Promise<LikeResult> {
    let result: LikeResult | undefined
    await enqueue(async () => {
        const videoId = await executeInTab(source, CURRENT_VIDEO_ID_JS)
        if (!VIDEO_ID.test(videoId)) throw new Error('No song to like')
        if (!(await transport.isPrivate(source))) {
            result = { status: await likeIn(source, videoId) }
            return
        }
        const { source: tab, opened } = await songInNormalTab(source.browser, videoId, afterTabMade)
        log.info(opened ? 'opened the private song in a normal tab' : 'found the private song in a normal tab', tab)
        if (opened) {
            await waitForYouTubeMusic(tab)
            // A new tab starts the song (silently: a hidden page that hasn't
            // played yet doesn't load media), and would play it out loud once
            // shown. Paused here, it stays paused when shown.
            await evaluateAsyncInTab(
                tab,
                `const giveUpAt = Date.now() + 8000;
                while (Date.now() < giveUpAt) {
                    const video = document.querySelector('video');
                    if (video && !video.paused) return video.pause();
                    await new Promise((resolve) => setTimeout(resolve, 100));
                }`,
                10_000,
            )
        }
        result = { status: await likeIn(tab, videoId), openedIn: source.browser }
    })
    if (!result) throw new Error('No song to like')
    return result
}

async function likeIn(tab: TabSource, videoId: string): Promise<LikeResult['status']> {
    const status = await evaluateAsyncInTab(tab, likeJs(videoId))
    if (status !== 'liked' && status !== 'alreadyLiked' && status !== 'signedOut') {
        throw new Error(`Unexpected like result: ${status}`)
    }
    return status
}
