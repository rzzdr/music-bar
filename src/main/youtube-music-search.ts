import { isCollection, type CollectionPage, type Cursor, type SearchCollection, type SearchKind, type SearchPage, type SearchResults, type SearchSong } from '../shared/ipc'
import { defaultTab, evaluateAsyncInTab, INNERTUBE_JS, tabsUnavailableMessage } from './youtube-music'
import { describe, logger } from './log'

// Search goes through YouTube Music's own internal API (the endpoints its
// search box calls), run inside a YT Music tab so requests carry the user's
// session and results match what the page would show. Nothing visible
// changes in the tab.

const log = logger('search')

const MAX_SUGGESTIONS = 3
const MAX_SONGS = 5
// Albums and playlists in the first results; more come as the user goes down.
const MAX_COLLECTIONS = 4

// Search filters, as the search page's chips (Songs, Albums, Featured and
// Community playlists) carry them. A filtered search lists one kind and
// pages through it.
const FILTERS = {
    songs: 'EgWKAQIIAWoSEAUQCRADEAQQDhAKEBAQFRAR',
    albums: 'EgWKAQIYAWoSEAUQCRADEAQQDhAKEBAQFRAR',
    featuredPlaylists: 'EgeKAQQoADgBahIQBRAJEAMQBBAOEAoQEBAVEBE%3D',
    communityPlaylists: 'EgeKAQQoAEABahIQBRAJEAMQBBAOEAoQEBAVEBE%3D',
}

/** Async function body that POSTs to an InnerTube endpoint and returns the response text. */
function innerTubeRequest(endpoint: string, payload: Record<string, unknown>): string {
    return `${INNERTUBE_JS} return await innerTube(${JSON.stringify(endpoint)}, ${JSON.stringify(payload)});`
}

async function requestInTab(endpoint: string, payload: Record<string, unknown>): Promise<unknown> {
    const tab = await defaultTab()
    if (!tab) throw new Error(tabsUnavailableMessage())
    return JSON.parse(await evaluateAsyncInTab(tab, innerTubeRequest(endpoint, payload)))
}

const NO_MORE: Record<SearchKind, Cursor> = { songs: null, albums: null, playlists: null }

export async function suggest(query: string): Promise<SearchResults> {
    return run(query, async (input) => {
        const response = (await requestInTab('music/get_search_suggestions', { input })) as SuggestionsResponse
        const sections = response.contents?.map((content) => content.searchSuggestionsSectionRenderer) ?? []
        const items = sections.flatMap((section) => section?.contents ?? [])
        const suggestions = items.flatMap((item) => {
            const renderer = item.searchSuggestionRenderer ?? item.historySuggestionRenderer
            const text = renderer?.navigationEndpoint?.searchEndpoint?.query ?? joinRuns(renderer?.suggestion)
            return text ? [text] : []
        })
        const results = items.flatMap((item) =>
            item.musicResponsiveListItemRenderer ? [parseListItem(item.musicResponsiveListItemRenderer, true)] : [],
        )
        // While typing, a taste of each; ↵ runs the full search, which pages.
        return { status: 'ok', service: 'youtube-music', suggestions: suggestions.slice(0, MAX_SUGGESTIONS), ...split(results), more: NO_MORE }
    })
}

export async function search(query: string): Promise<SearchResults> {
    return run(query, async (searchQuery) => {
        const response = (await requestInTab('search', { query: searchQuery })) as SearchResponse
        const sections =
            response.contents?.tabbedSearchResultsRenderer?.tabs?.[0]?.tabRenderer?.content?.sectionListRenderer
                ?.contents ?? []
        // Page order: the big top-result card (only sometimes there), then one
        // section per result. Profiles, artists and podcasts drop out.
        const results = sections.flatMap((section): Result[] => {
            if (section.musicCardShelfRenderer) return [parseCard(section.musicCardShelfRenderer)]
            const items = section.itemSectionRenderer?.contents ?? section.musicShelfRenderer?.contents ?? []
            return items.map((item) =>
                item.musicResponsiveListItemRenderer ? parseListItem(item.musicResponsiveListItemRenderer, true) : null,
            )
        })
        // More of each kind starts a filtered search from its beginning; the
        // launcher drops what it already shows.
        return { status: 'ok', service: 'youtube-music', suggestions: [], ...split(results), more: { songs: '', albums: '', playlists: '' } }
    })
}

type Result = SearchSong | SearchCollection | null

