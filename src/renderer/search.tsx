import { useEffect, useRef, useState } from 'react'
import { Command } from 'cmdk'
import { ChevronRight, Disc3, ListMusic, Music2, Play, Search } from 'lucide-react'
import {
    isCollection,
    type Cursor,
    type SearchCollection,
    type SearchKind,
    type SearchResults,
    type SearchSong,
} from '../shared/ipc'

// Waits for a pause in typing before asking YouTube Music; each request runs
// a script in the browser and takes about a second.
const SUGGEST_DEBOUNCE_MS = 200

const suggest = (query: string) => window.musicBar.suggest(query)
const search = (query: string) => window.musicBar.search(query)

/** Live suggestions and songs for what is being typed. */
export const useSuggestions = (query: string) => useSearchRequest(query, suggest, SUGGEST_DEBOUNCE_MS)

/**
 * The full search for a submitted query. A new `attempt` runs the same query
 * again, e.g. once the tab it failed in has loaded.
 */
export const useFullSearch = (query: string, attempt = 0) => useSearchRequest(query, search, 0, attempt)

function useSearchRequest(
    query: string,
    request: (query: string) => Promise<SearchResults>,
    debounceMs: number,
    attempt = 0,
) {
    const [settled, setSettled] = useState<{ key: string; results: SearchResults } | null>(null)
    const trimmed = query.trim()
    const key = `${attempt}:${trimmed}`

    useEffect(() => {
        if (!trimmed) return
        let cancelled = false
        const timer = setTimeout(async () => {
            const results = await request(trimmed)
            if (!cancelled) setSettled({ key, results })
        }, debounceMs)
        return () => {
            cancelled = true
            clearTimeout(timer)
        }
    }, [trimmed, key, request, debounceMs])

    // The previous query's results stay up while the next ones load, so the
    // list does not blink empty on every keystroke.
    return {
        results: trimmed ? (settled?.results ?? null) : null,
        loading: trimmed !== '' && settled?.key !== key,
    }
}

export const songValue = (song: SearchSong) => `song:${song.service}:${song.id}`
export const collectionValue = (collection: SearchCollection) => `${collection.kind}:${collection.service}:${collection.id}`
export const moreValue = (kind: SearchKind) => `more:${kind}`
export const showAllValue = (kind: SearchKind) => `all:${kind}`

type Item = SearchSong | SearchCollection
const itemKey = (item: Item) => (isCollection(item) ? collectionValue(item) : songValue(item))

/** Adds a page to a list, leaving out what's already in it. */
function append<T extends Item>(list: T[], page: T[]): T[] {
    const seen = new Set(list.map(itemKey))
    return [...list, ...page.filter((item) => !seen.has(itemKey(item)))]
}

export interface Paged {
    songs: SearchSong[]
    albums: SearchCollection[]
    playlists: SearchCollection[]
    more: Record<SearchKind, Cursor>
    /** The kinds loading their next page now. */
    loading: ReadonlySet<SearchKind>
    /** Loads the next page of a kind; resolves with what it added (nothing while one loads). */
    loadMore(kind: SearchKind): Promise<Item[]>
}

/**
 * Search results that grow as the user goes down: each kind (songs, albums,
 * playlists) loads its next page when asked, and only then. Starts over
 * whenever the results do.
 */
export function usePagedResults(results: SearchResults | null, query: string): Paged | null {
    const ok = results?.status === 'ok' ? results : null
    const [extra, setExtra] = useState<{
        base: SearchResults | null
        songs: SearchSong[]
        albums: SearchCollection[]
        playlists: SearchCollection[]
        more: Record<SearchKind, Cursor> | null
    }>({ base: null, songs: [], albums: [], playlists: [], more: null })
    const [loading, setLoading] = useState<ReadonlySet<SearchKind>>(new Set())
    const loadingRef = useRef(new Set<SearchKind>())
    // Pages that arrive after the results changed are dropped.
    const current = useRef(results)
    current.current = results

    if (!ok) return null
    const fresh = extra.base === results ? extra : { base: results, songs: [], albums: [], playlists: [], more: null }
    const lists = {
        songs: append(ok.songs, fresh.songs),
        albums: append(ok.albums, fresh.albums),
        playlists: append(ok.playlists, fresh.playlists),
    }
    const more = fresh.more ?? ok.more

    const loadMore = async (kind: SearchKind): Promise<Item[]> => {
        const cursor = more[kind]
        if (cursor === null || loadingRef.current.has(kind)) return []
        loadingRef.current.add(kind)
        setLoading(new Set(loadingRef.current))
        try {
            const page = await window.musicBar.searchMore(ok.service, query, kind, cursor)
            if (current.current !== results) return []
            const before = new Set(lists[kind].map(itemKey))
            const added = page.status === 'ok' ? page.items.filter((item) => !before.has(itemKey(item))) : []
            setExtra((previous) => {
                const base = previous.base === results ? previous : { base: results, songs: [], albums: [], playlists: [], more: null }
                return {
                    ...base,
                    [kind]: append(base[kind] as Item[], added),
                    // A failed page ends that kind's list rather than retrying forever.
                    more: { ...(base.more ?? ok.more), [kind]: page.status === 'ok' ? page.more : null },
                }
            })
            return added
        } finally {
            loadingRef.current.delete(kind)
            setLoading(new Set(loadingRef.current))
        }
    }
    return { ...lists, more, loading, loadMore }
}

