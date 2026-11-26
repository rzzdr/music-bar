import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { Command } from 'cmdk'
import { ChevronRight, ExternalLink, Globe, MousePointerClick, Pause, Play, Radio, RefreshCw, Repeat1, Search, Settings } from 'lucide-react'
import {
    isCollection,
    isSpotify,
    type BrowserName,
    type BrowserState,
    type BrowserStatus,
    type PlayerControl,
    type SearchCollection,
    type SearchKind,
    type SearchSong,
} from '../shared/ipc'
import {
    BROWSER_NAMES,
    canLoop,
    canStartRadio,
    errorMessage,
    NowPlaying,
    playerName,
    useArtwork,
    useNowPlaying,
    WAITING,
} from './now-playing'
import {
    CollectionRow,
    collectionValue,
    ListNote,
    MoreRow,
    moreValue,
    SearchRow,
    showAllValue,
    SongRow,
    searchValue,
    songValue,
    useCollection,
    useFullSearch,
    usePagedResults,
    useSuggestions,
} from './search'
import markUrl from '../../assets/mark.svg'
import { hasModifier, isMac, keys, SCRIPTING_SETUP } from './platform'

const PLAY_PAUSE_COMMAND = 'Play or Pause'
const LOOP_COMMAND = 'Loop Current Song'
const RADIO_COMMAND = 'Start Radio'
// The opened album's or playlist's "Play" row, and the row that loads more of its songs.
const PLAY_COLLECTION = 'collection:play'
const MORE_IN_COLLECTION = 'more:collection'
const SEARCH_KINDS: SearchKind[] = ['songs', 'albums', 'playlists']
// How many of each kind the full search's summary shows.
const SUMMARY: Record<SearchKind, number> = { songs: 5, albums: 4, playlists: 4 }

const NOTICE_MS = 2500

const BROWSER_STATES: Record<BrowserState, { label: string; problem: string | null }> = {
    connected: { label: 'Connected', problem: null },
    'no-tab': { label: 'No tab', problem: null },
    'needs-setup': { label: 'Needs setup', problem: 'needs setup' },
    'needs-permission': { label: 'Needs permission', problem: 'needs permission' },
    'needs-extension': { label: 'Needs extension', problem: 'needs the extension' },
    error: { label: 'Error', problem: "can't be reached" },
}

/** What to tell the user about a browser, including how to fix it. */
function describeBrowser({ state, message }: BrowserStatus): string {
    switch (state) {
        case 'connected':
            return 'YouTube Music is connected'
        case 'no-tab':
            return 'No YouTube Music tab open'
        case 'needs-setup':
            return isMac
                ? 'Turn on View → Developer → Allow JavaScript from Apple Events'
                : 'Turn on Allow User Scripts for the Music Bar extension'
        case 'needs-permission':
            return 'Allow Music Bar in System Settings → Privacy & Security → Automation'
        case 'needs-extension':
            return 'Add the Music Bar extension to it'
        case 'error':
            return message ?? 'Something went wrong'
    }
}

// ⌘R is free: the app menu has no Reload item, and Linux has no menu (see index.ts).
const SHORTCUTS: Record<string, 'loop' | 'radio' | PlayerControl> = { o: 'loop', r: 'radio', h: 'previous', l: 'next' }

