import { createHash, randomBytes } from 'crypto'
import { createServer, type Server } from 'http'
import { net, safeStorage, shell } from 'electron'
import { hostname } from 'os'
import type { CollectionPage, Cursor, SearchCollection, SearchKind, SearchPage, SearchResults, SearchSong } from '../shared/ipc'
import { getSettings, updateSettings } from './settings'
import { describe, logger } from './log'

// The user's Spotify account, through Spotify's Web API: search, albums and
// playlists, the queue, liking songs, and playing without bringing the
// Spotify window up. The desktop app's own interfaces (spotify.ts) can play,
// but can't do the rest, and show the window when told to play something.
//
// Apps in Spotify's "development mode" (every personal app) are limited
// (February 2026): search returns at most 10 of each kind, playlists list
// their songs only for their owner or collaborators, and recommendations are
// gone. Someone else's playlist can still be played.
//
// The Web API needs an app registered at developer.spotify.com. Music Bar
// has no servers, so each user registers their own (a minute's work, which
// Settings → Spotify walks through) and gives Music Bar its Client ID.
// Signing in is OAuth's authorization code flow with PKCE, which needs no
// client secret: the browser opens Spotify's sign-in page and comes back to
// a one-off server on 127.0.0.1.

const log = logger('spotify-account')

const PORT = 43117
export const REDIRECT_URI = `http://127.0.0.1:${PORT}/callback`
// Searching needs no scope. Playing and queueing read and change the
// player; liking reads and changes the library; your own playlists' songs
// need the playlist ones.
const SCOPES = [
    'user-read-playback-state',
    'user-modify-playback-state',
    'user-library-read',
    'user-library-modify',
    'playlist-read-private',
    'playlist-read-collaborative',
]
const SIGN_IN_TIMEOUT_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 8000
// The first results of each kind; more come a page at a time (Spotify's
// most for an app like this one is 10).
const FIRST_SONGS = 5
const FIRST_COLLECTIONS = 4
const PAGE_SIZE = 10
const COLLECTION_PAGE_SIZE = 50
// Queueing a whole album or playlist adds its songs one by one; past this
// many it stops, rather than flooding the queue.
const MAX_QUEUED = 100

const CLIENT_ID = /^[0-9a-f]{32}$/i

let accessToken: { value: string; expiresAt: number } | null = null

const base64url = (buffer: Buffer) => buffer.toString('base64url')

/**
 * Whether safeStorage really encrypts: the system keyring (macOS Keychain,
 * libsecret or KWallet on Linux). Without a keyring Linux falls back to
 * 'basic_text', a fixed key that protects nothing.
 */
const canEncrypt = () =>
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')

function storeRefreshToken(refreshToken: string): Pick<NonNullable<ReturnType<typeof getSettings>['spotifyAccount']>, 'refreshToken' | 'encrypted'> {
    // Otherwise it's kept as is, in settings.json, which only this user can
    // read (settings.ts).
    if (canEncrypt()) {
        return { refreshToken: safeStorage.encryptString(refreshToken).toString('base64'), encrypted: true }
    }
    return { refreshToken: Buffer.from(refreshToken).toString('base64'), encrypted: false }
}

function readRefreshToken(): string | null {
    const account = getSettings().spotifyAccount
    if (!account) return null
    const bytes = Buffer.from(account.refreshToken, 'base64')
    try {
        return account.encrypted ? safeStorage.decryptString(bytes) : bytes.toString()
    } catch (error) {
        log.warn(`couldn't read the saved sign-in: ${describe(error)}`)
        return null
    }
}

async function tokenRequest(clientId: string, body: Record<string, string>): Promise<{
    access_token: string
    expires_in: number
    refresh_token?: string
    scope?: string
}> {
    const response = await net.fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ client_id: clientId, ...body }).toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const json = await response.json().catch(() => ({}))
    if (!response.ok) throw new Error(json.error_description || json.error || `Spotify sign-in failed (${response.status})`)
    return json
}

