import {fileURLToPath} from 'node:url'
import { dirname, basename, resolve } from 'node:path';
import {
  cueTypeToCueKind,
  normalizePath,
  type InteropTrack,
  type InteropLibrary,
  type InteropPlaylist,
} from '@dj/interop';
import type { DatabaseSync } from 'node:sqlite';

interface Entry {
  id: number;
  trackId: number;
  nextEntityId: number;
}
function ordered(entries: Entry[]) {
  const targets = new Set(entries.map((e) => e.nextEntityId));
  const byId = new Map(entries.map((e) => [e.id, e]));
  const ids: number[] = [];
  // A broken link or cycle should neither hang import nor drop the remaining songs.
  for (const head of [...entries.filter((e) => !targets.has(e.id)), ...entries]) {
    let e: Entry | undefined = head;
    while (e && byId.delete(e.id)) {
      ids.push(e.trackId);
      e = byId.get(e.nextEntityId);
    }
  }
  return ids;
}
function engine(db: DatabaseSync, file: string): InteropLibrary {
  const dir = dirname(file);
  const base = basename(dir).toLowerCase() === 'database2' ? dirname(dir) : dir;
  const tracks = new Map<number, InteropTrack>();
  for (const r of db
    .prepare(
      'SELECT id,path,title,artist,album,genre,bpmAnalyzed,bpm FROM Track WHERE path IS NOT NULL',
    )
    .iterate()) {
    const path = normalizePath(String(r.path));
    if (!path) continue;
    const location = /^[a-z]:\//i.test(path) ? path : normalizePath(resolve(base, path));
    const bpm = Number(r.bpmAnalyzed) || Number(r.bpm);
    tracks.set(Number(r.id), {
      location,
      cues: [],
      title: String(r.title ?? ''),
      artist: String(r.artist ?? ''),
      album: String(r.album ?? ''),
      genre: String(r.genre ?? ''),
      ...(bpm > 0 ? { bpm } : {}),
    });
  }
  const groups = new Map<number, Entry[]>();
  for (const r of db
    .prepare('SELECT id,listId,trackId,nextEntityId FROM PlaylistEntity ORDER BY id')
    .iterate()) {
    const list = Number(r.listId);
    if (!groups.has(list)) groups.set(list, []);
    groups
      .get(list)!
      .push({ id: Number(r.id), trackId: Number(r.trackId), nextEntityId: Number(r.nextEntityId) });
  }
  const lists = new Map(
    db
      .prepare('SELECT id,title,parentListId FROM Playlist')
      .all()
      .map((r) => [Number(r.id), { name: String(r.title), parent: Number(r.parentListId) }]),
  );
  const playlists: InteropPlaylist[] = [];
  for (const [id, entries] of groups) {
    const list = lists.get(id);
    if (!list) continue;
    const path: string[] = [];
    const seen = new Set([id]);
    let parent = list.parent;
    while (lists.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      const p = lists.get(parent)!;
      path.unshift(p.name);
      parent = p.parent;
    }
    playlists.push({
      kind: 'playlist',
      name: list.name,
      path,
      trackLocations: ordered(entries).flatMap((n) => tracks.get(n)?.location ?? []),
    });
  }
  return { tracks: [...tracks.values()], playlists };
}
function mixxx(db: DatabaseSync): InteropLibrary {
  const tracks = new Map<number, InteropTrack>();
  for (const r of db
    .prepare(
      'SELECT l.id,t.location,l.title,l.artist,l.album,l.genre,l.bpm,l.samplerate,l.duration,l.key,l.rating FROM library l JOIN track_locations t ON l.location=t.id WHERE l.mixxx_deleted=0',
    )
    .iterate()) {
    tracks.set(Number(r.id), {
      location: normalizePath(String(r.location)),
      title: String(r.title ?? ''),
      artist: String(r.artist ?? ''),
      album: String(r.album ?? ''),
      genre: String(r.genre ?? ''),
      key: String(r.key ?? ''),
      rating: Number(r.rating),
      bpm: Number(r.bpm),
      sampleRate: Number(r.samplerate),
      durationSec: Number(r.duration),
      cues: [],
    });
  }
  for (const r of db
    .prepare('SELECT track_id,type,position,length,hotcue,label,color FROM cues')
    .iterate()) {
    const track = tracks.get(Number(r.track_id));
    const kind = cueTypeToCueKind(Number(r.type));
    if (!track || !kind || !track.sampleRate || Number(r.position) < 0) continue;
    const scale = track.sampleRate * 2;
    const startSec = Number(r.position) / scale;
    track.cues.push({
      kind,
      index: Number(r.hotcue),
      startSec,
      ...(Number(r.length) > 0 ? { endSec: startSec + Number(r.length) / scale } : {}),
      ...(r.label ? { label: String(r.label) } : {}),
      ...(r.color != null ? { color: Number(r.color) & 0xffffff } : {}),
    });
  }
  const playlists: InteropPlaylist[] = [];
  for (const [kind, sql] of [
    [
      'playlist',
      'SELECT p.id,p.name,t.track_id FROM Playlists p JOIN PlaylistTracks t ON p.id=t.playlist_id WHERE p.hidden=0 ORDER BY p.id,t.position',
    ],
    [
      'crate',
      'SELECT c.id,c.name,t.track_id FROM crates c JOIN crate_tracks t ON c.id=t.crate_id ORDER BY c.id,t.track_id',
    ],
  ] as const) {
    const byId = new Map<number, InteropPlaylist>();
    for (const r of db.prepare(sql).iterate()) {
      const track = tracks.get(Number(r.track_id));
      if (!track) continue;
      const id = Number(r.id);
      if (!byId.has(id)) byId.set(id, { kind, name: String(r.name), path: [], trackLocations: [] });
      byId.get(id)!.trackLocations.push(track.location);
    }
    playlists.push(...byId.values());
  }
  return { tracks: [...tracks.values()], playlists };
}

export async function readSqliteLibrary(file: string) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
    const names = new Set(
      db
        .prepare("SELECT lower(name) AS name FROM sqlite_master WHERE type='table'")
        .all()
        .map((x) => x.name),
    );
    if(names.has('coretracks')){const tracks:InteropTrack[]=[];for(const row of db.prepare('SELECT t.Uri,t.Title,a.Name AS Artist,b.Title AS Album FROM CoreTracks t LEFT JOIN CoreArtists a ON t.ArtistID=a.ArtistID LEFT JOIN CoreAlbums b ON t.AlbumID=b.AlbumID').iterate()){if(String(row.Uri).startsWith('file:///'))tracks.push({location:fileURLToPath(String(row.Uri)),title:String(row.Title??''),artist:String(row.Artist??''),album:String(row.Album??''),cues:[]})}return {tracks,playlists:[]}}
    if (names.has('playlistentity') && names.has('track')) return engine(db, file);
    if (names.has('library') && names.has('track_locations')) return mixxx(db);
    throw new Error('Expected an Engine DJ, Banshee or Mixxx database');
  } finally {
    db.close();
  }
}
