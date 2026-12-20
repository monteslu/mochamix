import {
  unnest,parseLibraryFile,
  writeLibraryFile,
  storedCues,
  exportTrack,
} from '../shared/library-files.js';
import type { InteropLibrary } from '@dj/interop';
import { planSet, rankSuggestions } from '@dj/db/suggest';
import type { DjApi, LibTrack, StoredCue } from '../shared/ipc.js';

// The same pure planner as desktop, backed by this tab's files and play history.
// No access to the Node database or the user's filesystem is required.
export function browserLibrary(
  lib: Map<number, LibTrack>,
  webCues = new Map<number, StoredCue[]>(),
) {
  type List = { name: string; ids: number[] };
  const playlists = new Map<number, List>(),
    crates = new Map<number, List>();
  const history: number[] = [];
  const historyId = -1;
  let next = 1;
  const create = (lists: Map<number, List>, name: string, ids: number[] = []) => {
    const id = next++;
    lists.set(id, { name, ids });
    return id;
  };
  const rows = (ids: number[] = []) => ids.flatMap((id) => lib.get(id) ?? []);
  const rankingRow = (t: LibTrack) => ({
    ...t,
    dateAdded: t.dateAdded ?? '',
    samplerate: null,
    color: t.color ?? null,
    comment: t.comment ?? null,
    lastPlayed: t.lastPlayed ?? null,
  });
  function playedAfter(id: number) {
    const counts = new Map<number, number>();
    history.forEach((track, i) => {
      const following = history[i + 1];
      if (track === id && following != null)
        counts.set(following, (counts.get(following) ?? 0) + 1);
    });
    return counts;
  }
  const settings = new Map<string, string>();
  const waveforms = new Map<number, Uint8Array>(),
    downbeats = new Map<number, Uint8Array>();
  const lyrics = new Map<number, Awaited<ReturnType<DjApi['libraryLyrics']>>>();
  const analyzed = new Set([...lib.keys()]);
  const locked = new Set<number>();
  return {
    libraryImportFile: async (sr) => {
      const file = await new Promise<File | null>((resolve) => {
        const input = document.createElement('input');
        input.type = 'file';
        input.onchange = () => resolve(input.files?.[0] ?? null);
        input.oncancel = () => resolve(null);
        input.click();
      });
      if (!file) return null;
      const data = parseLibraryFile(file.name, new Uint8Array(await file.arrayBuffer()), '/');
      const byName = new Map<string, LibTrack | null>();
      for (const t of lib.values()) {
        const name = t.filename.toLowerCase();
        byName.set(name, byName.has(name) ? null : t);
      }
      const matched = new Map<string, LibTrack>();
      const used = new Set<number>();
      for (const t of data.tracks) {
        const name = t.location.replaceAll('\\', '/').split('/').pop()!;
        const track = byName.get(name.toLowerCase());
        if (!track || used.has(track.id))
          throw new Error('Add one unique audio file for ' + name + ' before importing.');
        matched.set(t.location, track);
        used.add(track.id);
      }
      let cues = 0;
      for (const t of data.tracks) {
        const track = matched.get(t.location)!;
        if(t.beatgrid?.length&&!settings.has('grid:'+track.id))settings.set('grid:'+track.id,JSON.stringify(t.beatgrid))
        const imported = storedCues(t, sr || 48000);
        if (imported.length && !webCues.get(track.id)?.length) {
          webCues.set(track.id, imported);
          settings.set('originalCues:'+track.id,JSON.stringify({source:t.cues,saved:imported}))
          cues += imported.length;
        }
        if (t.bpm && t.bpm > 0) {
          locked.add(track.id);
          track.bpm = t.bpm;
          track.firstBeatFrame = Math.round((t.firstBeatSec ?? 0) * (sr || 48000));
        }
        for (const k of [
          'title',
          'artist',
          'genre',
          'album',
          'key',
          'comment',
          'rating',
          'color',
        ] as const) {
          if (t[k] != null) Object.assign(track, { [k]: t[k] });
        }
      }
      for (const list of data.playlists) {
        const ids = list.trackLocations.flatMap((path) => matched.get(path)?.id ?? []);
        create(
          list.kind === 'crate' ? crates : playlists,
          [...list.path, list.name].join(' / '),
          ids,
        );
      }
      return { tracks: matched.size, cues, playlists: data.playlists.length };
    },
    libraryExportFile: async (format, sr, scope = {}) => {
      const selected =
        scope.playlistId != null
          ? playlists.get(scope.playlistId)
          : scope.crateId != null
            ? crates.get(scope.crateId)
            : undefined;
      const tracks = selected ? rows([...new Set(selected.ids)]) : [...lib.values()];
      const filenames = new Set(tracks.map((t) => t.filename.toLowerCase()));
      if (filenames.size !== tracks.length)
        throw new Error('Duplicate filenames. Export a smaller selection.');
      const data: InteropLibrary = {
        tracks: tracks.map(t=>{
 const rows=webCues.get(t.id)??[]
 const track=exportTrack({...t,location:'/'+t.filename},rows,sr||48000)
 const original=JSON.parse(settings.get('originalCues:'+t.id)||'null')
 if(original&&JSON.stringify(original.saved)===JSON.stringify(rows))track.cues=original.source
 const grid=settings.get('grid:'+t.id)
 if(grid)track.beatgrid=JSON.parse(grid)
 return track
 }),
        playlists: [],
      };
      for (const [kind, lists] of [
        ['playlist', playlists],
        ['crate', crates],
      ] as const) {
        for (const list of lists.values()) {
          if (selected && selected !== list) continue;
          if (!selected && (format === 'm3u' || format === 'csv')) continue;
          data.playlists.push({
            kind,
            ...unnest(list.name),
            trackLocations: rows(list.ids).map((t) => '/' + t.filename),
          });
        }
      }
      const ext = {
        'mochamix-json': 'json',
        'traktor-nml': 'nml',
        'rekordbox-xml': 'xml',
        m3u: 'm3u',
        csv: 'csv',
      }[format];
      const name = 'MochaMix.' + ext;
      const text = writeLibraryFile(data, format);
      downloadFile(name, format === 'm3u' ? text.replace(/^\//gm, '') : text);
      return name;
    },
    settingsGet: async (key) => settings.get(key) ?? null,
    settingsSet: async (key, value) => {
      settings.set(key, value);
    },
    librarySetAnalysis: async (id, a) => {
      const t = lib.get(id);
      if (!t) return;
      if (a.bpmLocked !== undefined) {
        if (a.bpmLocked) locked.add(id);
        else locked.delete(id);
      }
      if (!locked.has(id) || a.bpmLocked !== undefined) {
        if (a.bpm != null) t.bpm = a.bpm;
        if (a.firstBeatFrame != null) t.firstBeatFrame = a.firstBeatFrame;
        if (a.downbeats) downbeats.set(id, a.downbeats);
      }
      if (a.key != null) t.key = a.key;
      if (a.waveform) waveforms.set(id, a.waveform);
      if (a.analyzedAt) analyzed.add(id);
    },
    libraryWaveform: async (id) => waveforms.get(id) ?? null,
    libraryDownbeats: async (id) => downbeats.get(id) ?? null,
    libraryUnanalyzed: async (limit) =>
      [...lib.keys()].filter((id) => !analyzed.has(id)).slice(0, limit),
    libraryReanalyzeAll: async () => {
      analyzed.clear();
      return lib.size;
    },
    libraryStemless: async (limit) =>
      [...lib.values()]
        .filter((t) => !t.stemPath)
        .map((t) => t.id)
        .slice(0, limit),
    libraryIncrementPlay: async (id) => {
      const t = lib.get(id);
      if (!t) return;
      t.timesPlayed++;
      t.lastPlayed = new Date().toISOString();
      if (history.at(-1) !== id) history.push(id);
    },
    libraryHistory: async () =>
      history.length ? [{ id: historyId, name: 'This session', count: history.length }] : [],
    libraryPlaylists: async () =>
      Array.from(playlists, ([id, l]) => ({ id, name: l.name, hidden: 0 })),
    libraryPlaylistTracks: async (id) => rows(id === historyId ? history : playlists.get(id)?.ids),
    libraryCreatePlaylist: async (name) => create(playlists, name),
    libraryAddToPlaylist: async (id, t) => {
      playlists.get(id)?.ids.push(t);
    },
    libraryRemoveFromPlaylist: async (id, t) => {
      const l = playlists.get(id);
      if (l) l.ids = l.ids.filter((x) => x !== t);
    },
    libraryRenamePlaylist: async (id, name) => {
      const l = playlists.get(id);
      if (l) l.name = name;
    },
    libraryDeletePlaylist: async (id) => {
      playlists.delete(id);
    },
    libraryCrates: async () =>
      Array.from(crates, ([id, l]) => ({ id, name: l.name, count: l.ids.length })),
    libraryCrateTracks: async (id) => rows(crates.get(id)?.ids),
    libraryCreateCrate: async (name) => create(crates, name),
    libraryAddToCrate: async (id, t) => {
      const l = crates.get(id);
      if (l && !l.ids.includes(t)) l.ids.push(t);
    },
    libraryRemoveFromCrate: async (id, t) => {
      const l = crates.get(id);
      if (l) l.ids = l.ids.filter((x) => x !== t);
    },
    libraryRenameCrate: async (id, name) => {
      const l = crates.get(id);
      if (l) l.name = name;
    },
    libraryDeleteCrate: async (id) => {
      crates.delete(id);
    },
    libraryCratesForTrack: async (t) =>
      [...crates.keys()].filter((id) => crates.get(id)?.ids.includes(t)),
    libraryLyrics: async (id) => lyrics.get(id) ?? null,
    librarySetLyrics: async (id, l) => {
      lyrics.set(id, l);
    },
    libraryUpdateTrack: async (id, patch) => {
      const t = lib.get(id);
      if (t) Object.assign(t, patch);
    },
    librarySuggest: async (id, limit) => {
      const t = lib.get(id);
      return t
        ? rankSuggestions(
            rankingRow(t),
            Array.from(lib.values(), rankingRow),
            playedAfter(id),
            limit,
          )
        : [];
    },
    libraryPlanSet: async (src, name) => {
      const source =
        src.crateId != null ? crates.get(src.crateId) : playlists.get(src.playlistId ?? -1);
      if (!source) throw new Error('Choose a playlist or crate');
      const ids = planSet(rows(source.ids).map(rankingRow), playedAfter).map((t) => t.id);
      return { playlistId: create(playlists, name, ids), count: ids.length };
    },
  } satisfies Partial<DjApi>;
}

export function downloadFile(name: string, data: BlobPart) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}