/** Songs, albums and playlists from a mix, without duplicates, the first few of each. */
function split(results: Result[]): { songs: SearchSong[]; albums: SearchCollection[]; playlists: SearchCollection[] } {
    const items = unique(results)
    return {
        songs: items.filter((item): item is SearchSong => !isCollection(item)).slice(0, MAX_SONGS),
        albums: items.filter((item): item is SearchCollection => isCollection(item) && item.kind === 'album').slice(0, MAX_COLLECTIONS),
        playlists: items
            .filter((item): item is SearchCollection => isCollection(item) && item.kind === 'playlist')
            .slice(0, MAX_COLLECTIONS),
    }
}

function unique<T extends SearchSong | SearchCollection>(results: (T | null)[]): T[] {
    const seen = new Set<string>()
    return results.filter((item): item is T => {
        if (!item || seen.has(item.id)) return false
        seen.add(item.id)
        return true
    })
}

/**
 * The next page of one kind of result. The cursor is '' to start, else
 * InnerTube's continuation token. Playlists run through the featured ones
 * (YouTube Music's own) and then the community's, so their cursor says
 * which: 'f:…' or 'c:…'.
 */
export async function searchMore(query: string, kind: SearchKind, cursor: string): Promise<SearchPage> {
    const trimmed = typeof query === 'string' ? query.trim() : ''
    if (!trimmed || typeof cursor !== 'string' || !Object.hasOwn(NO_MORE, kind)) return { status: 'ok', items: [], more: null }
    try {
        let filter: string = kind === 'songs' ? FILTERS.songs : FILTERS.albums
        let token = cursor
        let community = false
        if (kind === 'playlists') {
            community = cursor.startsWith('c:')
            filter = community ? FILTERS.communityPlaylists : FILTERS.featuredPlaylists
            token = cursor.replace(/^[fc]:/, '')
        }
        const response = await requestInTab('search', token ? { continuation: token } : { query: trimmed, params: filter })
        const { items, next } = listPage(response, false)
        let more: Cursor = next
        if (kind === 'playlists') more = next ? `${community ? 'c' : 'f'}:${next}` : community ? null : 'c:'
        return { status: 'ok', items: unique(items), more }
    } catch (error) {
        log.warn(`more search results failed: ${describe(error)}`)
        return { status: 'error', message: describe(error) }
    }
}

/**
 * An album's or playlist's songs: its page (browse), then the next ones
 * through the continuation token at the end of each.
 */
export async function collectionSongs(collection: SearchCollection, cursor: Cursor): Promise<CollectionPage> {
    if (!BROWSE_ID.test(collection?.id ?? '')) return { status: 'error', message: 'Invalid album or playlist' }
    try {
        const response = await requestInTab('browse', cursor ? { continuation: cursor } : { browseId: collection.id })
        const { items, next } = listPage(response, false, collection)
        return { status: 'ok', songs: unique(items).filter((item): item is SearchSong => !isCollection(item)), more: next }
    } catch (error) {
        log.warn(`opening an album or playlist failed: ${describe(error)}`)
        return { status: 'error', message: describe(error) }
    }
}

export const BROWSE_ID = /^(MPREb_|VL)[\w-]+$/

/**
 * Every list item in a response, wherever the page nests it, and the token
 * for the next page: a continuation item at the end of the list, or the
 * shelf's next-continuation (not the page's, which only adds sections).
 */
function listPage(response: unknown, labeled: boolean, collection?: SearchCollection): { items: Result[]; next: Cursor } {
    const items: Result[] = []
    let next: Cursor = null
    const walk = (node: unknown, key?: string): void => {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) return node.forEach((child) => walk(child))
        const object = node as Record<string, unknown>
        if (object.musicResponsiveListItemRenderer) {
            items.push(parseListItem(object.musicResponsiveListItemRenderer as ListItemRenderer, labeled, collection))
            return
        }
        const token = (object.continuationItemRenderer as ContinuationItem | undefined)?.continuationEndpoint?.continuationCommand?.token
        if (token) next = token
        if (key === 'musicShelfRenderer' || key === 'musicShelfContinuation' || key === 'musicPlaylistShelfRenderer') {
            const shelfToken = (object.continuations as { nextContinuationData?: { continuation?: string } }[] | undefined)?.[0]
                ?.nextContinuationData?.continuation
            if (shelfToken) next = shelfToken
        }
        for (const [childKey, child] of Object.entries(object)) walk(child, childKey)
    }
    walk(response)
    return { items, next }
}

