/**
 * Library — the track browser. Queries the main-process library over IPC, shows
 * a sortable/searchable table, and loads a track to a deck on double-click (or
 * via the deck buttons). Scan adds a folder.
 */

import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DjDrive, LibTrack, TrackMetadataPatch } from '../../shared/ipc.js';
import { MASTER, MasterKeys } from '@dj/control-bus';
import type { StemStatus } from '../stem-queue.js';
import { useDj, useControlValue, NUM_DECKS } from '../dj-context.js';
import { deck as deckGroup, DeckKeys, LIBRARY, LibraryKeys } from '@dj/control-bus';
import { camelotToKey, areKeysCompatible } from '@dj/analysis';
import { loadTrackToDeck } from '../track-loader.js';
import { LibraryControl } from '../library-control.js';
import { useColumns, type ColumnId } from '../library-columns.js';
import { getDeckTrack } from '../deck-state.js';
import { RowWaveform } from './RowWaveform.js';
import { ContextMenu, type ContextMenuState, type MenuItem } from './ContextMenu.js';
import { usePrompt } from './PromptModal.js';
import { TrackInfoModal } from './TrackInfoModal.js';
import { displayKey, useKeyNotation } from '../key-notation.js';
import { writeTagsIfEnabled } from '../tag-writer.js';
import { loadFileToSampler } from '../sampler-loader.js';
import { setLibrarySelection } from '../library-selection.js';
import { NUM_SAMPLERS, AUTODJ, AutoDjKeys } from '@dj/control-bus';

/** LOAD column: one small button per deck. */
const LOAD_COL_W = 24 + 26 * NUM_DECKS;

/** Track color palette (Mixxx/rekordbox-style row colors), 0xRRGGBB. */
const TRACK_COLORS: Array<{ name: string; rgb: number }> = [
  { name: 'Red', rgb: 0xe0484f },
  { name: 'Orange', rgb: 0xf08a24 },
  { name: 'Yellow', rgb: 0xe8d23c },
  { name: 'Green', rgb: 0x39b54a },
  { name: 'Aqua', rgb: 0x2ab3c4 },
  { name: 'Blue', rgb: 0x3d7bf2 },
  { name: 'Purple', rgb: 0x9a5cf0 },
  { name: 'Pink', rgb: 0xe85fb0 },
];
const cssRgb = (n: number) => `#${n.toString(16).padStart(6, '0')}`;

// Web demo build (no Electron file layer): swaps "+ add folder" for "+ add track", etc.
const IS_WEB = (window as unknown as { __DJ_WEB__?: boolean }).__DJ_WEB__ === true;

// Resizable columns, in table order. `sort` is the SortCol they sort by (null = no sort).
const COLUMNS: { id: ColumnId; label: string; sort: SortCol | null }[] = [
  { id: 'artist', label: 'ARTIST', sort: 'artist' },
  { id: 'title', label: 'TITLE', sort: 'title' },
  { id: 'album', label: 'ALBUM', sort: 'album' },
  { id: 'genre', label: 'GENRE', sort: 'genre' },
  { id: 'bpm', label: 'BPM', sort: 'bpm' },
  { id: 'key', label: 'KEY', sort: 'key' },
  { id: 'time', label: 'TIME', sort: 'duration' },
  { id: 'year', label: 'YEAR', sort: 'year' },
  { id: 'added', label: 'ADDED', sort: 'dateAdded' },
  { id: 'path', label: 'PATH', sort: 'path' },
  { id: 'rating', label: 'RATING', sort: 'rating' },
  { id: 'plays', label: 'PLAYS', sort: 'timesPlayed' },
  { id: 'lastPlayed', label: 'LAST PLAYED', sort: 'lastPlayed' },
  { id: 'comment', label: 'COMMENT', sort: 'comment' },
  { id: 'stems', label: 'STEMS', sort: 'stems' },
];

type SortCol =
  | 'artist'
  | 'title'
  | 'album'
  | 'bpm'
  | 'duration'
  | 'genre'
  | 'stems'
  | 'dateAdded'
  | 'key'
  | 'year'
  | 'path'
  | 'rating'
  | 'timesPlayed'
  | 'lastPlayed'
  | 'comment';

/** What the table is showing: the whole library, or one playlist / crate / history session. */
type View =
  | { kind: 'all' }
  | { kind: 'playlist' | 'crate' | 'history'; id: number }
  | { kind: 'drive'; root: string }
  | { kind: 'missing' | 'duplicates' | 'autodj' | 'radar' };

/** Defaults for rows built from partial data (missing-file view). */
const EMPTY_ROW: LibTrack = {
  id: 0,
  location: '',
  filename: '',
  artist: null,
  title: null,
  album: null,
  genre: null,
  year: null,
  duration: null,
  bitrate: null,
  bpm: 0,
  firstBeatFrame: -1,
  key: null,
  rating: 0,
  dateAdded: null,
  timesPlayed: 0,
  filetype: null,
  stemPath: null,
  stemsGeneratedAt: 0,
};

// Demo rows for visual development (?demo) — no DB/IPC needed.
const DEMO_TRACKS: LibTrack[] = (
  [
    ['Com Truise', 'Flightwave', 'In Decay', 'Synthwave', 128, 372, '8A'],
    ['Bonobo', 'Kerala', 'Migration', 'Electronic', 122, 314, '5A'],
    ['Tycho', 'Awake', 'Awake', 'Ambient', 115, 320, '11B'],
    ['Jon Hopkins', 'Emerald Rush', 'Singularity', 'Techno', 126, 365, '4A'],
    ['Four Tet', 'Two Thousand and Seventeen', 'New Energy', 'Electronic', 110, 248, '7A'],
    ['Rival Consoles', 'Recovery', 'Persona', 'Electronic', 120, 386, '2A'],
    ['Floating Points', 'Last Bloom', 'Crush', 'Electronic', 130, 290, '9B'],
    ['Boards of Canada', 'Roygbiv', 'Music Has the Right…', 'IDM', 95, 154, '6A'],
    ['Aphex Twin', 'Xtal', 'Selected Ambient Works', 'IDM', 124, 293, '12A'],
    ['Daft Punk', 'Veridis Quo', 'Discovery', 'House', 112, 345, '1B'],
    ['Caribou', 'Odessa', 'Swim', 'Electronic', 118, 358, '10A'],
    ['Moderat', 'A New Error', 'Moderat', 'Electronic', 100, 437, '3A'],
  ] as const
).map((t, i) => ({
  id: i + 1,
  location: `/music/${t[1]}.flac`,
  filename: `${t[1]}.flac`,
  artist: t[0],
  title: t[1],
  album: t[2],
  genre: t[3],
  year: '2017',
  duration: t[5],
  bitrate: 1000,
  bpm: t[4],
  firstBeatFrame: 0,
  key: t[6],
  rating: 0,
  timesPlayed: 0,
  filetype: 'flac',
  dateAdded: '2026-01-01 12:00:00',
  stemPath: null,
  stemsGeneratedAt: 0,
}));