export interface CollectionView {
    status: 'loading' | 'ok' | 'unavailable' | 'error'
    message: string | null
    songs: SearchSong[]
    more: Cursor
    loadingMore: boolean
    loadMore(): Promise<SearchSong[]>
}

/** An opened album's or playlist's songs, loading a page at a time as the user goes down. */
export function useCollection(collection: SearchCollection | null): CollectionView | null {
    const [view, setView] = useState<{ for: SearchCollection | null } & Omit<CollectionView, 'loadMore' | 'loadingMore'>>({
        for: null,
        status: 'loading',
        message: null,
        songs: [],
        more: null,
    })
    const [loadingMore, setLoadingMore] = useState(false)
    const busy = useRef(false)
    const current = useRef(collection)
    current.current = collection

    useEffect(() => {
        if (!collection) return
        let cancelled = false
        void window.musicBar.collectionSongs(collection, null).then((page) => {
            if (cancelled) return
            setView({
                for: collection,
                status: page.status,
                message: page.status === 'ok' ? null : page.message,
                songs: page.status === 'ok' ? page.songs : [],
                more: page.status === 'ok' ? page.more : null,
            })
        })
        return () => {
            cancelled = true
        }
    }, [collection])

    if (!collection) return null
    const shown = view.for === collection ? view : { for: collection, status: 'loading' as const, message: null, songs: [], more: null }
    const loadMore = async (): Promise<SearchSong[]> => {
        if (shown.status !== 'ok' || !shown.more || busy.current) return []
        busy.current = true
        setLoadingMore(true)
        try {
            const page = await window.musicBar.collectionSongs(collection, shown.more)
            if (current.current !== collection) return []
            const before = new Set(shown.songs.map(songValue))
            const added = page.status === 'ok' ? page.songs.filter((song) => !before.has(songValue(song))) : []
            setView((previous) =>
                previous.for === collection
                    ? { ...previous, songs: [...previous.songs, ...added], more: page.status === 'ok' ? page.more : null }
                    : previous,
            )
            return added
        } finally {
            busy.current = false
            setLoadingMore(false)
        }
    }
    return { ...shown, loadingMore, loadMore }
}
export const searchValue = (query: string) => `search:${query}`

export function SearchRow({ query, label, onSelect }: { query: string; label: string; onSelect: () => void }) {
    return (
        <Command.Item
            value={searchValue(query)}
            onSelect={onSelect}
            className="flex h-12 items-center gap-3 rounded-md px-2 data-[selected=false]:hover:bg-white/[0.04] data-[selected=true]:bg-white/[0.08]"
        >
            <span className="flex size-9 shrink-0 items-center justify-center rounded-full bg-highlight text-subdued">
                <Search className="size-[18px]" strokeWidth={2.25} />
            </span>
            <span className="truncate text-[15px] font-semibold">{label}</span>
        </Command.Item>
    )
}