export default function App() {
    const [query, setQuery] = useState('')
    // The query whose full search is on screen; null while typing.
    const [submitted, setSubmitted] = useState<string | null>(null)
    const [selected, setSelected] = useState(PLAY_PAUSE_COMMAND)
    // Brief confirmation shown in the footer, e.g. after queueing a song.
    const [notice, setNotice] = useState<string | null>(null)
    const inputRef = useRef<HTMLInputElement>(null)
    const nowPlaying = useNowPlaying({ notify: setNotice })
    const track = nowPlaying.state?.status === 'track' ? nowPlaying.state.track : null
    const isLooping = track?.repeatMode === 'ONE'
    // Song-only commands (loop, radio) are unavailable while an ad plays.
    const isAd = track?.isAd ?? false
    const artwork = useArtwork(track?.artworkUrl ?? null)

    const trimmed = query.trim()
    // The tab searches run in was unloaded by its browser: its scripts time
    // out, so search offers to load it first.
    const tabUnloaded = nowPlaying.state?.status === 'unloaded'
    // Bumped to run the same full search again once the tab has loaded.
    const [searchAttempt, setSearchAttempt] = useState(0)
    // No suggestions without a usable YouTube Music tab to ask; the rows offer to open or load one.
    const live = useSuggestions(submitted === null && !nowPlaying.needsTab && !tabUnloaded ? query : '')
    const full = useFullSearch(submitted ?? '', searchAttempt)
    // The full search grows a page at a time as the user goes down it.
    const loaded = usePagedResults(full.results, submitted ?? '')
    // An album or playlist the user opened from the results: its songs
    // replace the list until esc goes back.
    const [opened, setOpened] = useState<SearchCollection | null>(null)
    const openedSongs = useCollection(opened)
    // One kind of result on its own ("Show all songs"), loading more as the
    // user goes down; null shows the summary of each.
    const [showing, setShowing] = useState<SearchKind | null>(null)
    // The summary shows the first few of each kind, however many have loaded.
    const paged = loaded && {
        ...loaded,
        songs: showing === null ? loaded.songs.slice(0, SUMMARY.songs) : loaded.songs,
        albums: showing === null ? loaded.albums.slice(0, SUMMARY.albums) : loaded.albums,
        playlists: showing === null ? loaded.playlists.slice(0, SUMMARY.playlists) : loaded.playlists,
    }

    const reset = () => {
        setQuery('')
        setSubmitted(null)
        setOpened(null)
        setShowing(null)
        setSelected(PLAY_PAUSE_COMMAND)
    }

    useEffect(
        () =>
            window.musicBar.onShown(() => {
                reset()
                inputRef.current?.focus()
            }),
        [],
    )

    // A downloaded update waiting for a restart (src/main/updater.ts), asked
    // for on every open.
    const [update, setUpdate] = useState<string | null>(null)
    // Counts opens, to restart the update mark's animation on each.
    const [opens, setOpens] = useState(0)
    useEffect(() => {
        const refresh = () => void window.musicBar.getUpdate().then(setUpdate)
        refresh()
        // An update can finish downloading while the launcher is open.
        const stopReady = window.musicBar.onUpdateReady(refresh)
        const stopShown = window.musicBar.onShown(() => {
            refresh()
            setOpens((count) => count + 1)
        })
        return () => {
            stopReady()
            stopShown()
        }
    }, [])

    // Land on the first song (or album, or playlist) once a full search comes back.
    const firstResult =
        full.results?.status === 'ok'
            ? (full.results.songs[0] ?? full.results.albums[0] ?? full.results.playlists[0])
            : undefined
    useEffect(() => {
        if (firstResult) setSelected(isCollection(firstResult) ? collectionValue(firstResult) : songValue(firstResult))
    }, [firstResult])

    const changeQuery = (next: string) => {
        setQuery(next)
        setSubmitted(null)
        setOpened(null)
        setShowing(null)
        setSelected(next.trim() ? searchValue(next.trim()) : PLAY_PAUSE_COMMAND)
    }

    const submit = (searchQuery: string) => {
        setQuery(searchQuery)
        setSubmitted(searchQuery)
        setShowing(null)
    }

    const liveResults = live.results?.status === 'ok' ? live.results : null
    const songsOnScreen = opened
        ? (openedSongs?.songs ?? [])
        : submitted === null
          ? (liveResults?.songs ?? [])
          : showing && showing !== 'songs'
            ? []
            : (paged?.songs ?? [])
    const collectionsOnScreen = opened
        ? []
        : submitted === null
          ? [...(liveResults?.albums ?? []), ...(liveResults?.playlists ?? [])]
          : showing === 'songs'
            ? []
            : [...(showing !== 'playlists' ? (paged?.albums ?? []) : []), ...(showing !== 'albums' ? (paged?.playlists ?? []) : [])]
    const selectedSong = songsOnScreen.find((song) => songValue(song) === selected)
    // An album or playlist row, or, inside one, its "Play" row.
    const selectedCollection =
        opened && selected === PLAY_COLLECTION ? opened : collectionsOnScreen.find((item) => collectionValue(item) === selected)

    /**
     * Shows all of one kind of result, from where the summary left off: the
     * next page loads, and the selection moves on to its first.
     */
    const showAll = (kind: SearchKind) => {
        if (!loaded) return
        setShowing(kind)
        // Already loaded (shown before): straight on to the next one.
        const next = (loaded[kind] as (SearchSong | SearchCollection)[])[SUMMARY[kind]]
        if (next) setSelected(isCollection(next) ? collectionValue(next) : songValue(next))
        else setSelected(moreValue(kind))
    }

    /** Opens an album or playlist from the results; esc comes back to its row. */
    const openCollection = (collection: SearchCollection) => {
        setOpened(collection)
        setSelected(PLAY_COLLECTION)
    }

    /** Plays an album or playlist, from the start or from one of its songs, then shows the card. */
    const playCollection = (collection: SearchCollection, from?: SearchSong) => {
        if (from) void nowPlaying.playNow(from, () => window.musicBar.playCollection(collection, from))
        else {
            window.musicBar.playCollection(collection).catch((error) => setNotice(errorMessage(error)))
        }
        reset()
    }

    // Queueing a whole album adds its songs one by one (Spotify), so presses
    // while one is queueing are ignored.
    const queueingCollection = useRef(false)
    const queueCollection = async (collection: SearchCollection) => {
        if (queueingCollection.current) return
        queueingCollection.current = true
        setNotice(`Queueing “${collection.title}”…`)
        try {
            await window.musicBar.queueCollection(collection)
            setNotice(`“${collection.title}” will play next`)
        } catch (error) {
            setNotice(errorMessage(error))
        } finally {
            queueingCollection.current = false
        }
    }

    /**
     * Reaching a "More" row with the arrow keys loads the next page and moves
     * on to its first new item, so going down just keeps going.
     */
    const loadMore = async (value: string, load: () => Promise<(SearchSong | SearchCollection)[]>) => {
        const added = await load()
        const first = added[0]
        if (first) setSelected((current) => (current === value ? (isCollection(first) ? collectionValue(first) : songValue(first)) : current))
    }
    useEffect(() => {
        if (selected === MORE_IN_COLLECTION && openedSongs) void loadMore(selected, openedSongs.loadMore)
        const kind = SEARCH_KINDS.find((candidate) => moreValue(candidate) === selected)
        if (kind && kind === showing && paged && !opened) void loadMore(selected, () => paged.loadMore(kind))
        // Runs when the selection lands on a "More" row.
    }, [selected])

    // A list that just ran out takes its "More" row away: the selection
    // moves to its last item rather than wherever cmdk would put it.
    const moreLeft = `${openedSongs?.more ?? ''}|${paged ? SEARCH_KINDS.map((kind) => paged.more[kind]).join('|') : ''}`
    useEffect(() => {
        const last = (items: (SearchSong | SearchCollection)[]) => {
            const item = items.at(-1)
            if (item) setSelected(isCollection(item) ? collectionValue(item) : songValue(item))
        }
        if (selected === MORE_IN_COLLECTION && openedSongs && openedSongs.more === null) last(openedSongs.songs)
        const kind = SEARCH_KINDS.find((candidate) => moreValue(candidate) === selected)
        if (kind && paged && paged.more[kind] === null) last(paged[kind])
    }, [moreLeft])

    useEffect(() => {
        if (!notice) return
        const timer = setTimeout(() => setNotice(null), NOTICE_MS)
        return () => clearTimeout(timer)
    }, [notice])

    const queueNext = async (song: SearchSong) => {
        try {
            await window.musicBar.playNext(song)
            setNotice(`“${song.title}” will play next`)
        } catch (error) {
            // Spotify's reasons are worth reading: no account connected, not Premium.
            setNotice(song.service === 'spotify' ? errorMessage(error) : `Couldn't queue “${song.title}”`)
        }
    }

    const play = (song: SearchSong) => {
        void nowPlaying.playNow(song)
        // Back to the now-playing card, which picks up the new song.
        reset()
    }

    // Debounced inside nowPlaying.startRadio, so the row, ⌘R and repeats of
    // either start one radio.
    const startRadio = () => {
        // Waits for the state to catch up; nowPlaying runs it then.
        if (nowPlaying.syncing) return nowPlaying.startRadio()
        if (!canStartRadio(track)) return
        nowPlaying.startRadio()
        setNotice(`Starting a radio from “${track!.title}”`)
    }

    const handleKeyDown = (event: KeyboardEvent) => {
        // ↓ on a "More" row waits for the page it's loading, rather than
        // wrapping round to the top of the list.
        const loadingHere =
            (selected === MORE_IN_COLLECTION && openedSongs?.loadingMore) ||
            SEARCH_KINDS.some((kind) => selected === moreValue(kind) && paged?.loading.has(kind))
        if (event.key === 'ArrowDown' && loadingHere) {
            event.preventDefault()
            return
        }
        // ⌘↵ on an album or playlist plays it; ⇧↵ queues all of it.
        if (event.key === 'Enter' && hasModifier(event) && selectedCollection) {
            event.preventDefault()
            playCollection(selectedCollection)
            return
        }
        if (event.key === 'Enter' && event.shiftKey && selectedCollection) {
            event.preventDefault()
            void queueCollection(selectedCollection)
            return
        }
        // ⌘↵ on a song starts a radio from it, then returns to the card.
        if (event.key === 'Enter' && hasModifier(event) && selectedSong) {
            event.preventDefault()
            nowPlaying.startRadioFrom(selectedSong)
            reset()
            return
        }
        // ⇧↵ on a song queues it instead of playing it; the results stay up
        // so several songs can be queued in a row.
        if (event.key === 'Enter' && event.shiftKey && selectedSong) {
            event.preventDefault()
            void queueNext(selectedSong)
            return
        }
        // ⌘⇧O goes to the tab playing the song, like clicking the cover.
        if (hasModifier(event) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
            event.preventDefault()
            if (!event.repeat) nowPlaying.goToTab()
            return
        }
        // ⌘⇧L likes the playing song.
        if (hasModifier(event) && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'l') {
            event.preventDefault()
            if (!event.repeat) nowPlaying.like()
            return
        }
        // Player shortcuts work from anywhere, even mid-search: ⌘O loop,
        // ⌘R radio, ⌘H previous, ⌘L next.
        // On macOS the app menu answers ⌘,; Linux has no menu (see index.ts).
        if (!isMac && event.ctrlKey && !event.shiftKey && !event.altKey && event.key === ',') {
            event.preventDefault()
            window.musicBar.showSetup()
            return
        }
        const shortcut = hasModifier(event) && !event.shiftKey && !event.altKey && SHORTCUTS[event.key.toLowerCase()]
        if (shortcut) {
            event.preventDefault()
            // A held key repeats about every 30ms; each of those would be one
            // more skip, queued behind the last.
            if (event.repeat) return
            if (shortcut === 'loop') nowPlaying.toggleLoop('list')
            else if (shortcut === 'radio') startRadio()
            else nowPlaying.control(shortcut)
            return
        }
        if (event.key !== 'Escape') return
        event.preventDefault()
        if (opened) {
            setOpened(null)
            setSelected(collectionValue(opened))
        } else if (showing) {
            setShowing(null)
            setSelected(showAllValue(showing))
        } else if (submitted !== null) {
            setSubmitted(null)
            setSelected(searchValue(trimmed))
        } else if (query) reset()
        else window.musicBar.hide()
    }

    // With no YouTube Music tab anywhere, the first row opens one instead of
    // playing: one row per browser that's ready (last used first), the first
    // keeping the Play row's value so ↵ right after opening picks it.
    const openRows = nowPlaying.openable.map((browser, index) => (
        <CommandRow
            key={browser}
            value={index === 0 ? PLAY_PAUSE_COMMAND : `open:${browser}`}
            icon={<ExternalLink strokeWidth={2.25} />}
            title="Open YouTube Music"
            subtitle={
                nowPlaying.openingIn === browser
                    ? `Opening in ${BROWSER_NAMES[browser]}…`
                    : `In ${BROWSER_NAMES[browser]}, in the background`
            }
            muted={nowPlaying.openingIn !== null}
            onSelect={() => void nowPlaying.openYouTubeMusic(browser)}
        />
    ))

    const playRow =
        nowPlaying.state?.status === 'unloaded' ? (
            // Same row and value, so ↵ right after opening loads the tab.
            <CommandRow
                value={PLAY_PAUSE_COMMAND}
                icon={<Play fill="currentColor" strokeWidth={0} />}
                title="Load YouTube Music"
                subtitle="Opens the inactive tab for a moment"
                muted={nowPlaying.loadingTab}
                onSelect={() => void nowPlaying.loadTab()}
            />
        ) : nowPlaying.needsTab && openRows.length > 0 ? (
            openRows
        ) : track?.playBlocked ? (
            // The browser won't start sound until the page gets a real click;
            // same value, so ↵ goes straight to the fix.
            <CommandRow
                value={PLAY_PAUSE_COMMAND}
                icon={<MousePointerClick strokeWidth={2.25} />}
                title="Show Tab"
                subtitle={`Click play there once: ${playerName(track.source)} won't start sound until you do`}
                onSelect={nowPlaying.showTab}
            />
        ) : (
            <CommandRow
                // Stable value so the selection does not jump when the title flips.
                value={PLAY_PAUSE_COMMAND}
                icon={
                    track?.isPlaying || track?.isLoading ? (
                        <Pause fill="currentColor" strokeWidth={0} />
                    ) : (
                        <Play fill="currentColor" strokeWidth={0} />
                    )
                }
                title={track?.isPlaying || track?.isLoading ? 'Pause' : 'Play'}
                subtitle={
                    !track
                        ? 'Nothing is playing'
                        : track.isAsleep && !track.isPlaying
                          ? `“${track.title}” · opens the tab for a moment to load it`
                          : `“${track.title}”`
                }
                muted={!track && !nowPlaying.syncing}
                waiting={nowPlaying.queued.get('play') === 'list'}
                onSelect={() => nowPlaying.togglePlay('list')}
            />
        )

    // Commands and browser status live on the empty screen only; once you
    // type, the list is search results and nothing else.
    const commands = (
        <Command.Group heading="Playback">
            {playRow}
            <CommandRow
                // Stable value so the selection does not jump when the title flips.
                value={LOOP_COMMAND}
                icon={<Repeat1 strokeWidth={2.25} />}
                title={isLooping ? 'Stop Looping' : 'Loop Current Song'}
                subtitle={
                    isAd
                        ? 'Not available during ads'
                        : track && !canLoop(track)
                          ? "Spotify can't loop one song from Music Bar on macOS"
                          : track
                            ? `${isLooping ? 'Looping' : 'Repeat'} “${track.title}”`
                            : 'Nothing is playing'
                }
                shortcut={keys('⌘O')}
                // Dimmed rather than skipped: a missing row would push the
                // selection onto a placeholder while the track loads.
                muted={(!track && !nowPlaying.syncing) || (!!track && !canLoop(track))}
                waiting={nowPlaying.queued.get('loop') === 'list'}
                onSelect={() => nowPlaying.toggleLoop('list')}
            />
            <CommandRow
                value={RADIO_COMMAND}
                icon={<Radio strokeWidth={2.25} />}
                title="Start Radio"
                subtitle={
                    isAd
                        ? 'Not available during ads'
                        : track && !canStartRadio(track)
                          ? 'Not available for this song'
                          : track
                            ? `A mix based on “${track.title}”`
                            : 'Nothing is playing'
                }
                shortcut={keys('⌘R')}
                muted={(!track && !nowPlaying.syncing) || (!!track && !canStartRadio(track))}
                waiting={nowPlaying.queued.has('radio')}
                onSelect={startRadio}
            />
        </Command.Group>
    )

    // Searching needs a YouTube Music tab; without one, the search rows offer
    // to open it and run the search once it's up.
    const openAndSearch = async (browser: BrowserName, searchQuery: string) => {
        await nowPlaying.openYouTubeMusic(browser)
        submit(searchQuery)
    }

    // The same for an unloaded tab: load it, then search.
    const loadAndSearch = async (searchQuery: string) => {
        await nowPlaying.loadTab()
        submit(searchQuery)
        setSearchAttempt((attempt) => attempt + 1)
    }
    const loadAndSearchRow = (searchQuery: string) =>
        nowPlaying.state?.status === 'unloaded' && (
            <Command.Group heading="Search">
                <CommandRow
                    // The search row's value, so ↵ picks it.
                    value={searchValue(searchQuery)}
                    icon={<Play fill="currentColor" strokeWidth={0} />}
                    title={`Load YouTube Music in ${BROWSER_NAMES[nowPlaying.state.source.browser]}`}
                    subtitle={nowPlaying.loadingTab ? 'Loading…' : `The tab is inactive. Then search “${searchQuery}”`}
                    muted={nowPlaying.loadingTab}
                    onSelect={() => void loadAndSearch(searchQuery)}
                />
            </Command.Group>
        )

    // Open browsers that can't be used. When there are any, the empty screen
    // lists every open browser's status and the footer flags the first one.
    const problems = nowPlaying.browsers.filter((browser) => BROWSER_STATES[browser.state].problem)
    const browserRows = problems.length > 0 && (
        <Command.Group heading="Browsers">
            {nowPlaying.browsers.map((status) => (
                <CommandRow
                    key={status.browser}
                    value={`browser:${status.browser}`}
                    icon={<Globe strokeWidth={2.25} />}
                    title={BROWSER_NAMES[status.browser]}
                    subtitle={describeBrowser(status)}
                    badge={BROWSER_STATES[status.state].label}
                    onSelect={() => window.musicBar.showSetup('browsers')}
                />
            ))}
        </Command.Group>
    )
    const footerProblem = problems[0]

    const updateRow = update && (
        <Command.Group heading="Music Bar">
            <CommandRow
                value="update:install"
                icon={<RefreshCw strokeWidth={2.25} />}
                title="Restart to Update"
                subtitle={`Music Bar ${update} is ready to install`}
                onSelect={window.musicBar.installUpdate}
            />
        </Command.Group>
    )

    const suggestions = (liveResults?.suggestions ?? []).filter((text) => text.toLowerCase() !== trimmed.toLowerCase())
    const onSpotify = (full.results?.status === 'ok' ? full.results : liveResults)?.service === 'spotify'

    const songRows = (songs: SearchSong[]) =>
        songs.map((song) => <SongRow key={songValue(song)} song={song} onSelect={() => play(song)} />)
    const collectionRows = (collections: SearchCollection[]) =>
        collections.map((collection) => (
            <CollectionRow key={collectionValue(collection)} collection={collection} onSelect={() => openCollection(collection)} />
        ))
    /**
     * A kind of result in the full search. In the summary, its first few and
     * a "Show all" row (↵); shown on its own, all of it, loading more as the
     * user goes down.
     */
    const pagedGroup = (kind: SearchKind, heading: string, rows: ReactNode[]) =>
        paged &&
        rows.length > 0 &&
        (showing === null || showing === kind) && (
            <Command.Group heading={heading}>
                {rows}
                {(paged.more[kind] !== null || (loaded && loaded[kind].length > rows.length)) &&
                    (showing === kind ? (
                        <MoreRow
                            value={moreValue(kind)}
                            label={`More ${kind}`}
                            loading={paged.loading.has(kind)}
                            onLoad={() => void loadMore(moreValue(kind), () => paged.loadMore(kind))}
                        />
                    ) : (
                        <CommandRow
                            value={showAllValue(kind)}
                            icon={<ChevronRight strokeWidth={2.25} />}
                            title={`Show all ${kind}`}
                            subtitle=""
                            onSelect={() => showAll(kind)}
                        />
                    ))}
            </Command.Group>
        )

    const collectionView = opened && openedSongs && (
        <Command.Group heading={`${opened.kind === 'album' ? 'Album' : 'Playlist'} · ${opened.title}`}>
            <CommandRow
                value={PLAY_COLLECTION}
                icon={<Play fill="currentColor" strokeWidth={0} />}
                title={`Play ${opened.kind === 'album' ? 'Album' : 'Playlist'}`}
                subtitle={[opened.title, opened.subtitle].filter(Boolean).join(' · ')}
                onSelect={() => playCollection(opened)}
            />
            {openedSongs.status === 'loading' && <ListNote>Loading songs…</ListNote>}
            {openedSongs.message && <ListNote>{openedSongs.message}</ListNote>}
            {openedSongs.songs.map((song) => (
                // ↵ plays from this song on, in the album or playlist.
                <SongRow key={songValue(song)} song={song} onSelect={() => playCollection(opened, song)} />
            ))}
            {openedSongs.more !== null && (
                <MoreRow
                    value={MORE_IN_COLLECTION}
                    label="More songs"
                    loading={openedSongs.loadingMore}
                    onLoad={() => void openedSongs.loadMore()}
                />
            )}
        </Command.Group>
    )

    return (
        <Command
            label="Music Bar"
            loop
            // Results come from YouTube Music, so the list shows them as-is
            // instead of letting cmdk fuzzy-filter them against the input.
            shouldFilter={false}
            // As in Raycast, the mouse doesn't move the selection; ↵ acts on
            // what the arrow keys (or a click) chose. Hover gets its own,
            // fainter highlight.
            disablePointerSelection
            value={selected}
            onValueChange={setSelected}
            onKeyDown={handleKeyDown}
            className="flex h-full flex-col overflow-hidden rounded-[18px] bg-base text-white ring-1 ring-white/[0.07] ring-inset"
        >
            {/* The header takes its color from the artwork and fades into the page, as Spotify's now-playing view does. */}
            <header
                className="relative shrink-0 transition-[background-color] duration-700"
                style={{ backgroundColor: artwork.color }}
            >
                <div className="pointer-events-none absolute inset-0 bg-gradient-to-b from-black/0 via-base/55 to-base" />
                <div className="relative">
                    <div className="px-3 pt-3">
                        <div className="flex h-11 items-center gap-3 rounded-full bg-black/35 px-4 ring-1 ring-white/10 transition focus-within:bg-black/45 focus-within:ring-white/25">
                            <Search className="size-5 shrink-0 text-subdued" strokeWidth={2.25} />
                            <Command.Input
                                ref={inputRef}
                                autoFocus
                                value={query}
                                onValueChange={changeQuery}
                                placeholder="What do you want to play?"
                                className="h-full min-w-0 flex-1 bg-transparent text-[15px] font-semibold text-white outline-none placeholder:font-medium placeholder:text-subdued"
                            />
                            {(live.loading || full.loading) && (
                                <span className="size-4 shrink-0 animate-spin rounded-full border-2 border-white/20 border-t-white" />
                            )}
                        </div>
                    </div>
                    {trimmed ? <div className="h-2" /> : <NowPlaying {...nowPlaying} artwork={artwork} />}
                </div>
            </header>

            <Command.List className="no-scrollbar min-h-0 flex-1 overflow-y-auto px-3 pb-2">
                {!trimmed && commands}
                {!trimmed && browserRows}
                {!trimmed && updateRow}

                {trimmed && collectionView}

                {trimmed && submitted === null && !opened && (
                    <>
                        {tabUnloaded ? (
                            loadAndSearchRow(trimmed)
                        ) : nowPlaying.needsTab ? (
                            nowPlaying.openable.length > 0 ? (
                                <Command.Group heading="Search">
                                    {nowPlaying.openable.map((browser, index) => (
                                        <CommandRow
                                            key={browser}
                                            // The first takes the search row's value, so ↵ picks it.
                                            value={index === 0 ? searchValue(trimmed) : `open-search:${browser}`}
                                            icon={<ExternalLink strokeWidth={2.25} />}
                                            title={`Open YouTube Music in ${BROWSER_NAMES[browser]}`}
                                            subtitle={
                                                nowPlaying.openingIn === browser ? 'Opening…' : `and search “${trimmed}”`
                                            }
                                            muted={nowPlaying.openingIn !== null}
                                            onSelect={() => void openAndSearch(browser, trimmed)}
                                        />
                                    ))}
                                </Command.Group>
                            ) : (
                                <ListNote>
                                    {nowPlaying.browsers.length === 0
                                        ? 'Open your browser to search'
                                        : `Set up a browser to search: ${SCRIPTING_SETUP}`}
                                </ListNote>
                            )
                        ) : (
                            <Command.Group heading="Search">
                                <SearchRow query={trimmed} label={`Search “${trimmed}”`} onSelect={() => submit(trimmed)} />
                                {suggestions.map((text) => (
                                    <SearchRow key={text} query={text} label={text} onSelect={() => submit(text)} />
                                ))}
                            </Command.Group>
                        )}
                        {live.results?.status === 'error' && <ListNote>{live.results.message}</ListNote>}
                        {liveResults && liveResults.songs.length > 0 && (
                            <Command.Group heading={onSpotify ? 'Songs on Spotify' : 'Songs'}>
                                {songRows(liveResults.songs)}
                            </Command.Group>
                        )}
                        {liveResults && liveResults.albums.length + liveResults.playlists.length > 0 && (
                            <Command.Group heading="Albums and playlists">
                                {collectionRows([...liveResults.albums, ...liveResults.playlists])}
                            </Command.Group>
                        )}
                    </>
                )}

                {submitted !== null && full.results?.status !== 'ok' && tabUnloaded && loadAndSearchRow(submitted)}
                {submitted !== null && !opened && !(full.results?.status !== 'ok' && tabUnloaded) && (
                    <>
                        {(full.results === null ||
                            full.results.status === 'error' ||
                            (paged && paged.songs.length + paged.albums.length + paged.playlists.length === 0)) && (
                            <Command.Group heading={`Results for “${submitted}”`}>
                                {(full.results === null || (full.loading && full.results.status === 'error')) && (
                                    <ListNote>Searching…</ListNote>
                                )}
                                {full.results?.status === 'error' && !full.loading && <ListNote>{full.results.message}</ListNote>}
                                {full.results?.status === 'ok' && <ListNote>Nothing found</ListNote>}
                            </Command.Group>
                        )}
                        {paged && pagedGroup('songs', `Songs for “${submitted}”${onSpotify ? ' on Spotify' : ''}`, songRows(paged.songs))}
                        {paged && pagedGroup('albums', 'Albums', collectionRows(paged.albums))}
                        {paged && pagedGroup('playlists', 'Playlists', collectionRows(paged.playlists))}
                    </>
                )}
            </Command.List>

            <footer className="flex h-10 shrink-0 items-center justify-between border-t border-white/[0.06] px-5 text-xs font-semibold text-subdued">
                <span className="flex min-w-0 items-center gap-2">
                    {/* With an update downloaded, the mark offers the restart. */}
                    {update ? (
                        // Remounted on each open, so the animation starts 1s after it.
                        <UpdateMark key={opens} version={update} />
                    ) : (
                        <img src={markUrl} alt="" className="size-5 shrink-0" draggable={false} />
                    )}
                    {notice ? (
                        <span className="truncate text-white">{notice}</span>
                    ) : track?.playBlocked ? (
                        <span className="truncate text-white">
                            <span className="mr-1.5 inline-block size-1.5 rounded-full bg-amber-400 align-middle" />
                            {playerName(track.source)} needs one click in the tab to play
                        </span>
                    ) : footerProblem ? (
                        <span className="truncate text-white">
                            <span className="mr-1.5 inline-block size-1.5 rounded-full bg-amber-400 align-middle" />
                            {BROWSER_NAMES[footerProblem.browser]} {BROWSER_STATES[footerProblem.state].problem}
                            {problems.length > 1 && ` · +${problems.length - 1} more`}
                        </span>
                    ) : (
                        <span className="truncate">Music Bar</span>
                    )}
                </span>
                <span className="flex shrink-0 items-center gap-4">
                    {selectedCollection ? (
                        <>
                            {selected !== PLAY_COLLECTION && <Hint keys="↵" label="Open" />}
                            <Hint keys={selected === PLAY_COLLECTION ? '↵' : keys('⌘↵')} label="Play" />
                            <Hint keys={keys('⇧↵')} label="Play next" />
                        </>
                    ) : selectedSong ? (
                        <>
                            <Hint keys="↵" label="Play" />
                            <Hint keys={keys('⇧↵')} label="Play next" />
                            <Hint keys={keys('⌘↵')} label="Radio" />
                        </>
                    ) : (
                        <Hint keys="↵" label={selected.startsWith('search:') ? 'Search' : 'Select'} />
                    )}
                    <Hint keys="esc" label={opened || showing || submitted !== null ? 'Back' : query ? 'Clear' : 'Close'} />
                    <SettingsButton />
                </span>
            </footer>
        </Command>
    )
}