async function run(query: string, perform: (query: string) => Promise<SearchResults>): Promise<SearchResults> {
    const trimmed = typeof query === 'string' ? query.trim() : ''
    if (!trimmed) return { status: 'ok', service: 'youtube-music', suggestions: [], songs: [], albums: [], playlists: [], more: NO_MORE }
    try {
        return await perform(trimmed)
    } catch (error) {
        // The query stays out of the log.
        log.warn(`search failed: ${describe(error)}`)
        return { status: 'error', message: describe(error) }
    }
}

/**
 * A song, album or playlist; null for anything else (artists, profiles,
 * podcasts). Kinds are told apart by ids and page types, never by the
 * localized labels. `labeled`: the subtitle starts with the type ("Song •
 * …"), as in mixed results; filtered results and lists leave it out.
 * Inside an album or playlist, songs without an artist or picture take the
 * collection's.
 */
function parseListItem(item: ListItemRenderer, labeled: boolean, collection?: SearchCollection): Result {
    const columns = item.flexColumns?.map((column) => column.musicResponsiveListItemFlexColumnRenderer?.text) ?? []
    const thumbnail = largestThumbnail(item.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails)
    const browse = item.navigationEndpoint?.browseEndpoint
    if (browse) return parseCollection(browse, joinRuns(columns[0]), columns[1], thumbnail, item.overlay, labeled)

    const videoId = item.playlistItemData?.videoId
    const endpoint =
        item.overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
            ?.watchEndpoint ??
        item.navigationEndpoint?.watchEndpoint ??
        columns[0]?.runs?.[0]?.navigationEndpoint?.watchEndpoint
    // An album's tracks are its songs, even where YouTube Music plays them as
    // their music videos (it does signed out); in a playlist, an unlabeled
    // item is a song too.
    const kind = collection?.kind === 'album' ? 'song' : (songKind(endpoint) ?? (collection && videoId ? 'song' : null))
    if (!videoId || !kind) return null
    const artist = collection ? joinRuns(columns[1]) || collectionArtist(collection) : artistFromSubtitle(columns[1], labeled)
    return {
        service: 'youtube-music',
        id: videoId,
        title: joinRuns(columns[0]),
        artist,
        kind,
        thumbnailUrl: thumbnail ?? collection?.thumbnailUrl ?? null,
    }
}

function parseCard(card: CardShelfRenderer): Result {
    const navigation = card.title?.runs?.[0]?.navigationEndpoint
    const thumbnail = largestThumbnail(card.thumbnail?.musicThumbnailRenderer?.thumbnail?.thumbnails)
    if (navigation?.browseEndpoint) {
        return parseCollection(navigation.browseEndpoint, joinRuns(card.title), card.subtitle, thumbnail, undefined, true)
    }
    const endpoint = navigation?.watchEndpoint
    const kind = songKind(endpoint)
    if (!endpoint?.videoId || !kind) return null
    return {
        service: 'youtube-music',
        id: endpoint.videoId,
        title: joinRuns(card.title),
        artist: artistFromSubtitle(card.subtitle, true),
        kind,
        thumbnailUrl: thumbnail,
    }
}

const COLLECTION_PAGES: Record<string, SearchCollection['kind']> = {
    MUSIC_PAGE_TYPE_ALBUM: 'album',
    MUSIC_PAGE_TYPE_PLAYLIST: 'playlist',
}

function parseCollection(
    browse: BrowseEndpoint,
    title: string,
    subtitle: Runs | undefined,
    thumbnailUrl: string | null,
    overlay: ListItemRenderer['overlay'],
    labeled: boolean,
): SearchCollection | null {
    const kind = COLLECTION_PAGES[browse.browseEndpointContextSupportedConfigs?.browseEndpointContextMusicConfig?.pageType ?? '']
    if (!kind || !browse.browseId || !BROWSE_ID.test(browse.browseId)) return null
    const play = overlay?.musicItemThumbnailOverlayRenderer?.content?.musicPlayButtonRenderer?.playNavigationEndpoint
    const playlistId =
        play?.watchPlaylistEndpoint?.playlistId ??
        play?.watchEndpoint?.playlistId ??
        (browse.browseId.startsWith('VL') ? browse.browseId.slice(2) : undefined)
    // An album's first part says what it is (Album, Single, EP), which is
    // worth keeping; a playlist's in a mix just says "Playlist".
    const parts = joinRuns(subtitle).split(' • ')
    return {
        service: 'youtube-music',
        kind,
        id: browse.browseId,
        playlistId,
        title,
        subtitle: (labeled && kind === 'playlist' ? parts.slice(1) : parts).join(' • '),
        thumbnailUrl,
    }
}