/** A current access token, refreshed when it's about to run out. */
async function token(): Promise<string> {
    if (accessToken && accessToken.expiresAt > Date.now() + 30_000) return accessToken.value
    const account = getSettings().spotifyAccount
    const refreshToken = readRefreshToken()
    if (!account || !refreshToken) throw new Error('Connect your Spotify account in Settings → Spotify first')
    const result = await tokenRequest(account.clientId, { grant_type: 'refresh_token', refresh_token: refreshToken })
    accessToken = { value: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 }
    // Spotify may rotate the refresh token. Re-read: the user may have
    // disconnected while this was on its way, and that must stick.
    const current = getSettings().spotifyAccount
    if (current) {
        const rotated = result.refresh_token && result.refresh_token !== refreshToken
        const scopes = result.scope?.split(' ').filter(Boolean)
        if (rotated || (scopes && scopes.join(' ') !== current.scopes?.join(' '))) {
            updateSettings({
                spotifyAccount: { ...current, ...(rotated && storeRefreshToken(result.refresh_token!)), ...(scopes && { scopes }) },
            })
        }
    }
    return accessToken.value
}

/** A Web API failure, with Spotify's status and reason kept for callers to tell apart. */
export class SpotifyApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly reason: string | null,
    ) {
        super(message)
    }
}

const RECONNECT = 'Reconnect Spotify in Settings → Spotify to allow this'