// The note from assets/mark.svg, without its tile, so it can turn on its own.
const MARK_NOTE_PATH =
    'M449.946 244.38C449.946 163.341 503.94 102.311 589.929 89.3052L1296.84 1.26276C1395.83 -10.743 1476.82 64.2931 1476.82 165.342C1476.82 260.388 1415.83 330.421 1323.84 343.428L656.921 427.468C594.929 435.472 559.933 474.491 559.933 535.52V1132.81C559.933 1288.88 434.948 1415.94 279.967 1415.94C124.985 1415.94 0 1288.88 0 1132.81C0 978.734 124.985 854.674 279.967 854.674C318.962 854.674 350.958 863.678 381.954 875.684C417.95 889.691 449.946 872.683 449.946 832.663V244.38Z M536.368 379.871V243.655C536.368 199.943 561.724 175.546 604.322 169.447L1279.8 84.0572C1343.7 75.9248 1384.26 107.438 1389.34 158.265C1395.42 213.158 1361.95 252.803 1311.24 258.903L645.905 343.276C597.222 349.375 562.738 360.557 536.368 379.871Z M104.57899999999998 1136.84a176.893 176.893 0 1 0 353.786 0a176.893 176.893 0 1 0 -353.786 0Z'

// The first animation waits this long after the launcher opens, then one
// plays every UPDATE_ANIMATION_EVERY_MS. Must match the keyframes' 10s
// (globals.css), whose percentages place each step in the cycle.
const UPDATE_ANIMATION_DELAY_MS = 1000
const UPDATE_ANIMATION_EVERY_MS = 10_000

