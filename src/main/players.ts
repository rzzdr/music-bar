import {
    isSpotify,
    serviceOf,
    type CollectionPage,
    type Cursor,
    type LikeResult,
    type NowPlaying,
    type PlayerControl,
    type SearchCollection,
    type SearchKind,
    type SearchPage,
    type SearchResults,
    type Service,
    type SpotifyInfo,
    type TabSource,
    type TrackSource,
} from '../shared/ipc'
import * as youtubeMusic from './youtube-music'
import * as youtubeMusicSearch from './youtube-music-search'
import * as spotify from './spotify'
import * as spotifyAccount from './spotify-account'
import { getSettings, updateSettings } from './settings'
import { describe, logger } from './log'

// Everything the launcher plays from, in one place: YouTube Music tabs
// (youtube-music.ts) and the Spotify app (spotify.ts). The card shows one
// track at a time, so this picks it: what's playing, else what was last
// played or acted on (the followed service), as youtube-music.ts does among
// tabs. Actions go to the track's own service; search and songs from it go
// to the followed one.

const log = logger('players')

// The service of the last track seen playing or acted on.
let followed: Service | null = null

const spotifyOn = () => getSettings().spotify

function follow(service: Service): void {
    if (followed !== service) log.info(`following ${service}`)
    followed = service
}

export async function getNowPlaying(): Promise<NowPlaying> {
    const [youTube, spotifyRead] = await Promise.all([
        youtubeMusic.getNowPlaying(),
        spotifyOn() ? spotify.read().catch((error) => ({ state: 'error' as const, message: describe(error) })) : null,
    ])
    const spotifyTrack = spotifyRead?.state === 'ready' ? spotifyRead.track : null
    const youTubeTrack = youTube.status === 'track' ? youTube.track : null
    const fromSpotify: NowPlaying = { status: 'track', track: spotifyTrack! }
    const extras = { browsers: youTube.browsers, ...(spotifyRead && { spotify: spotifyRead.state }) }

    let chosen: NowPlaying
    if (spotifyTrack?.isPlaying && (!youTubeTrack?.isPlaying || followed === 'spotify')) {
        follow('spotify')
        chosen = fromSpotify
    } else if (youTubeTrack?.isPlaying) {
        follow('youtube-music')
        chosen = youTube
    } else if (followed === 'spotify' && spotifyTrack) {
        chosen = fromSpotify
    } else if (followed === 'youtube-music' && youTube.status !== 'none') {
        chosen = youTube
    } else if (youTubeTrack || !spotifyTrack) {
        chosen = youTube
    } else {
        chosen = fromSpotify
    }
    return { ...chosen, ...extras }
}

/** The quick read when the launcher opens: only what's followed. */
export async function getFollowedNowPlaying(): Promise<NowPlaying | null> {
    if (followed === 'spotify' && spotifyOn()) {
        const result = await spotify.read().catch(() => null)
        return result?.state === 'ready' && result.track ? { status: 'track', track: result.track } : null
    }
    return youtubeMusic.getFollowedNowPlaying()
}

/** Where search and songs from it go: the followed service, else the only one set up. */
function searchService(): Service {
    if (followed) return followed
    return spotifyOn() && (getSettings().browsers ?? []).length === 0 ? 'spotify' : 'youtube-music'
}

/** Runs an action on a track's own service, which it then follows. */
function on<T>(source: TrackSource, actions: { spotify: () => Promise<T>; youTube: (source: TabSource) => Promise<T> }): Promise<T> {
    if (!source || typeof source !== 'object') throw new Error('Invalid source')
    follow(serviceOf(source))
    return isSpotify(source) ? actions.spotify() : actions.youTube(source)
}

export const control = (source: TrackSource, action: PlayerControl) =>
    on(source, { spotify: () => spotify.control(action), youTube: (tab) => youtubeMusic.control(tab, action) })

export const setPlaying = (source: TrackSource, playing: boolean) =>
    on(source, { spotify: () => spotify.setPlaying(playing), youTube: (tab) => youtubeMusic.setPlaying(tab, playing) })