async function api<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T | null> {
    const response = await net.fetch(`https://api.spotify.com/v1/${path}`, {
        method: init.method ?? 'GET',
        headers: {
            Authorization: `Bearer ${await token()}`,
            ...(init.body !== undefined && { 'Content-Type': 'application/json' }),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (response.status === 401) accessToken = null
    if (!response.ok) {
        const json = await response.json().catch(() => ({}))
        const reason: string | null = json.error?.reason ?? null
        const message: string = json.error?.message ?? ''
        let text = message || `Spotify said no (${response.status})`
        if (reason === 'PREMIUM_REQUIRED') text = 'Spotify only lets Premium accounts do this'
        else if (reason === 'NO_ACTIVE_DEVICE') text = 'Start playing in Spotify first'
        else if (/insufficient client scope/i.test(message)) text = RECONNECT
        throw new SpotifyApiError(text, response.status, reason)
    }
    // Only JSON is read: some calls answer with plain text (adding to the
    // queue returns an id), which is of no use here.
    if (!response.headers.get('content-type')?.includes('application/json')) return null
    const text = await response.text()
    return text ? (JSON.parse(text) as T) : null
}

export const isConnected = () => getSettings().spotifyAccount !== null

/**
 * Connected, but before Music Bar asked for permissions it uses now. Unknown
 * (an older sign-in) is checked by refreshing, which says what was granted.
 */
let checkedScopes = false

export async function needsReconnect(): Promise<boolean> {
    const account = getSettings().spotifyAccount
    if (!account) return false
    // Once a run: Settings asks every couple of seconds.
    if (!account.scopes && !checkedScopes) {
        checkedScopes = true
        accessToken = null
        await token().catch(() => {})
    }
    const scopes = getSettings().spotifyAccount?.scopes
    return !!scopes && SCOPES.some((scope) => !scopes.includes(scope))
}

/** The signed-in user's id, looked up once. */
async function userId(): Promise<string | null> {
    const account = getSettings().spotifyAccount
    if (!account) return null
    if (account.userId) return account.userId
    const me = await api<{ id: string }>('me').catch(() => null)
    const current = getSettings().spotifyAccount
    if (me && current) updateSettings({ spotifyAccount: { ...current, userId: me.id } })
    return me?.id ?? null
}

// The sign-in under way: its server, and how to call it off.
let signingIn: { server: Server; cancel: (reason: string) => void } | null = null

/**
 * Signs in with the user's own Spotify app: opens Spotify's sign-in page in
 * the browser and waits for it to come back to REDIRECT_URI.
 */
export async function connect(clientId: string): Promise<void> {
    const id = typeof clientId === 'string' ? clientId.trim() : ''
    if (!CLIENT_ID.test(id)) throw new Error('A Client ID is 32 letters and digits, from your app in the Spotify dashboard')
    signingIn?.cancel('A newer sign-in took over')

    const verifier = base64url(randomBytes(64))
    const challenge = base64url(createHash('sha256').update(verifier).digest())
    const state = base64url(randomBytes(16))

    const code = await new Promise<string>((resolve, reject) => {
        const server = createServer((request, response) => {
            const url = new URL(request.url ?? '/', REDIRECT_URI)
            if (url.pathname !== '/callback') {
                response.writeHead(404).end()
                return
            }
            const finish = (ok: boolean, message: string) => {
                response.writeHead(ok ? 200 : 400, { 'Content-Type': 'text/html; charset=utf-8' })
                response.end(
                    `<!doctype html><title>Music Bar</title><body style="font:16px system-ui;background:#121212;color:#fff;display:grid;place-items:center;height:90vh"><p>${message}</p></body>`,
                )
                server.close()
            }
            // Not this sign-in's answer (an old link, or a page poking at the
            // port): turned away, and the real one is still awaited.
            if (url.searchParams.get('state') !== state) {
                response.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' })
                response.end('This sign-in link is out of date. Try again from Music Bar.')
                return
            }
            const error = url.searchParams.get('error')
            const received = url.searchParams.get('code')
            if (error || !received) {
                finish(false, 'Spotify sign-in was cancelled. You can close this tab.')
                return reject(new Error(error === 'access_denied' ? 'Sign-in was cancelled' : `Spotify said: ${error}`))
            }
            finish(true, 'Music Bar is connected to Spotify. You can close this tab.')
            resolve(received)
        })
        const cancel = (reason: string) => {
            server.close()
            reject(new Error(reason))
        }
        signingIn = { server, cancel }
        const timer = setTimeout(() => cancel('Sign-in took too long; try again'), SIGN_IN_TIMEOUT_MS)
        server.on('close', () => {
            clearTimeout(timer)
            if (signingIn?.server === server) signingIn = null
        })
        server.on('error', (error) => reject(new Error(`Couldn't wait for Spotify on port ${PORT}: ${error.message}`)))
        server.listen(PORT, '127.0.0.1', () => {
            const authorize = new URL('https://accounts.spotify.com/authorize')
            authorize.search = new URLSearchParams({
                client_id: id,
                response_type: 'code',
                redirect_uri: REDIRECT_URI,
                code_challenge_method: 'S256',
                code_challenge: challenge,
                scope: SCOPES.join(' '),
                state,
            }).toString()
            void shell.openExternal(authorize.toString())
        })
    })

    const result = await tokenRequest(id, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT_URI,
        code_verifier: verifier,
    })
    if (!result.refresh_token) throw new Error('Spotify gave no lasting sign-in; try again')
    accessToken = { value: result.access_token, expiresAt: Date.now() + result.expires_in * 1000 }
    updateSettings({ spotifyAccount: { clientId: id, ...storeRefreshToken(result.refresh_token), displayName: null } })
    const me = await api<{ display_name?: string; id: string }>('me').catch(() => null)
    updateSettings({
        spotifyAccount: {
            ...getSettings().spotifyAccount!,
            displayName: me?.display_name ?? me?.id ?? null,
            userId: me?.id,
            scopes: result.scope?.split(' ').filter(Boolean),
        },
    })
    log.info('connected')
}

export function disconnect(): void {
    accessToken = null
    updateSettings({ spotifyAccount: null })
    log.info('disconnected')
}

interface Image {
    url: string
    width: number | null
}

interface SpotifyTrack {
    id: string | null
    name: string
    type?: string
    is_playable?: boolean
    is_local?: boolean
    artists: { name: string }[]
    album?: { images: Image[] }
}

interface SpotifyAlbum {
    id: string
    name: string
    album_type?: string
    release_date?: string
    artists: { name: string }[]
    images: Image[]
}

interface SpotifyPlaylist {
    id: string
    name: string
    owner?: { id: string; display_name?: string | null }
    images: Image[] | null
    items?: { total?: number }
    tracks?: { total?: number }
}

interface Paged<T> {
    items: (T | null)[]
    next: string | null
    offset: number
}

/** The smallest picture that's still sharp on a 40px row. */
function thumbnail(images: Image[] | null | undefined): string | null {
    const sorted = [...(images ?? [])].sort((a, b) => (a.width ?? 0) - (b.width ?? 0))
    return (sorted.find((image) => (image.width ?? 640) >= 80) ?? sorted.at(-1))?.url ?? null
}

function toSong(track: SpotifyTrack | null, fallbackImage?: string | null): SearchSong | null {
    // Local files and episodes have no track id Music Bar can play.
    if (!track?.id || track.is_local || (track.type && track.type !== 'track') || track.is_playable === false) return null
    return {
        service: 'spotify',
        id: track.id,
        title: track.name,
        artist: track.artists.map((artist) => artist.name).join(', '),
        kind: 'song',
        thumbnailUrl: thumbnail(track.album?.images) ?? fallbackImage ?? null,
    }
}

const capitalize = (text: string) => text.charAt(0).toUpperCase() + text.slice(1)

function toAlbum(album: SpotifyAlbum | null): SearchCollection | null {
    if (!album?.id) return null
    const year = album.release_date?.slice(0, 4)
    return {
        service: 'spotify',
        kind: 'album',
        id: album.id,
        title: album.name,
        subtitle: [capitalize(album.album_type ?? 'album'), album.artists.map((artist) => artist.name).join(', '), year]
            .filter(Boolean)
            .join(' • '),
        thumbnailUrl: thumbnail(album.images),
    }
}

function toPlaylist(playlist: SpotifyPlaylist | null): SearchCollection | null {
    if (!playlist?.id) return null
    const total = (playlist.items ?? playlist.tracks)?.total
    return {
        service: 'spotify',
        kind: 'playlist',
        id: playlist.id,
        title: playlist.name,
        subtitle: [playlist.owner?.display_name, total !== undefined && `${total} songs`].filter(Boolean).join(' • '),
        thumbnailUrl: thumbnail(playlist.images),
        ownerId: playlist.owner?.id,
    }
}

const nonNull = <T>(items: (T | null)[]): T[] => items.filter((item): item is T => item !== null)

/** Where the next page starts, or null at the end. */
const nextOffset = (page: Paged<unknown> | undefined, size: number): Cursor =>
    page?.next ? String(page.offset + size) : null

// Search can't go past this offset.
const MAX_SEARCH_OFFSET = 1000

/**
 * Where the next page of search results starts. Search's `next` and
 * `total` aren't reliable (for an app like this one, the total grows as it
 * pages), so a full page means there may be more.
 */
const nextSearchOffset = (page: Paged<unknown> | undefined, size: number): Cursor => {
    const next = (page?.offset ?? 0) + size
    return page && page.items.length >= size && next < MAX_SEARCH_OFFSET ? String(next) : null
}

const requireAccount = (what: string) => {
    if (!isConnected()) throw new Error(`Connect your Spotify account in Settings → Spotify to ${what}`)
}

/** Songs, albums and playlists for a query, best first. */
export async function search(query: string): Promise<Extract<SearchResults, { status: 'ok' }>> {
    requireAccount('search Spotify')
    const params = new URLSearchParams({ q: query, type: 'track,album,playlist', limit: String(FIRST_SONGS) })
    const result = await api<{ tracks?: Paged<SpotifyTrack>; albums?: Paged<SpotifyAlbum>; playlists?: Paged<SpotifyPlaylist> }>(
        `search?${params}`,
    )
    return {
        status: 'ok',
        service: 'spotify',
        suggestions: [],
        songs: nonNull((result?.tracks?.items ?? []).map((track) => toSong(track))),
        albums: nonNull((result?.albums?.items ?? []).map(toAlbum)).slice(0, FIRST_COLLECTIONS),
        playlists: nonNull((result?.playlists?.items ?? []).map(toPlaylist)).slice(0, FIRST_COLLECTIONS),
        more: {
            songs: nextSearchOffset(result?.tracks, FIRST_SONGS),
            // Those not shown yet come with the next page; the launcher drops repeats.
            albums: result?.albums && result.albums.items.length > FIRST_COLLECTIONS ? String(FIRST_COLLECTIONS) : null,
            playlists: result?.playlists && result.playlists.items.length > FIRST_COLLECTIONS ? String(FIRST_COLLECTIONS) : null,
        },
    }
}

const KIND_TYPES: Record<SearchKind, 'track' | 'album' | 'playlist'> = { songs: 'track', albums: 'album', playlists: 'playlist' }

/** The next page of one kind; the cursor is the offset to start at. */
export async function searchMore(query: string, kind: SearchKind, cursor: string): Promise<Extract<SearchPage, { status: 'ok' }>> {
    requireAccount('search Spotify')
    const offset = Number(cursor) || 0
    const type = KIND_TYPES[kind]
    if (!type) throw new Error('Invalid search kind')
    const params = new URLSearchParams({ q: query, type, limit: String(PAGE_SIZE), offset: String(offset) })
    const result = await api<{ tracks?: Paged<SpotifyTrack>; albums?: Paged<SpotifyAlbum>; playlists?: Paged<SpotifyPlaylist> }>(
        `search?${params}`,
    )
    const page = result?.[`${type}s`] as Paged<unknown> | undefined
    const items =
        type === 'track'
            ? (result?.tracks?.items ?? []).map((track) => toSong(track))
            : type === 'album'
              ? (result?.albums?.items ?? []).map(toAlbum)
              : (result?.playlists?.items ?? []).map(toPlaylist)
    return { status: 'ok', items: nonNull<SearchSong | SearchCollection>(items), more: nextSearchOffset(page, PAGE_SIZE) }
}

export const SPOTIFY_ID = /^[0-9A-Za-z]{22}$/

function checkCollection(collection: SearchCollection): void {
    if (collection?.service !== 'spotify' || !SPOTIFY_ID.test(collection.id) || !['album', 'playlist'].includes(collection.kind)) {
        throw new Error('Invalid album or playlist')
    }
}

/**
 * An album's or playlist's songs, a page at a time. Spotify only lists a
 * playlist's songs for its owner (and collaborators); others' can still be
 * played whole.
 */
export async function collectionSongs(collection: SearchCollection, cursor: Cursor): Promise<CollectionPage> {
    requireAccount('open albums and playlists')
    checkCollection(collection)
    const params = new URLSearchParams({ limit: String(COLLECTION_PAGE_SIZE), offset: String(Number(cursor) || 0) })
    try {
        if (collection.kind === 'album') {
            const page = await api<Paged<SpotifyTrack>>(`albums/${collection.id}/tracks?${params}`)
            return {
                status: 'ok',
                songs: nonNull((page?.items ?? []).map((track) => toSong(track, collection.thumbnailUrl))),
                more: nextOffset(page ?? undefined, COLLECTION_PAGE_SIZE),
            }
        }
        // Playlist entries hold the track as `item` (formerly `track`).
        const page = await api<Paged<{ item?: SpotifyTrack | null; track?: SpotifyTrack | null }>>(
            `playlists/${collection.id}/items?${params}`,
        )
        return {
            status: 'ok',
            songs: nonNull((page?.items ?? []).map((entry) => toSong(entry?.item ?? entry?.track ?? null))),
            more: nextOffset(page ?? undefined, COLLECTION_PAGE_SIZE),
        }
    } catch (error) {
        if (error instanceof SpotifyApiError && error.status === 403 && collection.kind === 'playlist') {
            const mine = collection.ownerId && collection.ownerId === (await userId())
            return {
                status: 'unavailable',
                message: mine
                    ? 'Reconnect Spotify in Settings → Spotify to see your playlists’ songs. You can still play it.'
                    : 'Spotify only lets Music Bar list songs in your own playlists. You can still play it.',
            }
        }
        throw error
    }
}

/** Adds a track after the current one and any queued before it (Spotify Premium). */
export async function addToQueue(id: string): Promise<void> {
    requireAccount('queue songs')
    await api(`me/player/queue?${new URLSearchParams({ uri: `spotify:track:${id}` })}`, { method: 'POST' })
}

/** Queues every song of an album, or of one of your playlists, in order. */
export async function queueCollection(collection: SearchCollection): Promise<number> {
    checkCollection(collection)
    const songs: SearchSong[] = []
    let cursor: Cursor = null
    do {
        const page = await collectionSongs(collection, cursor)
        if (page.status !== 'ok') throw new Error(page.message.replace(' You can still play it.', ' Play it instead.'))
        songs.push(...page.songs)
        cursor = page.more
    } while (cursor && songs.length < MAX_QUEUED)
    // One at a time: Spotify keeps the order they arrive in.
    for (const song of songs.slice(0, MAX_QUEUED)) await addToQueue(song.id)
    return Math.min(songs.length, MAX_QUEUED)
}

/**
 * The Spotify app on this computer, as a Spotify Connect device: the active
 * one, else the computer named like this one, else any computer. Null when
 * Spotify isn't running.
 */
async function localDevice(): Promise<string | null> {
    const result = await api<{ devices: { id: string | null; name: string; type: string; is_active: boolean; is_restricted?: boolean }[] }>(
        'me/player/devices',
    )
    const devices = (result?.devices ?? []).filter((device) => device.id && !device.is_restricted)
    const computers = devices.filter((device) => device.type.toLowerCase() === 'computer')
    const host = hostname().toLowerCase()
    const device =
        computers.find((device) => device.is_active) ??
        computers.find((device) => device.name.toLowerCase() === host) ??
        computers[0]
    return device?.id ?? null
}

/**
 * Plays on the Spotify app here through the Web API: tracks, or an album or
 * playlist from one of its tracks. Unlike asking the app itself, this leaves
 * its window where it is (in the tray, say). Needs Premium; throws otherwise,
 * or when Spotify isn't running, so the caller can fall back.
 */
export async function play(what: { uris: string[] } | { context: string; offset?: string }): Promise<void> {
    if (!isConnected()) throw new Error('No Spotify account connected')
    const device = await localDevice()
    if (!device) throw new SpotifyApiError('Spotify isn’t running', 404, 'NO_ACTIVE_DEVICE')
    const body =
        'uris' in what
            ? { uris: what.uris }
            : { context_uri: what.context, ...(what.offset && { offset: { uri: what.offset } }) }
    await api(`me/player/play?${new URLSearchParams({ device_id: device })}`, { method: 'PUT', body })
}

/** Saves a track to Liked Songs, unless it's there. */
export async function like(trackId: string): Promise<'liked' | 'alreadyLiked'> {
    requireAccount('like songs')
    if (!SPOTIFY_ID.test(trackId)) throw new Error('Invalid Spotify track id')
    const uris = new URLSearchParams({ uris: `spotify:track:${trackId}` })
    const [saved] = (await api<boolean[]>(`me/library/contains?${uris}`)) ?? []
    if (saved) return 'alreadyLiked'
    await api(`me/library?${uris}`, { method: 'PUT' })
    return 'liked'
}