export function SongRow({ song, onSelect }: { song: SearchSong; onSelect: () => void }) {
    const [thumbnailFailed, setThumbnailFailed] = useState(false)
    return (
        <Command.Item
            value={songValue(song)}
            onSelect={onSelect}
            className="group flex h-14 items-center gap-3 rounded-md px-2 data-[selected=false]:hover:bg-white/[0.04] data-[selected=true]:bg-white/[0.08]"
        >
            <span className="relative size-10 shrink-0 overflow-hidden rounded">
                {song.thumbnailUrl && !thumbnailFailed ? (
                    <img
                        src={song.thumbnailUrl}
                        alt=""
                        onError={() => setThumbnailFailed(true)}
                        className="size-full object-cover"
                    />
                ) : (
                    <span className="flex size-full items-center justify-center bg-highlight">
                        <Music2 className="size-4 text-subdued" />
                    </span>
                )}
                {/* A play glyph over the art on the selected row, like Spotify's hover state. */}
                <span className="absolute inset-0 flex items-center justify-center bg-black/55 opacity-0 transition-opacity group-data-[selected=true]:opacity-100">
                    <Play className="size-4 text-white" fill="currentColor" strokeWidth={0} />
                </span>
            </span>
            <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold">{song.title}</span>
                <span className="flex items-center gap-1.5 truncate text-[13px] font-medium text-subdued">
                    {song.kind === 'video' && (
                        <span className="shrink-0 rounded-sm bg-white/20 px-1 text-[9px] leading-4 font-extrabold tracking-wide text-white/85">
                            VIDEO
                        </span>
                    )}
                    <span className="truncate">{song.artist}</span>
                </span>
            </span>
        </Command.Item>
    )
}

/** A non-selectable status line inside the list. */
export function ListNote({ children }: { children: string }) {
    return <div className="px-2 py-3 text-sm font-medium text-subdued">{children}</div>
}

/** An album or playlist in search results: ↵ opens it. */
export function CollectionRow({ collection, onSelect }: { collection: SearchCollection; onSelect: () => void }) {
    const [thumbnailFailed, setThumbnailFailed] = useState(false)
    const Icon = collection.kind === 'album' ? Disc3 : ListMusic
    return (
        <Command.Item
            value={collectionValue(collection)}
            onSelect={onSelect}
            className="group flex h-14 items-center gap-3 rounded-md px-2 data-[selected=false]:hover:bg-white/[0.04] data-[selected=true]:bg-white/[0.08]"
        >
            <span className="relative size-10 shrink-0 overflow-hidden rounded">
                {collection.thumbnailUrl && !thumbnailFailed ? (
                    <img src={collection.thumbnailUrl} alt="" onError={() => setThumbnailFailed(true)} className="size-full object-cover" />
                ) : (
                    <span className="flex size-full items-center justify-center bg-highlight">
                        <Icon className="size-4 text-subdued" />
                    </span>
                )}
            </span>
            <span className="min-w-0 flex-1">
                <span className="block truncate text-[15px] font-semibold">{collection.title}</span>
                <span className="flex items-center gap-1.5 truncate text-[13px] font-medium text-subdued">
                    <span className="shrink-0 rounded-sm bg-white/20 px-1 text-[9px] leading-4 font-extrabold tracking-wide text-white/85">
                        {collection.kind === 'album' ? 'ALBUM' : 'PLAYLIST'}
                    </span>
                    <span className="truncate">{collection.subtitle}</span>
                </span>
            </span>
            <ChevronRight className="size-4 shrink-0 text-faint group-data-[selected=true]:text-subdued" />
        </Command.Item>
    )
}

/**
 * The end of a list that has more: reaching it (with the arrow keys, a click,
 * or by scrolling down to it) loads the next page. Only scrolling counts, so
 * a short list whose end shows from the start doesn't load more by itself.
 * The arrow keys are App's: the selection landing here loads too.
 */
export function MoreRow({ value, label, loading, onLoad }: { value: string; label: string; loading: boolean; onLoad: () => void }) {
    const ref = useRef<HTMLDivElement>(null)
    const load = useRef(onLoad)
    load.current = onLoad
    useEffect(() => {
        const row = ref.current
        if (!row) return
        const list = row.closest('[cmdk-list]')
        if (!list) return
        const onScroll = () => {
            const bottom = list.getBoundingClientRect().bottom
            if (row.getBoundingClientRect().top < bottom) load.current()
        }
        list.addEventListener('scroll', onScroll, { passive: true })
        return () => list.removeEventListener('scroll', onScroll)
    }, [])
    return (
        <Command.Item
            ref={ref}
            value={value}
            onSelect={onLoad}
            className="flex h-10 items-center gap-3 rounded-md px-2 text-[13px] font-semibold text-subdued data-[selected=false]:hover:bg-white/[0.04] data-[selected=true]:bg-white/[0.08]"
        >
            {loading ? (
                <span className="ml-3 size-3.5 animate-spin rounded-full border-2 border-white/20 border-t-white" />
            ) : (
                <ChevronRight className="ml-3 size-3.5 rotate-90" />
            )}
            <span className="ml-3">{loading ? 'Loading…' : label}</span>
        </Command.Item>
    )
}