export const setLoop = (source: TrackSource, enabled: boolean) =>
    on(source, { spotify: () => spotify.setLoop(enabled), youTube: (tab) => youtubeMusic.setLoop(tab, enabled) })

export const showTab = (source: TrackSource) =>
    on(source, { spotify: () => spotify.show(), youTube: (tab) => youtubeMusic.showTab(tab) })

/** The id of the track the Spotify app is on now. */
async function currentSpotifyTrack(): Promise<string> {
    const result = await spotify.read()
    const trackId = result.state === 'ready' ? result.track?.trackId : undefined
    if (!trackId) throw new Error('Spotify isn’t playing a song')
    return trackId
}

export const startRadio = (source: TrackSource) =>
    on(source, {
        spotify: async () => spotify.startRadio(await currentSpotifyTrack()),
        youTube: (tab) => youtubeMusic.startRadio(tab),
    })

/**
 * Likes the playing song: in YouTube Music (a private window's song is liked
 * from a new normal tab, see afterTabMade in youtube-music.ts), or saved to
 * Liked Songs in Spotify, which needs the account.
 */
export function like(source: TrackSource, afterTabMade?: () => Promise<void>): Promise<LikeResult> {
    return on<LikeResult>(source, {
        spotify: async () => {
            if (!spotifyAccount.isConnected()) return { status: 'signedOut' }
            return { status: await spotifyAccount.like(await currentSpotifyTrack()) }
        },
        youTube: (tab) => youtubeMusic.likeNowPlaying(tab, afterTabMade),
    })
}

/**
 * Plays in the Spotify app through the Web API, which leaves its window
 * alone (in the tray, say), else (no account, no Premium) by asking the app
 * itself, which brings its window up for anything but a radio.
 */
async function spotifyPlay(viaApi: Parameters<typeof spotifyAccount.play>[0], fallbackUri: string): Promise<void> {
    if (spotifyAccount.isConnected()) {
        try {
            return await spotifyAccount.play(viaApi)
        } catch (error) {
            // Only when Spotify said no (not Premium, not running): after a
            // timeout it may have started already, and playing it again
            // through the app would bring the window up.
            if (!(error instanceof spotifyAccount.SpotifyApiError)) throw error
            log.info(`playing through the Spotify app instead: ${describe(error)}`)
        }
    }
    await spotify.openUri(fallbackUri)
}

function forService<T>(service: Service, actions: { spotify: () => Promise<T>; youTube: () => Promise<T> }): Promise<T> {
    if (service !== 'spotify' && service !== 'youtube-music') throw new Error('Invalid service')
    follow(service)
    return service === 'spotify' ? actions.spotify() : actions.youTube()
}

export const playNow = (service: Service, id: string) =>
    forService(service, {
        spotify: () => {
            if (!spotify.SPOTIFY_TRACK_ID.test(id)) throw new Error('Invalid Spotify track id')
            const uri = `spotify:track:${id}`
            return spotifyPlay({ uris: [uri] }, uri)
        },
        youTube: () => youtubeMusic.playNow(id),
    })

export const playNext = (service: Service, id: string) =>
    forService(service, {
        spotify: () => {
            if (!spotify.SPOTIFY_TRACK_ID.test(id)) throw new Error('Invalid Spotify track id')
            return spotifyAccount.addToQueue(id)
        },
        youTube: () => youtubeMusic.playNext(id),
    })

export const startRadioFromSong = (service: Service, id: string) =>
    forService(service, {
        spotify: () => spotify.startRadio(id),
        youTube: () => youtubeMusic.startRadioFromSong(id),
    })