/**
 * The footer mark while an update is ready: a red dot, and 1s after each
 * open, then every 10s, the note spins away and a short arc spins in its
 * place, growing into a reload arrow (keyframes in globals.css). Hovering
 * holds it still, after any run in progress finishes, and shows what a
 * click does: restart into the new version.
 */
function UpdateMark({ version }: { version: string | null }) {
    // Each run remounts the animated parts, which plays their keyframes once.
    const [run, setRun] = useState(0)
    const hovered = useRef(false)
    useEffect(() => {
        const play = () => {
            if (!hovered.current) setRun((count) => count + 1)
        }
        let interval: ReturnType<typeof setInterval> | undefined
        const first = setTimeout(() => {
            play()
            interval = setInterval(play, UPDATE_ANIMATION_EVERY_MS)
        }, UPDATE_ANIMATION_DELAY_MS)
        return () => {
            clearTimeout(first)
            clearInterval(interval)
        }
    }, [])

    return (
        <button
            type="button"
            aria-label={version ? `Restart to update to ${version}` : 'Restart to update'}
            tabIndex={-1}
            // Keeps the search box focused.
            onMouseDown={(event) => event.preventDefault()}
            onClick={window.musicBar.installUpdate}
            onMouseEnter={() => (hovered.current = true)}
            onMouseLeave={() => (hovered.current = false)}
            className="group relative flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-full bg-gradient-to-b from-[#2a2a2d] to-[#0a0a0a] ring-[0.7px] ring-white/20 ring-inset"
        >
            <span key={run} className={`absolute inset-0 flex items-center justify-center ${run > 0 ? 'update-run' : ''}`}>
                <svg viewBox="0 0 824 824" className="update-note absolute inset-0 size-full" aria-hidden>
                    <g transform="rotate(-10 412 412) translate(197.76 206.61) scale(0.29010)">
                        <path d={MARK_NOTE_PATH} fill="#f2f2f2" fillRule="evenodd" />
                    </g>
                </svg>
                {/* lucide's rotate-cw: its circle starts as a short spinning arc (pathLength 100 sets the dash units). */}
                <svg
                    viewBox="0 0 24 24"
                    className="update-spin absolute size-[11px]"
                    fill="none"
                    stroke="#f2f2f2"
                    strokeWidth={3}
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    aria-hidden
                >
                    <path className="update-reload-arc" d="M21 12a9 9 0 1 1-9-9c2.52 0 4.93 1 6.74 2.74L21 8" pathLength={100} />
                    <path className="update-reload-head" d="M21 3v5h-5" pathLength={100} strokeDasharray="100 100" />
                </svg>
                <span className="update-dot absolute -top-0.5 -right-0.5 size-2 rounded-full bg-accent-bright ring-2 ring-base" />
            </span>
            <span className="pointer-events-none absolute bottom-full left-0 mb-2 rounded-md bg-elevated px-2 py-1 text-[11px] font-semibold whitespace-nowrap text-white opacity-0 shadow-lg ring-1 ring-white/10 transition duration-150 group-hover:opacity-100">
                {version ? `Restart to update to ${version}` : 'Restart to update'}
            </span>
        </button>
    )
}