export function Library(): React.JSX.Element {
  const { engine, bus, analysis, analysisQueue, stemQueue, stemThumbnails, started, start, autodj } = useDj();
  const [, refreshAutoDj] = useState(0);
  const autodjOn = useControlValue(AUTODJ, AutoDjKeys.enabled);
  const autodjMode = useControlValue(AUTODJ, AutoDjKeys.mode);
  const autodjTime = useControlValue(AUTODJ, AutoDjKeys.transition);
  const analysisStatus = useSyncExternalStore(
    (cb) => analysisQueue.subscribe(cb),
    () => analysisQueue.getStatus(),
  );
  const stemStatus = useSyncExternalStore(
    (cb) => stemQueue.subscribe(cb),
    () => stemQueue.getStatus(),
  );
  // Loaded decks' detected keys → highlight library tracks that mix in key with them.
  const deckKey0 = useControlValue(deckGroup(1), DeckKeys.fileKeyNum);
  const deckKey1 = useControlValue(deckGroup(2), DeckKeys.fileKeyNum);
  const loadedKeys = [deckKey0, deckKey1].filter((k) => k > 0);
  const keyCompatible = (camelot: string | null): boolean => {
    if (!camelot || loadedKeys.length === 0) return false;
    const k = camelotToKey(camelot);
    return k > 0 && loadedKeys.some((dk) => areKeysCompatible(k, dk));
  };

  const [tracks, setTracks] = useState<LibTrack[]>([]);
  const keyNotation = useKeyNotation();
  const [search, setSearch] = useState('');
  const [sortCol, setSortCol] = useState<SortCol>('artist');
  const [sortDesc, setSortDesc] = useState(false);
  const [scanning, setScanning] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const { widths, visible, toggleColumn, onResizeStart, reset: resetColumns, didJustResize } =
    useColumns();

  const [dbError, setDbError] = useState<string | null>(null);
  const [dbNote, setDbNote] = useState<string | null>(null);

  // Playlists: the sidebar list + which one is active (null = All Tracks). When a playlist is
  // active, refresh() loads its tracks (in playlist order) instead of the full library query.
  const [playlists, setPlaylists] = useState<Array<{ id: number; name: string; hidden: number }>>([]);
  const [crates, setCrates] = useState<Array<{ id: number; name: string; count: number }>>([]);
  const [history, setHistory] = useState<Array<{ id: number; name: string; count: number }>>([]);
  const [view, setView] = useState<View>({ kind: 'all' });
  const [drives, setDrives] = useState<DjDrive[]>([]);
  const [driveStatus, setDriveStatus] = useState<Record<string, string>>({});
  useEffect(() => {
    if (!window.dj?.drivesList) return;
    void window.dj.drivesList().then(setDrives);
    return window.dj.onDrivesChanged((d) => {
      setDrives(d);
      // an unplugged drive's view falls back to the library
      setView((v) => (v.kind === 'drive' && !d.some((x) => x.root === v.root) ? { kind: 'all' } : v));
    });
  }, []);
  const activePlaylist = view.kind === 'playlist' ? view.id : null;
  const setActivePlaylist = useCallback(
    (id: number | null) => setView(id == null ? { kind: 'all' } : { kind: 'playlist', id }),
    [],
  );
  const [ctxMenu, setCtxMenu] = useState<ContextMenuState | null>(null);
  const [infoTrack, setInfoTrack] = useState<LibTrack | null>(null);
  const { prompt, modal: promptModal } = usePrompt();

  const loadPlaylists = useCallback(async () => {
    if (!window.dj?.libraryPlaylists) return;
    try {
      setPlaylists(await window.dj.libraryPlaylists());
    } catch {
      /* ignore */
    }
  }, []);
  const loadCrates = useCallback(async () => {
    try {
      setCrates((await window.dj?.libraryCrates?.()) ?? []);
      setHistory((await window.dj?.libraryHistory?.()) ?? []);
    } catch {
      /* ignore */
    }
  }, []);
  useEffect(() => {
    void loadPlaylists();
    void loadCrates();
  }, [loadPlaylists, loadCrates]);

  // read inside refresh without making it a dependency (refresh replaces the rows)
  const selectedRef = useRef<number | null>(null);
  selectedRef.current = selected;
  const refresh = useCallback(async () => {
    if (new URLSearchParams(location.search).has('demo')) {
      setTracks(DEMO_TRACKS);
      return;
    }
    if (!window.dj?.libraryQuery) {
      setDbError('Library bridge unavailable (wrong entry / IPC not ready).');
      return;
    }
    try {
      let rows: LibTrack[];
      if (view.kind === 'radar') {
        // seed: the playing deck's track (the louder one), else the selected row
        let seedId: number | null = null;
        let seedLabel = '';
        let best = -1;
        for (let d = 0; d < NUM_DECKS; d++) {
          const g = deckGroup(d + 1);
          const id = getDeckTrack(d).libraryId;
          if (id == null || bus.get(g, DeckKeys.play) <= 0.5) continue;
          const v = bus.get(g, DeckKeys.volume);
          if (v > best) {
            best = v;
            seedId = id;
            seedLabel = `${getDeckTrack(d).title ?? 'track'} (deck ${d + 1})`;
          }
        }
        if (seedId == null && selectedRef.current != null) {
          seedId = selectedRef.current;
          seedLabel = 'the selected track';
        }
        if (seedId == null) {
          rows = [];
          setDbNote('Radar: play a track (or select one) to get suggestions');
        } else {
          const sug = await window.dj.librarySuggest(seedId, 40);
          rows = sug.map((s) => ({ ...s.track, comment: s.why.join(' · ') || s.track.comment }));
          setDbNote(`Radar: what to play after ${seedLabel}`);
        }
      } else if (view.kind === 'autodj') {
        const all = await window.dj.libraryQuery({ limit: 100000 });
        const byId = new Map(all.map((t) => [t.id, t]));
        rows = autodj.queue.map((id) => byId.get(id)).filter((t): t is LibTrack => !!t);
      } else if (view.kind === 'missing') {
        const miss = await window.dj.libraryMissing();
        rows = miss.map((m) => ({
          ...EMPTY_ROW,
          id: m.id,
          location: m.location,
          filename: m.filename,
          artist: m.artist,
          title: m.title ?? m.filename,
        }));
      } else if (view.kind === 'duplicates') {
        const groups = await window.dj.libraryDuplicates();
        const all = await window.dj.libraryQuery({ limit: 100000 });
        const byId = new Map(all.map((t) => [t.id, t]));
        rows = groups.flatMap((g) => g.map((id) => byId.get(id)).filter((t): t is LibTrack => !!t));
      } else if (view.kind === 'drive') {
        const q = `lo:"${view.root}" ${search}`.trim();
        rows = await window.dj.libraryQuery({ search: q, sortColumn: sortCol, sortDesc, limit: 2000 });
      } else if (view.kind === 'playlist' || view.kind === 'crate' || view.kind === 'history') {
        // playlist / history (ordered) or crate view; the text search filters client-side
        rows =
          view.kind === 'crate'
            ? await window.dj.libraryCrateTracks(view.id)
            : await window.dj.libraryPlaylistTracks(view.id);
        const q = search.trim().toLowerCase();
        if (q) {
          rows = rows.filter((t) =>
            `${t.artist ?? ''} ${t.title ?? ''} ${t.album ?? ''}`.toLowerCase().includes(q),
          );
        }
      } else {
        rows = await window.dj.libraryQuery({ search, sortColumn: sortCol, sortDesc, limit: 500 });
      }
      setTracks(rows);
      setDbError(null);
    } catch (err) {
      // Most likely the native better-sqlite3 module needs an electron-rebuild.
      setDbError(
        'Library database unavailable. If you just installed, run: npx electron-rebuild',
      );
      console.error('library query failed:', err);
    }
  }, [search, sortCol, sortDesc, view]);

  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  useEffect(() => {
    const reload = () => void refreshRef.current();
    window.addEventListener('library-prepared', reload);
    return () => window.removeEventListener('library-prepared', reload);
  }, []);
  useEffect(
    () =>
      autodj.onChange(() => {
        refreshAutoDj(n => n+1);
        if (view.kind === 'autodj') void refreshRef.current();
      }),
    [autodj, view],
  );
  useEffect(() => {
    void refresh();
  }, [refresh]);

  // When stem generation finishes, patch the affected rows IN PLACE rather than
  // re-querying the whole list. A full refresh re-sorts + replaces the array, which
  // makes the list jump (scroll + selection shift) every time a stem decode lands.
  // The "✓ stems" badge reads stemStatus.done directly, so the row updates live; we
  // only stamp stemsGeneratedAt so the badge survives a later natural refresh. Row
  // identity (keyed by id) and order stay stable, so nothing jumps.
  useEffect(() => {
    if (stemStatus.done.size === 0) return;
    setTracks((prev) => {
      let changed = false;
      const next = prev.map((t) => {
        if (stemStatus.done.has(t.id) && !t.stemsGeneratedAt && !t.stemPath) {
          changed = true;
          return { ...t, stemsGeneratedAt: Date.now() };
        }
        return t;
      });
      return changed ? next : prev; // keep the same array if nothing changed (no re-render)
    });
  }, [stemStatus.done]);

  useEffect(() => {
    // Guard: if the IPC bridge is missing (e.g. served the wrong entry), don't
    // throw — a crash here takes down the whole tree and kills every button.
    if (!window.dj?.onScanProgress) return;
    return window.dj.onScanProgress((p) => {
      setScanning(p.current === 'done' ? null : `scanning… ${p.scanned} files, ${p.added} added`);
      if (p.current === 'done') void refreshRef.current();
    });
  }, []);

  const onScan = useCallback(async () => {
    setScanning('choosing folder…');
    const summary = await window.dj.libraryScan();
    setScanning(null);
    if (summary) {
      await refresh();
      // newly-added songs are unanalyzed → background-analyze them
      void analysisQueue.enqueueUnanalyzed();
      // a scan may have found existing .stem.mp4 files → backfill their thumbnails
      void stemThumbnails.run();
    }
  }, [refresh, analysisQueue, stemThumbnails]);

  // Web demo: there's no persistent folder library, so the toolbar offers "+ add track"
  // (open one file) instead of "+ add folder" (scan a directory). openTrack() reads the
  // chosen file into the session library; refresh shows it, then we analyze it.
  const onAddTrack = useCallback(async () => {
    const file = await window.dj.openTrack();
    if (!file) return;
    await refresh();
    void analysisQueue.enqueueUnanalyzed();
  }, [refresh, analysisQueue]);

  const onSync = useCallback(async () => {
    setScanning('syncing…');
    await window.dj.librarySync(); // adds new, sweeps deleted (progress shown via setScanning)
    setScanning(null);
    await refresh();
    void analysisQueue.enqueueUnanalyzed();
    void stemThumbnails.run();
  }, [refresh, analysisQueue, stemThumbnails]);

  const onReanalyze = useCallback(async () => {
    const ok = window.confirm(
      'Re-analyze the ENTIRE collection? This rebuilds BPM, key, beats, downbeats and ' +
        'waveforms for every track (with the current analyzer) in the background.',
    );
    if (!ok) return;
    // Analysis decodes audio → it NEEDS the AudioContext started, else every track
    // fails instantly ("ran in seconds, nothing happened"). Start it first.
    if (!started) {
      try {
        await start();
      } catch {
        window.alert('Could not start audio. Press ▶ start audio, then try again.');
        return;
      }
    }
    const n = await analysisQueue.reanalyzeAll();
    setScanning(null);
    if (n > 0) await refresh();
  }, [analysisQueue, refresh, started, start]);

  // Edit a track's BPM (Mixxx Adjust BPM): persist to the library row, lock it so
  // re-analysis won't undo it, and patch the row IN PLACE (no full refresh → no jump).
  // If the track is loaded on a deck, push the new BPM live too.
  const updateRowBpm = useCallback(
    async (id: number, bpm: number) => {
      if (!(bpm > 0) || !Number.isFinite(bpm)) return;
      const clamped = Math.max(1, Math.min(500, bpm));
      await window.dj?.librarySetAnalysis?.(id, { bpm: clamped, bpmLocked: 1 });
      setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, bpm: clamped } : t)));
      // live update any deck currently playing this library track
      for (let d = 0; d < NUM_DECKS; d++) {
        if (getDeckTrack(d).libraryId === id) bus.set(deckGroup(d + 1), DeckKeys.fileBpm, clamped);
      }
    },
    [bus],
  );

  // Double-click target: first STOPPED deck (Mixxx behavior), else deck 1. Avoids
  // clobbering a deck that's currently playing out.
  const firstStoppedDeck = useCallback((): number => {
    for (let d = 0; d < NUM_DECKS; d++) {
      if (bus.get(deckGroup(d + 1), DeckKeys.play) < 0.5) return d;
    }
    return 0;
  }, [bus]);

  const loadToDeck = useCallback(
    async (track: LibTrack, deckIndex: number) => {
      if (!started) {
        await start();
      }
      // Show the spinner immediately (covers the IPC byte-read too), and time the read —
      // for a big lossless file this can be a large slice of the multi-second load.
      bus.set(deckGroup(deckIndex + 1), DeckKeys.loading, 1);
      const tRead = performance.now();
      const file = await window.dj.readTrackById(track.id);
      console.log(
        `[load] deck ${deckIndex + 1} read bytes in ${(performance.now() - tRead).toFixed(0)}ms`,
      );
      if (!file) {
        bus.set(deckGroup(deckIndex + 1), DeckKeys.loading, 0);
        return;
      }
      await loadTrackToDeck({ engine, bus, analysis }, deckIndex, {
        file,
        meta: {
          title: track.title,
          artist: track.artist,
          album: track.album,
          key: track.key,
          bpm: file.meta?.bpm ?? track.bpm,
          firstBeatFrame: file.meta?.firstBeatFrame ?? track.firstBeatFrame, // stored grid phase → correct beat align
        },
        coverPath: track.location,
        libraryId: track.id,
      });
      // The load logged a play into this session's history; refresh the sidebar counts.
      setTimeout(() => void loadCrates(), 250);
    },
    [engine, bus, analysis, started, start, loadCrates],
  );

  // --- Controller library navigation + loading ([Library]/[Playlist] controls) ---
  // A controller navigates + loads tracks via bus controls. LibraryControl owns the
  // selection index and reacts to them; we mirror it into the UI highlight (`selected`)
  // and feed it the CURRENT displayed list + load fn via refs (so the singleton control
  // always sees fresh data without re-subscribing).
  const tracksRef = useRef<LibTrack[]>(tracks);
  tracksRef.current = tracks;
  const loadToDeckRef = useRef(loadToDeck);
  loadToDeckRef.current = loadToDeck;
  const loadToSampler = useCallback(
    async (t: LibTrack, s: number) => {
      if (!started) await start();
      const file = await window.dj.readTrackById(t.id, true);
      if (!file) return;
      try {
        await loadFileToSampler(engine, s, file, { bpm: t.bpm, title: t.title ?? t.filename });
        setDbNote(`sampler ${s + 1}: ${t.title ?? t.filename}`);
      } catch (e) {
        setDbNote(`sampler load failed: ${String(e)}`);
      }
    },
    [engine, started, start],
  );
  const loadToSamplerRef = useRef(loadToSampler);
  loadToSamplerRef.current = loadToSampler;
  // the highlighted row is what a sampler pad's "load selected track" takes
  useEffect(() => {
    setLibrarySelection(tracks.find((x) => x.id === selected) ?? null, (s) => {
      const t = tracks.find((x) => x.id === selected);
      if (t) void loadToSampler(t, s);
    });
  }, [selected, tracks, loadToSampler]);
  const firstStoppedRef = useRef(firstStoppedDeck);
  firstStoppedRef.current = firstStoppedDeck;
  // sidebar rows for controller navigation: index 0 = All Tracks, 1..N = playlists
  const playlistsRef = useRef(playlists);
  playlistsRef.current = playlists;

  useEffect(() => {
    const ctl = new LibraryControl({
      bus,
      numDecks: NUM_DECKS,
      trackCount: () => tracksRef.current.length,
      firstStoppedDeck: () => firstStoppedRef.current(),
      loadIndexToDeck: (i, deckIndex, play) => {
        const t = tracksRef.current[i];
        if (!t) return;
        setSelected(t.id);
        void loadToDeckRef.current(t, deckIndex).then(() => {
          if (play) bus.set(deckGroup(deckIndex + 1), DeckKeys.play, 1);
        });
      },
      numSamplers: NUM_SAMPLERS,
      loadIndexToSampler: (i, s) => {
        const t = tracksRef.current[i];
        if (t) void loadToSamplerRef.current(t, s);
      },
      sidebarCount: () => playlistsRef.current.length + 1, // +1 for "All Tracks"
      activateSidebar: (i) => {
        // 0 = All Tracks, otherwise the (i-1)th playlist
        setActivePlaylist(i <= 0 ? null : (playlistsRef.current[i - 1]?.id ?? null));
      },
    });
    return () => ctl.dispose();
  }, [bus]);

  // Mirror the bus selection index → the highlighted row id, so a controller's
  // SelectTrackKnob/MoveVertical moves the visible highlight (and scrolls it into view).
  const selIndex = useControlValue(LIBRARY, LibraryKeys.selectedIndex);
  // controller library focus: 0 = song list, 1 = playlist sidebar; + the highlighted sidebar row
  const focusArea = useControlValue(LIBRARY, LibraryKeys.focusArea);
  const plIndex = useControlValue(LIBRARY, LibraryKeys.playlistIndex);
  const rowRefs = useRef(new Map<number, HTMLTableRowElement>());
  // Only scrollIntoView when the SELECTION actually moves (controller knob), never when
  // `tracks` changes for another reason. The in-place stem-done patch makes a NEW tracks
  // array, which used to re-fire this effect and jump the list when stems finished.
  const lastScrolledIndex = useRef<number | null>(null);
  useEffect(() => {
    const t = tracks[Math.max(0, Math.min(tracks.length - 1, Math.round(selIndex)))];
    if (!t) return;
    setSelected(t.id);
    if (lastScrolledIndex.current !== selIndex) {
      lastScrolledIndex.current = selIndex;
      rowRefs.current.get(t.id)?.scrollIntoView({ block: 'nearest' });
    }
  }, [selIndex, tracks]);

  // Generate stems (WebGPU Demucs) for a track. Needs the AudioContext running for
  // decode; enqueue is one-at-a-time (GPU-heavy). The row shows live progress.
  const generateStems = useCallback(
    async (track: LibTrack) => {
      // Web demo only: the browser is more constrained than the desktop app, so warn once
      // that live separation is heavy (confirm() works in a real browser; in Electron we
      // skip it since renderers don't support it and the desktop handles separation fine).
      const isWeb = (window as unknown as { __DJ_WEB__?: boolean }).__DJ_WEB__ === true;
      if (isWeb && !sessionStorage.getItem('stem-perf-warned')) {
        sessionStorage.setItem('stem-perf-warned', '1');
        const ok = window.confirm(
          'Generating stems runs an AI model in your browser. It downloads a ~126 MB model the first time and works your GPU hard while it runs (slower or older GPUs may stutter). Continue?',
        );
        if (!ok) return;
      }
      if (!started) {
        await start();
      }
      stemQueue.enqueue(track.id);
    },
    [stemQueue, started, start],
  );

  const reanalyzeTrack = useCallback(
    async (track: LibTrack) => {
      if (!started) await start();
      analysisQueue.enqueue([track.id]);
    },
    [analysisQueue, started, start],
  );

  // --- Playlist actions -----------------------------------------------------
  const addToPlaylist = useCallback(
    async (trackId: number, playlistId: number) => {
      await window.dj?.libraryAddToPlaylist?.(playlistId, trackId);
      if (activePlaylist === playlistId) void refresh(); // showing that playlist → reflect it
    },
    [activePlaylist, refresh],
  );

  const createPlaylistWith = useCallback(
    async (trackId?: number) => {
      const name = (await prompt({ title: 'New playlist', placeholder: 'Playlist name', okLabel: 'Create' }))?.trim();
      if (!name) return;
      const id = await window.dj?.libraryCreatePlaylist?.(name);
      if (id && trackId != null) await window.dj?.libraryAddToPlaylist?.(id, trackId);
      await loadPlaylists();
    },
    [loadPlaylists, prompt],
  );

  const removeFromActivePlaylist = useCallback(
    async (trackId: number) => {
      if (activePlaylist == null) return;
      await window.dj?.libraryRemoveFromPlaylist?.(activePlaylist, trackId);
      void refresh();
    },
    [activePlaylist, refresh],
  );

  const renameActivePlaylist = useCallback(async () => {
    if (activePlaylist == null) return;
    const cur = playlists.find((p) => p.id === activePlaylist)?.name ?? '';
    const name = (await prompt({ title: 'Rename playlist', initial: cur, okLabel: 'Rename' }))?.trim();
    if (!name) return;
    await window.dj?.libraryRenamePlaylist?.(activePlaylist, name);
    await loadPlaylists();
  }, [activePlaylist, playlists, loadPlaylists, prompt]);

  const deleteActivePlaylist = useCallback(async () => {
    if (activePlaylist == null) return;
    const name = playlists.find((p) => p.id === activePlaylist)?.name ?? 'this playlist';
    const ok = await prompt({
      title: `Delete "${name}"? Tracks stay in your library.`,
      confirm: true,
      okLabel: 'Delete',
    });
    if (!ok) return;
    await window.dj?.libraryDeletePlaylist?.(activePlaylist);
    setActivePlaylist(null);
    await loadPlaylists();
  }, [activePlaylist, playlists, loadPlaylists, prompt]);

  // --- Batch stems: queue every track of a list that has no stems yet -------------
  const batchStems = useCallback(
    async (rows: LibTrack[]) => {
      const todo = rows.filter((t) => !t.stemPath);
      if (!todo.length) {
        setDbNote('every track here already has stems');
        return;
      }
      if (!started) await start();
      for (const t of todo) stemQueue.enqueue(t.id);
      setDbNote(`queued stems for ${todo.length} track${todo.length === 1 ? '' : 's'} (runs in the background, gently while a deck plays)`);
    },
    [started, start, stemQueue],
  );

  // --- Crates -----------------------------------------------------------------
  const createCrateWith = useCallback(
    async (trackId?: number) => {
      const name = (await prompt({ title: 'New crate', placeholder: 'Crate name', okLabel: 'Create' }))?.trim();
      if (!name) return;
      const id = await window.dj?.libraryCreateCrate?.(name);
      if (id && trackId != null) await window.dj?.libraryAddToCrate?.(id, trackId);
      await loadCrates();
    },
    [loadCrates, prompt],
  );
  const toggleCrate = useCallback(
    async (trackId: number, crateId: number, inCrate: boolean) => {
      if (inCrate) await window.dj?.libraryRemoveFromCrate?.(crateId, trackId);
      else await window.dj?.libraryAddToCrate?.(crateId, trackId);
      await loadCrates();
      if (view.kind === 'crate' && view.id === crateId) void refresh();
    },
    [loadCrates, refresh, view],
  );
  const renameCrate = useCallback(
    async (crateId: number) => {
      const cur = crates.find((c) => c.id === crateId)?.name ?? '';
      const name = (await prompt({ title: 'Rename crate', initial: cur, okLabel: 'Rename' }))?.trim();
      if (!name) return;
      await window.dj?.libraryRenameCrate?.(crateId, name);
      await loadCrates();
    },
    [crates, loadCrates, prompt],
  );
  const deleteCrate = useCallback(
    async (crateId: number) => {
      const name = crates.find((c) => c.id === crateId)?.name ?? 'this crate';
      const ok = await prompt({ title: `Delete crate "${name}"? Tracks stay in your library.`, confirm: true, okLabel: 'Delete' });
      if (!ok) return;
      await window.dj?.libraryDeleteCrate?.(crateId);
      if (view.kind === 'crate' && view.id === crateId) setView({ kind: 'all' });
      await loadCrates();
    },
    [crates, loadCrates, prompt, view],
  );

  // --- Metadata edits (rating / color / comment / info dialog) ---------------
  const updateTrack = useCallback(
    async (id: number, patch: TrackMetadataPatch) => {
      await window.dj?.libraryUpdateTrack?.(id, patch);
      setTracks((prev) => prev.map((t) => (t.id === id ? { ...t, ...(patch as Partial<LibTrack>) } : t)));
      const t = tracks.find((x) => x.id === id);
      if (t && !IS_WEB) {
        void writeTagsIfEnabled(t, patch).then((err) => err && setDbNote(`tags not written: ${err}`));
      }
    },
    [tracks],
  );

  // --- Right-click context menu --------------------------------------------
  const openRowMenu = useCallback(
    (e: React.MouseEvent, t: LibTrack, i: number) => {
      e.preventDefault();
      setSelected(t.id);
      bus.set(LIBRARY, LibraryKeys.selectedIndex, i);
      const bpm = t.bpm ?? 0;
      const playlistItems: MenuItem[] = [
        { label: 'New playlist…', icon: '＋', onClick: () => void createPlaylistWith(t.id) },
        ...(playlists.length ? [{ separator: true } as MenuItem] : []),
        ...playlists.map((p) => ({ label: p.name, onClick: () => void addToPlaylist(t.id, p.id) })),
      ];
      const items: MenuItem[] = [
        ...Array.from({ length: NUM_DECKS }, (_, d) => ({
          label: `Load to Deck ${d + 1}`,
          icon: '▶',
          onClick: () => void loadToDeck(t, d),
        })),
        { separator: true },
        { label: 'Add to Playlist', icon: '☰', items: playlistItems },
        view.kind === 'autodj'
          ? { label: 'Remove from Auto DJ', icon: '✕', onClick: () => autodj.remove(i) }
          : { label: 'Add to Auto DJ', icon: '⏵', onClick: () => autodj.add([t.id]) },
        {
          label: 'Load to Sampler',
          icon: '▣',
          items: Array.from({ length: NUM_SAMPLERS }, (_, s) => ({ label: `Sampler ${s + 1}`, onClick: () => void loadToSampler(t, s) })),
        },
        ...(activePlaylist != null
          ? [
              {
                label: 'Remove from this playlist',
                icon: '✕',
                onClick: () => void removeFromActivePlaylist(t.id),
              } as MenuItem,
            ]
          : []),
        { separator: true },
        {
          label: 'Adjust BPM',
          icon: '♩',
          items: [
            { label: `Double  (${bpm ? Math.round(bpm * 2) : '-'})`, disabled: !bpm, onClick: () => void updateRowBpm(t.id, bpm * 2) },
            { label: `Halve  (${bpm ? Math.round(bpm / 2) : '-'})`, disabled: !bpm, onClick: () => void updateRowBpm(t.id, bpm / 2) },
            { label: `×2/3  (${bpm ? Math.round((bpm * 2) / 3) : '-'})`, disabled: !bpm, onClick: () => void updateRowBpm(t.id, (bpm * 2) / 3) },
            { label: `×3/4  (${bpm ? Math.round((bpm * 3) / 4) : '-'})`, disabled: !bpm, onClick: () => void updateRowBpm(t.id, (bpm * 3) / 4) },
          ],
        },
        { label: 'Re-analyze', icon: '↻', onClick: () => void reanalyzeTrack(t) },
        { separator: true },
        {
          label: 'Rating',
          icon: '★',
          items: [0, 1, 2, 3, 4, 5].map((r) => ({
            label: r === 0 ? 'No rating' : '★'.repeat(r),
            onClick: () => void updateTrack(t.id, { rating: r }),
          })),
        },
        {
          label: 'Color',
          icon: '●',
          items: [
            { label: 'No color', onClick: () => void updateTrack(t.id, { color: null }) },
            ...TRACK_COLORS.map((c) => ({
              label: c.name,
              icon: '●',
              onClick: () => void updateTrack(t.id, { color: c.rgb }),
            })),
          ],
        },
        { separator: true },
        { label: 'Info / edit tags…', icon: 'ⓘ', onClick: () => setInfoTrack(t) },
      ];
      setCtxMenu({ x: e.clientX, y: e.clientY, items });
      // Crate membership needs a lookup; patch the submenu in once it resolves.
      void window.dj?.libraryCratesForTrack?.(t.id).then((member) => {
        const crateItems: MenuItem[] = [
          { label: 'New crate…', icon: '＋', onClick: () => void createCrateWith(t.id) },
          ...(crates.length ? [{ separator: true } as MenuItem] : []),
          ...crates.map((c) => {
            const inCrate = member.includes(c.id);
            return { label: `${inCrate ? '✓ ' : '   '}${c.name}`, onClick: () => void toggleCrate(t.id, c.id, inCrate) };
          }),
        ];
        setCtxMenu((cur) =>
          cur && cur.items === items
            ? { ...cur, items: [...items.slice(0, 3), { label: 'Crates', icon: '▦', items: crateItems }, ...items.slice(3)] }
            : cur,
        );
      });
    },
    [
      bus,
      playlists,
      activePlaylist,
      loadToDeck,
      addToPlaylist,
      createPlaylistWith,
      removeFromActivePlaylist,
      updateRowBpm,
      reanalyzeTrack,
      updateTrack,
      loadToSampler,
      autodj,
      view,
      crates,
      createCrateWith,
      toggleCrate,
    ],
  );

  // Only the user-enabled columns render (header right-click toggles them).
  const visCols = COLUMNS.filter((c) => visible[c.id]);
  // Explicit table width = the two fixed utility cols (WAVE 112 + LOAD 72) + every VISIBLE
  // resizable column's width. Needed so table-layout:fixed honors the <col> widths.
  const FIXED_COLS_W = 112 + LOAD_COL_W;
  const tableWidth = FIXED_COLS_W + visCols.reduce((sum, c) => sum + (widths[c.id] ?? 0), 0);

  // Header right-click → show/hide columns (Mixxx / rekordbox). Built from the full set so
  // hidden ones can be turned back on.
  const openHeaderMenu = useCallback(
    (e: React.MouseEvent) => {
      e.preventDefault();
      setCtxMenu({
        x: e.clientX,
        y: e.clientY,
        items: COLUMNS.map((c) => ({
          label: `${visible[c.id] ? '✓ ' : '   '}${c.label}`,
          onClick: () => toggleColumn(c.id),
        })),
      });
    },
    [visible, toggleColumn],
  );

  const toggleSort = (col: SortCol) => {
    if (col === sortCol) {
      setSortDesc((d) => !d);
    } else {
      setSortCol(col);
      // stems: default to DESC so tracks WITH stems come first (then name); others ASC.
      setSortDesc(col === 'stems');
    }
  };

  return (
    <section className="library" aria-label="Library">
      <div className="library-toolbar">
        <input
          type="search"
          placeholder="search  (try  a:daft  bpm:120-130 )"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          className="library-search"
        />
        {IS_WEB ? (
          <button onClick={() => void onAddTrack()} title="Open an audio file to mix">
            + add track
          </button>
        ) : (
          <button onClick={onScan} disabled={!!scanning}>
            {scanning ? scanning : '+ add folder'}
          </button>
        )}
        {!IS_WEB && (
          <button
            onClick={onSync}
            disabled={!!scanning}
            title="Rescan all watched folders: add new songs, remove deleted ones"
          >
            ↻ sync
          </button>
        )}
        <button
          title={
            IS_WEB
              ? 'Add audio first. Import lists and cues by unique filename, or download a library file.'
              : 'Import rekordbox, Traktor, Apple Music, VirtualDJ, Serato, Mixxx, Engine DJ, M3U, CSV or MochaMix files'
          }
          onClick={(e) => {
            const sr = bus.get(MASTER, MasterKeys.sampleRate);
            const scope =
              view.kind === 'playlist'
                ? { playlistId: view.id }
                : view.kind === 'crate'
                  ? { crateId: view.id }
                  : {};
            const what =
              view.kind === 'playlist' || view.kind === 'crate' ? 'this list' : 'the library';
            const exp =
              (f: 'rekordbox-xml' | 'traktor-nml' | 'm3u' | 'csv' | 'mochamix-json') => () =>
                void window.dj
                  .libraryExportFile(f, sr, scope)
                  .then((p) => p && setDbNote(`exported ${p}`))
                  .catch((e) => setDbNote(String(e)));
            setCtxMenu({
              x: e.clientX,
              y: e.clientY,
              items: [
                {
                  label: 'Import library / playlist file…',
                  icon: '⇣',
                  onClick: () =>
                    void window.dj
                      .libraryImportFile(sr)
                      .then(async (r) => {
                        if (!r) return;
                        setDbNote(
                          `imported ${r.tracks} tracks, ${r.cues} cues, ${r.playlists} lists`,
                        );
                        await loadPlaylists();
                        await loadCrates();
                        void refresh();
                      })
                      .catch((e) => setDbNote(String(e))),
                },
                {
                  label: `Generate stems for every track in ${what === 'the library' ? 'this view' : what}`,
                  icon: '🎚',
                  onClick: () => void batchStems(tracks),
                },
                { separator: true },
                {
                  label: `Export ${what} as MochaMix Open Library (JSON)…`,
                  icon: '⇡',
                  onClick: exp('mochamix-json'),
                },
                {
                  label: `Export ${what} as rekordbox XML…`,
                  icon: '⇡',
                  onClick: exp('rekordbox-xml'),
                },
                { label: `Export ${what} as Traktor NML…`, icon: '⇡', onClick: exp('traktor-nml') },
                { label: `Export ${what} as M3U…`, icon: '⇡', onClick: exp('m3u') },
                { label: `Export ${what} as CSV…`, icon: '⇡', onClick: exp('csv') },
              ],
            });
          }}
        >
          ⇅ import / export
        </button>
        <button
          onClick={onReanalyze}
          disabled={!!scanning || analysisStatus.remaining > 0}
          title="Rebuild BPM/key/beats/downbeats/waveforms for the whole collection"
        >
          ↻ re-analyze all
        </button>
        <span className="library-count">{tracks.length} tracks</span>
        {analysisStatus.remaining > 0 && (
          <span className="library-analyzing" title="Analyzing tracks in the background">
            <span className="spin" /> analyzing {analysisStatus.remaining} left
          </span>
        )}
        {stemStatus.remaining > 0 && (
          <span className="library-stemming" title="Generating stems in the background">
            <span className="spin" />{' '}
            {stemStatus.phase === 'downloading'
              ? `downloading AI model (one-time)… ${Math.round(stemStatus.progress * 100)}%`
              : `stems processing ${stemStatus.remaining} left`}
          </span>
        )}
        {dbError && <span className="library-error">{dbError}</span>}
        {dbNote && <span className="library-count">{dbNote}</span>}
      </div>
      {view.kind === 'autodj' && (
        <div className="autodj-bar">
          <label title="Play requests first, then pick unplayed tracks from this library">
            <input
              type="checkbox"
              checked={autodj.smart}
              onChange={(e) => autodj.setSmart(e.target.checked)}
            />{' '}
            Smart DJ
          </label>
          <button
            className={autodjOn > 0.5 ? 'active' : ''}
            onClick={async () => {
              if (autodjOn <= 0.5 && !started) await start();
              bus.set(AUTODJ, AutoDjKeys.enabled, autodjOn > 0.5 ? 0 : 1);
            }}
          >
            {autodjOn > 0.5 ? '■ stop Auto DJ' : '▶ start Auto DJ'}
          </button>
          <button
            onClick={() => bus.set(AUTODJ, AutoDjKeys.fadeNow, 1)}
            title="Start the transition now"
          >
            fade now
          </button>
          <button
            onClick={() => bus.set(AUTODJ, AutoDjKeys.skipNext, 1)}
            title="Drop the next queued track"
          >
            skip
          </button>
          <button onClick={() => bus.set(AUTODJ, AutoDjKeys.shufflePlaylist, 1)}>shuffle</button>
          <select
            value={Math.round(autodjMode)}
            onChange={(e) => bus.set(AUTODJ, AutoDjKeys.mode, Number(e.target.value))}
            title="Where the transition starts"
          >
            <option value={0}>full track</option>
            <option value={1}>fade at outro</option>
            <option value={2}>skip silence</option>
          </select>
          <label title="Transition length in seconds (negative = a pause between tracks)">
            <input
              type="number"
              min={-10}
              max={60}
              value={Math.round(autodjTime)}
              onChange={(e) => bus.set(AUTODJ, AutoDjKeys.transition, Number(e.target.value) || 0)}
            />
            s
          </label>
          {autodj.smart && (
            <>
              <div role="group" aria-label="Energy direction" className="energy-buttons">
                {(['ease', 'steady', 'build'] as const).map((e) => (
                  <button
                    key={e}
                    aria-pressed={autodj.energy === e}
                    onClick={() => autodj.setEnergy(e)}
                    title="Steer tempo for automatic picks"
                  >
                    {e === 'ease' ? '↘ Ease' : e === 'steady' ? '→ Hold' : '↗ Build'}
                  </button>
                ))}
              </div>
              <button
                aria-pressed={autodj.favorite !== null}
                disabled={!autodjOn}
                title="Favor the current song’s genre, artist or compatible keys until cleared"
                onClick={() => autodj.likeCurrent()}
              >
                {autodj.favorite !== null ? '♥ Clear preference' : '♡ More like this'}
              </button>
            </>
          )}
          <span role="status" className="dj-next">
            {autodj.message ||
              (autodj.suggestion
                ? [
                    'Next · ' + (autodj.suggestion.track.title || autodj.suggestion.track.filename),
                    ...autodj.suggestion.why,
                  ].join(' · ')
                : autodj.smart
                  ? autodj.queue.length
                    ? 'Requests first, then automatic picks'
                    : 'Picks from your library without repeats'
                  : 'Queue only')}
          </span>
        </div>
      )}

      <div className="library-body">
        <aside
          className={`playlist-sidebar${focusArea > 0.5 ? ' pane-focused' : ''}`}
          aria-label="Playlists"
        >
          <button
            className={`pl-item${activePlaylist === null ? ' active' : ''}${
              focusArea > 0.5 && Math.round(plIndex) === 0 ? ' cursor' : ''
            }`}
            onClick={() => setActivePlaylist(null)}
          >
            <span className="pl-icon">♫</span> All Tracks
          </button>
          <button
            className={`pl-item${view.kind === 'radar' ? ' active' : ''}`}
            onClick={() => {
              setView({ kind: 'radar' });
              if (view.kind === 'radar') void refresh();
            }}
            title="Radar: next-track suggestions for what's playing (harmonic key, tempo, what you usually play next, genre). Click again to refresh."
          >
            <span className="pl-icon">◎</span> Radar
          </button>
          <button
            className={`pl-item${view.kind === 'autodj' ? ' active' : ''}`}
            onClick={() => setView({ kind: 'autodj' })}
            onDragOver={(e) => {
              if (e.dataTransfer.types.includes('application/x-dj-track-id')) e.preventDefault();
            }}
            onDrop={(e) => {
              const id = Number(e.dataTransfer.getData('application/x-dj-track-id'));
              if (id) autodj.add([id]);
            }}
            title="Auto DJ: plays the queue hands-free with beat-synced transitions · drop tracks here"
          >
            <span className="pl-icon">{autodjOn > 0.5 ? '▶' : '⏵'}</span> Auto DJ
            <span className="pl-count">{autodj.queue.length}</span>
          </button>
          {!IS_WEB && (
            <>
              <button
                className={`pl-item${view.kind === 'missing' ? ' active' : ''}`}
                onClick={() => setView({ kind: 'missing' })}
                title="Tracks whose file moved or was deleted (cues and grids are kept)"
              >
                <span className="pl-icon">⚠</span> Missing
              </button>
              <button
                className={`pl-item${view.kind === 'duplicates' ? ' active' : ''}`}
                onClick={() => setView({ kind: 'duplicates' })}
                title="Same artist + title (or same file name) in more than one place"
              >
                <span className="pl-icon">⧉</span> Duplicates
              </button>
              {view.kind === 'missing' && (
                <div className="pl-actions">
                  <button
                    onClick={() =>
                      void window.dj.libraryRelinkFolder().then((r) => {
                        if (!r) return;
                        setDbNote(`relinked ${r.relinked}, still missing ${r.stillMissing}`);
                        void refresh();
                      })
                    }
                    title="Pick the folder the files moved to; tracks are matched by file name"
                  >
                    ⌕ find moved files…
                  </button>
                </div>
              )}
            </>
          )}
          <div className="pl-heading">
            <span>Playlists</span>
            <button
              className="pl-add"
              title="New playlist"
              onClick={() => void createPlaylistWith()}
            >
              ＋
            </button>
          </div>
          {playlists.length === 0 && <div className="pl-empty">No playlists yet</div>}
          {playlists.map((p, pi) => (
            <button
              key={p.id}
              className={`pl-item${activePlaylist === p.id ? ' active' : ''}${
                focusArea > 0.5 && Math.round(plIndex) === pi + 1 ? ' cursor' : ''
              }`}
              onClick={() => setActivePlaylist(p.id)}
              onContextMenu={(e) => {
                e.preventDefault();
                setCtxMenu({
                  x: e.clientX,
                  y: e.clientY,
                  items: [
                    {
                      label: 'Generate stems for all tracks',
                      icon: '🎚',
                      onClick: () => void window.dj.libraryPlaylistTracks(p.id).then(batchStems),
                    },
                    {
                      label: 'Reorder as a set (new playlist)',
                      icon: '✦',
                      onClick: () =>
                        void window.dj
                          .libraryPlanSet({ playlistId: p.id }, `${p.name} (set)`)
                          .then(async (r) => {
                            setDbNote(`planned ${r.count} tracks into "${p.name} (set)"`);
                            await loadPlaylists();
                            setActivePlaylist(r.playlistId);
                          }),
                    },
                  ],
                });
              }}
              onDragOver={(e) => {
                if (e.dataTransfer.types.includes('application/x-dj-track-id')) e.preventDefault();
              }}
              onDrop={(e) => {
                const id = Number(e.dataTransfer.getData('application/x-dj-track-id'));
                if (id) void addToPlaylist(id, p.id);
              }}
              title="Click to view · drop a track here to add"
            >
              <span className="pl-icon">☰</span> {p.name}
            </button>
          ))}
          {activePlaylist !== null && (
            <div className="pl-actions">
              <button onClick={() => void renameActivePlaylist()} title="Rename this playlist">
                ✎ rename
              </button>
              <button onClick={() => void deleteActivePlaylist()} title="Delete this playlist">
                🗑 delete
              </button>
            </div>
          )}
          {!IS_WEB && drives.length > 0 && (
            <>
              <div className="pl-heading">
                <span>Devices</span>
              </div>
              {drives.map((d) => (
                <div key={d.root} className="drive-item">
                  <button
                    className={`pl-item${view.kind === 'drive' && view.root === d.root ? ' active' : ''}`}
                    onClick={() => setView({ kind: 'drive', root: d.root })}
                    title={`${d.root} (${d.kinds.join(', ')}). Click to show its tracks (import first).`}
                  >
                    <span className="pl-icon">⏏</span> {d.name}
                    <span className="pl-count">
                      {d.kinds.map((k) => k[0]!.toUpperCase()).join('')}
                    </span>
                  </button>
                  <button
                    className="tiny drive-import"
                    disabled={driveStatus[d.root] === 'importing…'}
                    title="Read this drive's library (tracks, cues, beatgrids, playlists/crates) into MochaMix. Tracks play from the drive."
                    onClick={async () => {
                      setDriveStatus((s) => ({ ...s, [d.root]: 'importing…' }));
                      try {
                        const r = await window.dj.driveImport(
                          d.root,
                          bus.get(MASTER, MasterKeys.sampleRate),
                        );
                        if (!r) {
                          setDriveStatus((s) => ({ ...s, [d.root]: 'Import cancelled' }));
                          return;
                        }
                        setDriveStatus((s) => ({
                          ...s,
                          [d.root]: `${r.tracks} tracks, ${r.cues} cues, ${r.playlists} lists`,
                        }));
                        await loadPlaylists();
                        await loadCrates();
                        setView({ kind: 'drive', root: d.root });
                        void refresh();
                      } catch (e) {
                        setDriveStatus((s) => ({
                          ...s,
                          [d.root]: `failed: ${String(e).slice(0, 80)}`,
                        }));
                      }
                    }}
                  >
                    import
                  </button>
                  {driveStatus[d.root] && <div className="pl-empty">{driveStatus[d.root]}</div>}
                </div>
              ))}
            </>
          )}
          <>
            <div className="pl-heading">
              <span>Crates</span>
              <button className="pl-add" title="New crate" onClick={() => void createCrateWith()}>
                ＋
              </button>
            </div>
            {crates.length === 0 && <div className="pl-empty">No crates yet</div>}
            {crates.map((c) => (
              <button
                key={`c${c.id}`}
                className={`pl-item${view.kind === 'crate' && view.id === c.id ? ' active' : ''}`}
                onClick={() => setView({ kind: 'crate', id: c.id })}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setCtxMenu({
                    x: e.clientX,
                    y: e.clientY,
                    items: [
                      {
                        label: 'Generate stems for all tracks',
                        icon: '🎚',
                        onClick: () => void window.dj.libraryCrateTracks(c.id).then(batchStems),
                      },
                      {
                        label: 'Plan a set from this crate',
                        icon: '✦',
                        onClick: () =>
                          void window.dj
                            .libraryPlanSet({ crateId: c.id }, `${c.name} (set)`)
                            .then(async (r) => {
                              setDbNote(
                                `planned ${r.count} tracks into "${c.name} (set)": harmonic order, rising tempo`,
                              );
                              await loadPlaylists();
                              setActivePlaylist(r.playlistId);
                            }),
                      },
                      { separator: true },
                      { label: 'Rename…', icon: '✎', onClick: () => void renameCrate(c.id) },
                      { label: 'Delete', icon: '🗑', onClick: () => void deleteCrate(c.id) },
                    ],
                  });
                }}
                onDragOver={(e) => {
                  if (e.dataTransfer.types.includes('application/x-dj-track-id'))
                    e.preventDefault();
                }}
                onDrop={(e) => {
                  const id = Number(e.dataTransfer.getData('application/x-dj-track-id'));
                  if (id) void toggleCrate(id, c.id, false);
                }}
                title="Click to view · drop a track to add · right-click to rename or delete"
              >
                <span className="pl-icon">▦</span> {c.name}
                <span className="pl-count">{c.count}</span>
              </button>
            ))}
            <div className="pl-heading">
              <span>History</span>
            </div>
            {history.length === 0 && <div className="pl-empty">Nothing played yet</div>}
            {history.slice(0, 30).map((h) => (
              <button
                key={`h${h.id}`}
                className={`pl-item${view.kind === 'history' && view.id === h.id ? ' active' : ''}`}
                onClick={() => setView({ kind: 'history', id: h.id })}
                title="Tracks loaded in this session, in play order"
              >
                <span className="pl-icon">⟲</span> {h.name}
                <span className="pl-count">{h.count}</span>
              </button>
            ))}
          </>
        </aside>

        <div className="library-table-wrap">
          <table
            className="library-table"
            /* explicit total width = sum of all column widths, so table-layout:fixed honors
             each <col> px width literally. (width:max-content in CSS made the table re-derive
             column widths from content and IGNORE the <col> widths — resize did nothing.) */
            style={{ width: `${tableWidth}px` }}
          >
            <colgroup>
              <col className="col-wave" />
              {visCols.map((c) => (
                <col key={c.id} style={{ width: `${widths[c.id]}px` }} />
              ))}
              <col className="col-load" style={{ width: `${LOAD_COL_W}px` }} />
            </colgroup>
            <thead>
              <tr onContextMenu={openHeaderMenu} title="Right-click to show/hide columns">
                <th className="th-wave">WAVE</th>
                {visCols.map((c) => (
                  <th
                    key={c.id}
                    onClick={
                      c.sort
                        ? () => {
                            if (!didJustResize()) toggleSort(c.sort!);
                          }
                        : undefined
                    }
                    className={c.sort && sortCol === c.sort ? 'sorted' : ''}
                    title={
                      c.id === 'stems' ? 'Sort tracks with stems first, then by name' : undefined
                    }
                  >
                    {c.label}
                    {c.sort && sortCol === c.sort ? (sortDesc ? ' ▼' : ' ▲') : ''}
                    {/* drag the right edge to resize; double-click to reset all widths */}
                    <span
                      className="col-resize"
                      onPointerDown={(e) => onResizeStart(c.id, e)}
                      onClick={(e) => e.stopPropagation()} // don't trigger sort
                      onDoubleClick={(e) => {
                        e.stopPropagation();
                        resetColumns();
                      }}
                      title="Drag to resize · double-click to reset"
                    />
                  </th>
                ))}
                <th>LOAD</th>
              </tr>
            </thead>
            <tbody>
              {tracks.map((t, i) => (
                <tr
                  key={t.id}
                  ref={(el) => {
                    if (el) rowRefs.current.set(t.id, el);
                    else rowRefs.current.delete(t.id);
                  }}
                  className={selected === t.id ? 'selected' : ''}
                  style={
                    t.color
                      ? ({ '--row-color': cssRgb(t.color) } as React.CSSProperties)
                      : undefined
                  }
                  data-color={t.color ? '1' : undefined}
                  draggable
                  onDragStart={(e) => {
                    e.dataTransfer.setData('application/x-dj-track-id', String(t.id));
                    e.dataTransfer.effectAllowed = 'copy';
                  }}
                  onClick={() => {
                    setSelected(t.id);
                    // Keep the controller's selection index in sync with mouse clicks.
                    bus.set(LIBRARY, LibraryKeys.selectedIndex, i);
                  }}
                  onDoubleClick={() => void loadToDeck(t, firstStoppedDeck())}
                  onContextMenu={(e) => openRowMenu(e, t, i)}
                  title="Double-click → first stopped deck · right-click for more · drag onto a deck"
                >
                  <td className="td-wave">
                    <RowWaveform
                      trackId={t.id}
                      analyzing={analysisStatus.current.has(t.id)}
                      done={analysisStatus.done.has(t.id)}
                      hasStems={!!t.stemPath}
                    />
                  </td>
                  {visible.artist && <td>{t.artist}</td>}
                  {visible.title && <td>{t.title}</td>}
                  {visible.album && <td>{t.album}</td>}
                  {visible.genre && <td>{t.genre}</td>}
                  {visible.bpm && <BpmCell bpm={t.bpm} onSet={(v) => void updateRowBpm(t.id, v)} />}
                  {visible.key && (
                    <td className={`lib-key${keyCompatible(t.key) ? ' key-compatible' : ''}`}>
                      {displayKey(t.key, keyNotation)}
                    </td>
                  )}
                  {visible.time && <td className="num">{fmtDur(t.duration)}</td>}
                  {visible.year && <td className="num">{t.year ?? ''}</td>}
                  {visible.added && (
                    <td className="lib-added" title={t.dateAdded ?? ''}>
                      {fmtAdded(t.dateAdded)}
                    </td>
                  )}
                  {visible.path && (
                    <td className="lib-path" title={t.location}>
                      {t.location}
                    </td>
                  )}
                  {visible.rating && (
                    <td className="lib-rating">
                      <RatingCell
                        rating={t.rating ?? 0}
                        onSet={(r) => void updateTrack(t.id, { rating: r })}
                      />
                    </td>
                  )}
                  {visible.plays && <td className="num">{t.timesPlayed || ''}</td>}
                  {visible.lastPlayed && (
                    <td className="lib-added" title={t.lastPlayed ?? ''}>
                      {fmtAdded(t.lastPlayed ?? null)}
                    </td>
                  )}
                  {visible.comment && (
                    <CommentCell
                      comment={t.comment ?? ''}
                      onSet={(c) => void updateTrack(t.id, { comment: c || null })}
                    />
                  )}
                  {visible.stems && (
                    <td className="stem-cell">
                      <StemCell track={t} status={stemStatus} onGenerate={generateStems} />
                    </td>
                  )}
                  <td className="load-cells">
                    {Array.from({ length: NUM_DECKS }, (_, d) => (
                      <button
                        key={d}
                        className="tiny"
                        onClick={(e) => {
                          e.stopPropagation();
                          void loadToDeck(t, d);
                        }}
                        title={`Load to deck ${d + 1}`}
                      >
                        {d + 1}
                      </button>
                    ))}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
      <ContextMenu state={ctxMenu} onClose={() => setCtxMenu(null)} />
      {promptModal}
      {infoTrack && (
        <TrackInfoModal
          track={infoTrack}
          onClose={() => setInfoTrack(null)}
          onSave={(patch) => void updateTrack(infoTrack.id, patch)}
        />
      )}
    </section>
  );
}

/** 5 clickable stars; clicking the current rating clears it. */
function RatingCell({ rating, onSet }: { rating: number; onSet: (r: number) => void }): React.JSX.Element {
  const [hover, setHover] = useState(0);
  const shown = hover || rating;
  return (
    <span className="stars" onMouseLeave={() => setHover(0)}>
      {[1, 2, 3, 4, 5].map((n) => (
        <span
          key={n}
          className={n <= shown ? 'star on' : 'star'}
          onMouseEnter={() => setHover(n)}
          onClick={(e) => {
            e.stopPropagation();
            onSet(n === rating ? 0 : n);
          }}
          onDoubleClick={(e) => e.stopPropagation()}
        >
          ★
        </span>
      ))}
    </span>
  );
}

/** Comment cell: double-click to edit inline, Enter saves, Esc cancels. */
function CommentCell({ comment, onSet }: { comment: string; onSet: (c: string) => void }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [val, setVal] = useState(comment);
  if (editing) {
    return (
      <td className="lib-comment editing" onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
        <input
          autoFocus
          value={val}
          onChange={(e) => setVal(e.target.value)}
          onBlur={() => {
            setEditing(false);
            if (val !== comment) onSet(val.trim());
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') (e.target as HTMLInputElement).blur();
            if (e.key === 'Escape') {
              setVal(comment);
              setEditing(false);
            }
          }}
        />
      </td>
    );
  }
  return (
    <td
      className="lib-comment"
      title={comment ? `${comment} (double-click to edit)` : 'Double-click to add a comment'}
      onDoubleClick={(e) => {
        e.stopPropagation();
        setVal(comment);
        setEditing(true);
      }}
    >
      {comment}
    </td>
  );
}

function fmtDur(s: number | null): string {
  if (!s) return '';
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

/** Compact added-date: "Jun 28" this year, "Jun 28 '25" otherwise. Input is a SQLite
 *  datetime string ("2026-06-28 22:35:14"); parse the date part safely. */
function fmtAdded(s: string | null): string {
  if (!s) return '';
  const [y, mo, d] = s.slice(0, 10).split('-').map(Number);
  if (!y || !mo || !d) return '';
  const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const cur = new Date().getFullYear();
  const base = `${MONTHS[mo - 1]} ${d}`;
  return y === cur ? base : `${base} '${String(y).slice(2)}`;
}

/**
 * Editable BPM cell (Mixxx Adjust BPM). Double-click to type an exact value; hover shows
 * ½ / ×2 buttons to fix octave errors. Every edit persists + locks the BPM via onSet.
 */
function BpmCell({ bpm, onSet }: { bpm: number; onSet: (v: number) => void }): React.JSX.Element {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState('');
  if (editing) {
    const commit = () => {
      const v = parseFloat(text);
      if (v > 0) onSet(v);
      setEditing(false);
    };
    return (
      <td className="num bpm-cell">
        <input
          className="bpm-input"
          autoFocus
          defaultValue={bpm > 0 ? bpm.toFixed(1) : ''}
          onChange={(e) => setText(e.target.value)}
          onBlur={commit}
          onKeyDown={(e) => {
            if (e.key === 'Enter') commit();
            else if (e.key === 'Escape') setEditing(false);
          }}
          onClick={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
        />
      </td>
    );
  }
  return (
    <td
      className="num bpm-cell"
      onDoubleClick={(e) => {
        e.stopPropagation();
        setText('');
        setEditing(true);
      }}
      title="Double-click to edit BPM"
    >
      <span className="bpm-val">{bpm > 0 ? bpm.toFixed(0) : ''}</span>
      <span className="bpm-oct">
        <button
          className="micro"
          title="Halve BPM"
          onClick={(e) => {
            e.stopPropagation();
            if (bpm > 0) onSet(bpm / 2);
          }}
        >
          /2
        </button>
        <button
          className="micro"
          title="Double BPM"
          onClick={(e) => {
            e.stopPropagation();
            if (bpm > 0) onSet(bpm * 2);
          }}
        >
          x2
        </button>
      </span>
    </td>
  );
}

/**
 * Per-row stems control: a "Generate" button → live progress bar while generating
 * (where the button was) → a "✓ stems" badge when done. The headline feature:
 * generate 4 separable stems on the GPU for live mashups.
 */
function StemCell({
  track,
  status,
  onGenerate,
}: {
  track: LibTrack;
  status: StemStatus;
  onGenerate: (t: LibTrack) => void;
}): React.JSX.Element {
  const hasStems = !!track.stemPath || track.stemsGeneratedAt > 0 || status.done.has(track.id);
  const generating = status.current === track.id;
  // queued = THIS track is waiting in the queue (not just "something is queued").
  const queued = status.queued.has(track.id);

  if (generating) {
    const pct = Math.round(status.progress * 100);
    const downloading = status.phase === 'downloading';
    return (
      <div
        className="stem-progress"
        title={
          downloading
            ? `Downloading the AI stem model (one-time, ~126 MB) — ${pct}%`
            : `${status.phase ?? ''} ${pct}%`
        }
      >
        <div className="stem-progress-bar" style={{ width: `${pct}%` }} />
        <span className="stem-progress-label">
          {downloading ? `model ${pct}%` : `${pct}%`}
        </span>
      </div>
    );
  }
  if (hasStems) {
    return (
      <span className="stem-done" title="Stems generated (4 separable stems)">
        ✓ stems
      </span>
    );
  }
  if (status.failed.has(track.id)) {
    return (
      <button
        className="tiny stem-btn stem-retry"
        onClick={(e) => {
          e.stopPropagation();
          onGenerate(track);
        }}
        title="Stem generation failed. Click to retry"
      >
        ↻ retry
      </button>
    );
  }
  return (
    <button
      className="tiny stem-btn"
      disabled={queued}
      onClick={(e) => {
        e.stopPropagation();
        onGenerate(track);
      }}
      title="Generate 4 stems (drums/bass/other/vocals) on the GPU"
    >
      {queued ? 'queued' : 'gen stems'}
    </button>
  );
}