/** Plays an album or playlist, from its start or from one of its songs. */
export const playCollection = (collection: SearchCollection, fromId: string | null) =>
    forService(collection?.service, {
        spotify: () => {
            if (!spotifyAccount.SPOTIFY_ID.test(collection.id) || (fromId && !spotifyAccount.SPOTIFY_ID.test(fromId))) {
                throw new Error('Invalid album or playlist')
            }
            const context = `spotify:${collection.kind === 'album' ? 'album' : 'playlist'}:${collection.id}`
            const offset = fromId ? `spotify:track:${fromId}` : undefined
            // Without the Web API, the app can't start partway in: the song itself, then.
            return spotifyPlay({ context, offset }, offset ?? context)
        },
        youTube: () => youtubeMusic.playCollection(collection, fromId),
    })

/** Queues a whole album or playlist after the current song. */
export const queueCollection = (collection: SearchCollection) =>
    forService(collection?.service, {
        spotify: () => spotifyAccount.queueCollection(collection).then(() => {}),
        youTube: () => youtubeMusic.queueCollection(collection),
    })

/** An album's or playlist's songs, a page at a time. */
export async function collectionSongs(collection: SearchCollection, cursor: Cursor): Promise<CollectionPage> {
    if (collection?.service === 'youtube-music') return youtubeMusicSearch.collectionSongs(collection, cursor)
    try {
        return await spotifyAccount.collectionSongs(collection, cursor)
    } catch (error) {
        log.warn(`opening a Spotify album or playlist failed: ${describe(error)}`)
        return { status: 'error', message: describe(error) }
    }
}

/** More of one kind of search result, from the service the results came from. */
export async function searchMore(service: Service, query: string, kind: SearchKind, cursor: string): Promise<SearchPage> {
    if (service === 'youtube-music') return youtubeMusicSearch.searchMore(query, kind, cursor)
    const trimmed = typeof query === 'string' ? query.trim() : ''
    if (!trimmed) return { status: 'ok', items: [], more: null }
    try {
        return await spotifyAccount.searchMore(trimmed, kind, cursor)
    } catch (error) {
        log.warn(`more spotify results failed: ${describe(error)}`)
        return { status: 'error', message: describe(error) }
    }
}

async function searchSpotify(query: string): Promise<SearchResults> {
    const trimmed = typeof query === 'string' ? query.trim() : ''
    if (!trimmed) {
        return { status: 'ok', service: 'spotify', suggestions: [], songs: [], albums: [], playlists: [], more: { songs: null, albums: null, playlists: null } }
    }
    try {
        return await spotifyAccount.search(trimmed)
    } catch (error) {
        // The query stays out of the log.
        log.warn(`spotify search failed: ${describe(error)}`)
        return { status: 'error', message: describe(error) }
    }
}

// Spotify has no suggestions to offer while typing, so both are a search.
export const suggest = (query: string) =>
    searchService() === 'spotify' ? searchSpotify(query) : youtubeMusicSearch.suggest(query)

export const search = (query: string) =>
    searchService() === 'spotify' ? searchSpotify(query) : youtubeMusicSearch.search(query)

export async function spotifyInfo(): Promise<SpotifyInfo> {
    const account = getSettings().spotifyAccount
    // Read only once it's on: on macOS the first read asks for permission,
    // and nobody should get a prompt they didn't ask for.
    const state = !spotify.isInstalled()
        ? 'not-installed'
        : spotifyOn()
          ? (await spotify.read().catch(() => ({ state: 'error' as const }))).state
          : 'not-running'
    return {
        enabled: spotifyOn(),
        state,
        account: {
            clientId: account?.clientId ?? null,
            connectedAs: account ? (account.displayName ?? 'your account') : null,
            redirectUri: spotifyAccount.REDIRECT_URI,
            needsReconnect: await spotifyAccount.needsReconnect(),
        },
        canLoop: spotify.canLoop(),
    }
}

export function setSpotifyEnabled(enabled: boolean): void {
    if (typeof enabled !== 'boolean') throw new Error('Invalid setting')
    updateSettings({ spotify: enabled })
    if (!enabled && followed === 'spotify') followed = null
}

export const spotifyInstalled = () => spotify.isInstalled()
export const openSpotify = () => spotify.launch()
export const connectSpotify = (clientId: string) => spotifyAccount.connect(clientId)
export const disconnectSpotify = () => spotifyAccount.disconnect()