function CommandRow({
    value,
    icon,
    title,
    subtitle,
    badge,
    shortcut,
    muted,
    waiting,
    onSelect,
}: {
    value: string
    icon: ReactNode
    title: string
    subtitle: string
    badge?: string
    shortcut?: string
    muted?: boolean
    /** Pressed while the launcher's state was catching up; runs once it has. */
    waiting?: boolean
    onSelect?: () => void
}) {
    return (
        <Command.Item
            value={value}
            onSelect={onSelect}
            className={`group flex h-12 items-center gap-3 rounded-md px-2 data-[selected=false]:hover:bg-white/[0.04] data-[selected=true]:bg-white/[0.08] ${muted ? 'opacity-50' : ''}`}
        >
            <span
                className={`flex size-9 shrink-0 items-center justify-center rounded-full bg-highlight text-white transition [&>svg]:size-[18px] ${waiting ? WAITING : ''}`}
            >
                {icon}
            </span>
            {/* The title keeps its width; a long subtitle truncates instead. */}
            <span className="shrink-0 whitespace-nowrap text-[15px] font-semibold">{title}</span>
            <span className="min-w-0 truncate text-[13px] font-medium text-subdued">
                {waiting ? 'Catching up with YouTube Music…' : subtitle}
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-3">
                {badge && (
                    <span className="rounded-full bg-white/[0.07] px-2.5 py-0.5 text-[11px] font-bold text-subdued">
                        {badge}
                    </span>
                )}
                {shortcut && (
                    <span className="text-xs font-semibold text-faint group-data-[selected=true]:text-subdued">
                        {shortcut}
                    </span>
                )}
            </span>
        </Command.Item>
    )
}

/** The footer's way to settings, for those who don't know ⌘,. */
function SettingsButton() {
    return (
        <button
            type="button"
            aria-label="Settings"
            // Keep the keyboard in the search box.
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => window.musicBar.showSetup()}
            className="group relative -mr-1.5 flex size-6 cursor-pointer items-center justify-center rounded-md transition-colors hover:bg-white/10 hover:text-white"
        >
            <Settings className="size-4" strokeWidth={2.25} />
            <span className="pointer-events-none absolute right-0 bottom-full mb-2 rounded-md bg-elevated px-2 py-1 text-[11px] font-semibold whitespace-nowrap text-white opacity-0 shadow-lg ring-1 ring-white/10 transition duration-150 group-hover:opacity-100">
                Settings <span className="ml-1 text-faint">{keys('⌘,')}</span>
            </span>
        </button>
    )
}

function Hint({ keys, label }: { keys: string; label: string }) {
    return (
        <span>
            <span className="mr-1 text-white">{keys}</span>
            {label}
        </span>
    )
}