/** An album's artist, from its subtitle ("Album • Artist • 2001"). */
const collectionArtist = (collection: SearchCollection) =>
    collection.kind === 'album' ? (collection.subtitle.split(' • ')[1] ?? '') : ''

/** Songs are "ATV" (audio track) items; music and user videos count too. */
function songKind(endpoint: WatchEndpoint | undefined): SearchSong['kind'] | null {
    const type = endpoint?.watchEndpointMusicSupportedConfigs?.watchEndpointMusicConfig?.musicVideoType
    if (!endpoint?.videoId || !type || type === 'MUSIC_VIDEO_TYPE_PODCAST_EPISODE') return null
    return type === 'MUSIC_VIDEO_TYPE_ATV' ? 'song' : 'video'
}

/**
 * The artist from a subtitle: "Song • Artist & Artist • 12m plays" in a mix
 * (labeled), "Artist • Album • 3:21" in a filtered list.
 */
function artistFromSubtitle(subtitle: Runs | undefined, labeled: boolean): string {
    // Artists with an empty name leave a stray ", ," behind.
    return (joinRuns(subtitle).split('•')[labeled ? 1 : 0] ?? '').replace(/(,\s*)+,/g, ',').trim()
}

function joinRuns(text: Runs | undefined): string {
    return text?.runs?.map((run) => run.text).join('') ?? ''
}

function largestThumbnail(thumbnails: Thumbnail[] | undefined): string | null {
    if (!thumbnails?.length) return null
    return thumbnails.reduce((largest, next) => (next.width > largest.width ? next : largest)).url
}

// The slices of InnerTube's response shapes this file reads.

interface Runs {
    runs?: { text: string; navigationEndpoint?: { watchEndpoint?: WatchEndpoint; browseEndpoint?: BrowseEndpoint } }[]
}

interface BrowseEndpoint {
    browseId?: string
    browseEndpointContextSupportedConfigs?: { browseEndpointContextMusicConfig?: { pageType?: string } }
}

interface ContinuationItem {
    continuationEndpoint?: { continuationCommand?: { token?: string } }
}

interface WatchEndpoint {
    videoId?: string
    playlistId?: string
    watchEndpointMusicSupportedConfigs?: { watchEndpointMusicConfig?: { musicVideoType?: string } }
}

interface Thumbnail {
    url: string
    width: number
}

interface ThumbnailRenderer {
    musicThumbnailRenderer?: { thumbnail?: { thumbnails?: Thumbnail[] } }
}

interface ListItemRenderer {
    flexColumns?: { musicResponsiveListItemFlexColumnRenderer?: { text?: Runs } }[]
    playlistItemData?: { videoId?: string }
    navigationEndpoint?: { watchEndpoint?: WatchEndpoint; browseEndpoint?: BrowseEndpoint }
    overlay?: {
        musicItemThumbnailOverlayRenderer?: {
            content?: {
                musicPlayButtonRenderer?: {
                    playNavigationEndpoint?: { watchEndpoint?: WatchEndpoint; watchPlaylistEndpoint?: { playlistId?: string } }
                }
            }
        }
    }
    thumbnail?: ThumbnailRenderer
}

interface CardShelfRenderer {
    title?: Runs
    subtitle?: Runs
    thumbnail?: ThumbnailRenderer
}

interface SuggestionRenderer {
    suggestion?: Runs
    navigationEndpoint?: { searchEndpoint?: { query?: string } }
}

interface SuggestionsResponse {
    contents?: {
        searchSuggestionsSectionRenderer?: {
            contents?: {
                searchSuggestionRenderer?: SuggestionRenderer
                historySuggestionRenderer?: SuggestionRenderer
                musicResponsiveListItemRenderer?: ListItemRenderer
            }[]
        }
    }[]
}

interface SearchResponse {
    contents?: {
        tabbedSearchResultsRenderer?: {
            tabs?: {
                tabRenderer?: {
                    content?: {
                        sectionListRenderer?: {
                            contents?: {
                                musicCardShelfRenderer?: CardShelfRenderer
                                itemSectionRenderer?: { contents?: { musicResponsiveListItemRenderer?: ListItemRenderer }[] }
                                musicShelfRenderer?: { contents?: { musicResponsiveListItemRenderer?: ListItemRenderer }[] }
                            }[]
                        }
                    }
                }
            }[]
        }
    }
}
