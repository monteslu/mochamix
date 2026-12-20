/**
 * LibraryDb — the library database (Mixxx TrackCollection analog,
 * 05-library-and-data.md §1.3). Owns the SQLite connection + the repository
 * methods. Main-process only. Backed by pure-WASM SQLite (node-sqlite3-wasm via
 * the SqliteDb adapter): no native addon, no electron-rebuild, no toolchain.
 */

import { SqliteDb } from './sqlite.js';
import { migrate } from './schema.js';
import { parseSearch } from './search.js';
import { rankSuggestions, type Suggestion } from './suggest.js';
import { CueType, type CueRow, type TrackInput, type TrackRow, type TrackMetadataPatch } from './types.js';

export interface QueryOptions {
  trackId?: number;
  search?: string;
  sortColumn?: string;
  sortDesc?: boolean;
  limit?: number;
  offset?: number;
}

const SORTABLE = new Set([
  'artist',
  'title',
  'album',
  'genre',
  'year',
  'duration',
  'bpm',
  'rating',
  'dateAdded',
  'timesPlayed',
  'stems',
  'key',
  'path',
  'comment',
  'lastPlayed',
  'color',
]);

const SORT_COLUMN_SQL: Record<string, string> = {
  dateAdded: 'datetime_added',
  timesPlayed: 'timesplayed',
  path: 't.location',
  // Camelot keys sort numerically (2A before 10A), then A before B.
  key: "CAST(key AS INTEGER), key",
  lastPlayed: 'last_played_at',
  comment: 'comment COLLATE NOCASE',
  // Stems: tracks that HAVE a generated .stem.mp4 first, then by title. The leading
  // expression is a boolean (1/0); appending title makes it the tiebreaker.
  stems: "(CASE WHEN stem_path IS NOT NULL AND stem_path != '' THEN 1 ELSE 0 END)",
};

export class LibraryDb {
  private readonly db: SqliteDb;

  constructor(path: string) {
    this.db = new SqliteDb(path);
    migrate(this.db);
  }

  close(): void {
    this.db.close();
  }

  /** Raw handle (for advanced callers / tests). */
  get raw(): SqliteDb {
    return this.db;
  }

  // --- Tracks ---------------------------------------------------------------

  /**
   * Insert a track (location + metadata), or return the existing id if the
   * location is already known. Returns the track id.
   */
  upsertTrack(input: TrackInput): number {
    const insertLoc = this.db.prepare(
      `INSERT INTO track_locations (location, filename, directory, filesize)
       VALUES (@location, @filename, @directory, @filesize)
       ON CONFLICT(location) DO UPDATE SET filename=excluded.filename
       RETURNING id`,
    );
    const existing = this.db
      .prepare(`SELECT l.id FROM library l JOIN track_locations t ON l.location = t.id WHERE t.location = ?`)
      .get(input.location) as { id: number } | undefined;
    if (existing) {
      return existing.id;
    }
    const tx = this.db.transaction((inp: TrackInput) => {
      const loc = insertLoc.get({
        location: inp.location,
        filename: inp.filename ?? inp.location.split(/[\\/]/).pop() ?? '',
        directory: inp.directory ?? '',
        filesize: inp.filesize ?? 0,
      }) as { id: number };
      const info = this.db
        .prepare(
          `INSERT INTO library
           (location, artist, title, album, album_artist, genre, composer, comment,
            year, tracknumber, duration, bitrate, samplerate, channels, filetype)
           VALUES
           (@location, @artist, @title, @album, @albumArtist, @genre, @composer, @comment,
            @year, @trackNumber, @duration, @bitrate, @samplerate, @channels, @filetype)`,
        )
        .run({
          location: loc.id,
          artist: inp.artist ?? null,
          title: inp.title ?? null,
          album: inp.album ?? null,
          albumArtist: inp.albumArtist ?? null,
          genre: inp.genre ?? null,
          composer: inp.composer ?? null,
          comment: inp.comment ?? null,
          year: inp.year ?? null,
          trackNumber: inp.trackNumber ?? null,
          duration: inp.duration ?? null,
          bitrate: inp.bitrate ?? null,
          samplerate: inp.samplerate ?? null,
          channels: inp.channels ?? null,
          filetype: inp.filetype ?? null,
        });
      return Number(info.lastInsertRowid);
    });
    return tx(input);
  }

  /** Update analysis results on a track. */
  setAnalysis(
    trackId: number,
    a: {
      bpm?: number;
      firstBeatFrame?: number;
      key?: string;
      /** Overview peaks (one Uint8 per bucket) to cache for the mini-waveform. */
      waveform?: Uint8Array;
      /** Packed Int32 downbeat frames (real measures from DownBeat). */
      downbeats?: Uint8Array;
      analyzedAt?: number;
      /** 1 = user locked the BPM/beatgrid; re-analysis skips it. */
      bpmLocked?: number;
    },
  ): void {
    // A locked grid (user-edited, or imported from the DJ's own rekordbox/Serato prep) is
    // only changed by an explicit edit, i.e. a call that also passes bpmLocked. Background
    // analysis (no bpmLocked) may still fill the waveform/downbeats and a MISSING key.
    if (a.bpmLocked === undefined) {
      const cur = this.db.prepare('SELECT bpm_locked, key FROM library WHERE id = ?').get(trackId) as
        | { bpm_locked: number | null; key: string | null }
        | undefined;
      if (cur?.bpm_locked) {
        a = { ...a, bpm: undefined, firstBeatFrame: undefined, key: cur.key ? undefined : a.key };
      }
    }
    const sets: string[] = [];
    const params: Record<string, unknown> = { id: trackId };
    if (a.bpm !== undefined) {
      sets.push('bpm = @bpm');
      params.bpm = a.bpm;
    }
    if (a.bpmLocked !== undefined) {
      sets.push('bpm_locked = @lock');
      params.lock = a.bpmLocked ? 1 : 0;
    }
    if (a.firstBeatFrame !== undefined) {
      sets.push('first_beat_frame = @fbf');
      params.fbf = a.firstBeatFrame;
    }
    if (a.key !== undefined) {
      sets.push('key = @key');
      params.key = a.key;
    }
    if (a.waveform !== undefined) {
      sets.push('waveform = @wf', 'waveform_buckets = @wfb');
      params.wf = a.waveform;
      params.wfb = a.waveform.length;
    }
    if (a.downbeats !== undefined) {
      sets.push('downbeats = @db');
      params.db = a.downbeats;
    }
    if (a.analyzedAt !== undefined) {
      sets.push('analyzed_at = @at');
      params.at = a.analyzedAt;
    }
    if (sets.length === 0) {
      return;
    }
    this.db.prepare(`UPDATE library SET ${sets.join(', ')} WHERE id = @id`).run(params);
  }

  /** Record a generated .stem.mp4 for a track (path + timestamp). */
  setStems(trackId: number, s: { stemPath: string; generatedAt?: number }): void {
    this.db
      .prepare('UPDATE library SET stem_path = @p, stems_generated_at = @at WHERE id = @id')
      .run({ id: trackId, p: s.stemPath, at: s.generatedAt ?? Date.now() });
  }

  /** Clear a track's stems link (e.g. the .stem.mp4 was deleted off disk). */
  clearStems(trackId: number): void {
    this.db
      .prepare('UPDATE library SET stem_path = NULL, stems_generated_at = 0 WHERE id = @id')
      .run({ id: trackId });
  }

  /** All (id, stem_path) rows that have a stems link, for staleness checks. */
  tracksWithStems(): Array<{ id: number; stemPath: string }> {
    return (
      this.db
        .prepare(
          `SELECT l.id, l.stem_path AS stemPath FROM library l
           WHERE l.stem_path IS NOT NULL AND l.stem_path != ''`,
        )
        .all() as Array<{ id: number; stemPath: string }>
    );
  }

  /** The generated stem file path for a track, or null if none. */
  getStemPath(trackId: number): string | null {
    const row = this.db
      .prepare('SELECT stem_path FROM library WHERE id = ?')
      .get(trackId) as { stem_path: string | null } | undefined;
    return row?.stem_path ?? null;
  }

  /** Track ids that have NO generated stems yet (for a stem-generation queue). */
  stemlessTrackIds(limit = 500): number[] {
    return (
      this.db
        .prepare(
          `SELECT l.id FROM library l JOIN track_locations t ON l.location = t.id
           WHERE l.mixxx_deleted = 0 AND t.fs_deleted = 0
             AND COALESCE(l.stems_generated_at, 0) = 0
           LIMIT ?`,
        )
        .all(limit) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  /** Cached overview peaks for a track (one Uint8 per bucket), or null. */
  getWaveform(trackId: number): Uint8Array | null {
    const row = this.db
      .prepare('SELECT waveform FROM library WHERE id = ?')
      .get(trackId) as { waveform: Uint8Array | null } | undefined;
    const wf = row?.waveform ?? null;
    return wf && wf.length > 0 ? new Uint8Array(wf) : null;
  }

  /** Packed Int32 downbeat frames (real measures) for a track, or null. */
  getDownbeats(trackId: number): Uint8Array | null {
    const row = this.db
      .prepare('SELECT downbeats FROM library WHERE id = ?')
      .get(trackId) as { downbeats: Uint8Array | null } | undefined;
    const db = row?.downbeats ?? null;
    return db && db.length > 0 ? new Uint8Array(db) : null;
  }

  /** A track's lyrics JSON: null = never looked up, '' = looked up, none found. */
  getLyrics(trackId: number): string | null {
    const row = this.db.prepare('SELECT lyrics FROM library WHERE id = ?').get(trackId) as { lyrics: string | null } | undefined;
    return row?.lyrics ?? null;
  }

  /** Store a track's lyrics JSON ('' records "none found" so it is not looked up again). */
  setLyrics(trackId: number, json: string): void {
    this.db.prepare('UPDATE library SET lyrics = @l WHERE id = @id').run({ id: trackId, l: json });
  }

  /** Store the packed per-stem overview waveforms blob for a track. */
  setStemWaveforms(trackId: number, blob: Uint8Array): void {
    this.db.prepare('UPDATE library SET stem_waveforms = @b WHERE id = @id').run({ id: trackId, b: blob });
  }

  /** Packed per-stem overview waveforms for a track, or null if not computed. */
  getStemWaveforms(trackId: number): Uint8Array | null {
    const row = this.db
      .prepare('SELECT stem_waveforms FROM library WHERE id = ?')
      .get(trackId) as { stem_waveforms: Uint8Array | null } | undefined;
    const sw = row?.stem_waveforms ?? null;
    return sw && sw.length > 0 ? new Uint8Array(sw) : null;
  }

  /** Track ids that have NOT been analyzed yet (for the background queue). */
  unanalyzedTrackIds(limit = 500): number[] {
    return (
      this.db
        .prepare(
          `SELECT l.id FROM library l JOIN track_locations t ON l.location = t.id
           WHERE l.mixxx_deleted = 0 AND t.fs_deleted = 0 AND COALESCE(l.analyzed_at, 0) = 0
           LIMIT ?`,
        )
        .all(limit) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  /**
   * Track ids that HAVE a generated .stem.mp4 but no cached per-stem overview yet
   * (for the stem-thumbnail backfill, so colored thumbnails don't compute on scroll).
   */
  stemsNeedingWaveforms(limit = 500): number[] {
    return (
      this.db
        .prepare(
          `SELECT l.id FROM library l JOIN track_locations t ON l.location = t.id
           WHERE l.mixxx_deleted = 0 AND t.fs_deleted = 0
             AND l.stem_path IS NOT NULL AND l.stem_path != ''
             AND (l.stem_waveforms IS NULL OR length(l.stem_waveforms) = 0)
           LIMIT ?`,
        )
        .all(limit) as Array<{ id: number }>
    ).map((r) => r.id);
  }

  /**
   * Mark EVERY (non-deleted) track as unanalyzed so the background queue re-runs the
   * full analysis on them (used after the analyzer changed — e.g. the qm-dsp swap).
   * Returns how many tracks were reset.
   */
  resetAllAnalysis(): number {
    const info = this.db
      .prepare(
        `UPDATE library SET analyzed_at = 0
         WHERE location IN (SELECT id FROM track_locations WHERE fs_deleted = 0)
           AND mixxx_deleted = 0
           AND COALESCE(bpm_locked, 0) = 0`, // never re-analyze a user-locked BPM/grid
      )
      .run();
    return info.changes;
  }

  /** Query tracks with search/sort/paging. */
  queryTracks(opts: QueryOptions = {}): TrackRow[] {
    const search = parseSearch(opts.search ?? '');
    let sql = `
      SELECT l.id, t.location, t.filename,
             l.artist, l.title, l.album, l.genre, l.year,
             l.duration, l.bitrate, l.samplerate,
             l.bpm, l.first_beat_frame AS firstBeatFrame,
             l.key, l.rating, l.color, l.datetime_added AS dateAdded,
             l.timesplayed AS timesPlayed, l.filetype,
             l.stem_path AS stemPath, l.stems_generated_at AS stemsGeneratedAt,
             l.comment, l.last_played_at AS lastPlayed
      FROM library l JOIN track_locations t ON l.location = t.id
      WHERE l.mixxx_deleted = 0 AND t.fs_deleted = 0 AND (${search.where})`;
    const params: unknown[] = [...search.params];
    if (opts.trackId !== undefined) {
      sql += ' AND l.id = ?';
      params.push(opts.trackId);
    }

    const sortCol = opts.sortColumn && SORTABLE.has(opts.sortColumn) ? opts.sortColumn : 'artist';
    const sqlCol = SORT_COLUMN_SQL[sortCol] ?? sortCol;
    sql += ` ORDER BY ${sqlCol} ${opts.sortDesc ? 'DESC' : 'ASC'}`;
    // Stems sort: within the has-stems / no-stems groups, order by name (title).
    if (sortCol === 'stems') sql += ', title COLLATE NOCASE ASC';
    if (opts.limit !== undefined) {
      sql += ' LIMIT ?';
      params.push(opts.limit);
      if (opts.offset !== undefined) {
        sql += ' OFFSET ?';
        params.push(opts.offset);
      }
    }
    return this.db.prepare(sql).all(...params) as unknown as TrackRow[];
  }

  getTrack(id: number): TrackRow | undefined {
    return this.queryTracks({ trackId: id })[0];
  }

  countTracks(search?: string): number {
    const frag = parseSearch(search ?? '');
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM library l JOIN track_locations t ON l.location = t.id
         WHERE l.mixxx_deleted = 0 AND t.fs_deleted = 0 AND (${frag.where})`,
      )
      .get(...frag.params) as { n: number };
    return row.n;
  }

  incrementPlayCount(id: number): void {
    this.db
      .prepare(
        `UPDATE library SET timesplayed = timesplayed + 1, played = 1,
         last_played_at = datetime('now') WHERE id = ?`,
      )
      .run(id);
  }

  // --- Cues -----------------------------------------------------------------

  setCues(trackId: number, cues: Array<Omit<CueRow, 'id' | 'trackId'>>): void {
    const tx = this.db.transaction(() => {
      this.db.prepare('DELETE FROM cues WHERE track_id = ?').run(trackId);
      const ins = this.db.prepare(
        `INSERT INTO cues (track_id, type, position, length, hotcue, label, color)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const c of cues) {
        ins.run(trackId, c.type, c.position, c.length, c.hotcue, c.label, c.color);
      }
    });
    tx();
  }

  getCues(trackId: number): CueRow[] {
    return this.db
      .prepare(
        `SELECT id, track_id AS trackId, type, position, length, hotcue, label, color
         FROM cues WHERE track_id = ?`,
      )
      .all(trackId) as unknown as CueRow[];
  }

  // --- Crates ---------------------------------------------------------------

  createCrate(name: string): number {
    const info = this.db.prepare('INSERT INTO crates (name) VALUES (?)').run(name);
    return Number(info.lastInsertRowid);
  }

  listCrates(): Array<{ id: number; name: string; count: number }> {
    return this.db
      .prepare(
        `SELECT c.id, c.name, COUNT(ct.track_id) AS count
         FROM crates c LEFT JOIN crate_tracks ct ON ct.crate_id = c.id
         GROUP BY c.id ORDER BY c.name`,
      )
      .all() as Array<{ id: number; name: string; count: number }>;
  }

  addToCrate(crateId: number, trackId: number): void {
    this.db
      .prepare('INSERT OR IGNORE INTO crate_tracks (crate_id, track_id) VALUES (?, ?)')
      .run(crateId, trackId);
  }

  removeFromCrate(crateId: number, trackId: number): void {
    this.db.prepare('DELETE FROM crate_tracks WHERE crate_id = ? AND track_id = ?').run(crateId, trackId);
  }

  renameCrate(crateId: number, name: string): void {
    this.db.prepare('UPDATE crates SET name = ? WHERE id = ?').run(name, crateId);
  }

  deleteCrate(crateId: number): void {
    // crate_tracks FK is ON DELETE CASCADE.
    this.db.prepare('DELETE FROM crates WHERE id = ?').run(crateId);
  }

  /** Crate ids a track belongs to (for the row menu's checkmarks). */
  cratesForTrack(trackId: number): number[] {
    return (
      this.db.prepare('SELECT crate_id FROM crate_tracks WHERE track_id = ?').all(trackId) as Array<{
        crate_id: number;
      }>
    ).map((r) => r.crate_id);
  }

  crateTracks(crateId: number): TrackRow[] {
    const ids = this.db
      .prepare('SELECT track_id FROM crate_tracks WHERE crate_id = ?')
      .all(crateId) as Array<{ track_id: number }>;
    const set = new Set(ids.map((r) => r.track_id));
    return this.queryTracks().filter((t) => set.has(t.id));
  }

  // --- Playlists ------------------------------------------------------------

  createPlaylist(name: string, hidden = 0): number {
    const info = this.db
      .prepare('INSERT INTO playlists (name, hidden) VALUES (?, ?)')
      .run(name, hidden);
    return Number(info.lastInsertRowid);
  }

  listPlaylists(): Array<{ id: number; name: string; hidden: number }> {
    return this.db
      .prepare('SELECT id, name, hidden FROM playlists WHERE hidden = 0 ORDER BY name')
      .all() as Array<{ id: number; name: string; hidden: number }>;
  }

  addToPlaylist(playlistId: number, trackId: number): void {
    const pos = this.db
      .prepare('SELECT COALESCE(MAX(position), 0) + 1 AS p FROM playlist_tracks WHERE playlist_id = ?')
      .get(playlistId) as { p: number };
    this.db
      .prepare('INSERT INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)')
      .run(playlistId, trackId, pos.p);
  }

  /** Tracks in a playlist, IN PLAYLIST ORDER (by position). Joins the full track row so the
   *  library table can render them like any other listing. Unlike crates, playlists are
   *  ordered and may contain the same track more than once. */
  playlistTracks(playlistId: number): TrackRow[] {
    const sql = `
      SELECT l.id, t.location, t.filename,
             l.artist, l.title, l.album, l.genre, l.year,
             l.duration, l.bitrate, l.samplerate,
             l.bpm, l.first_beat_frame AS firstBeatFrame,
             l.key, l.rating, l.color, l.datetime_added AS dateAdded,
             l.timesplayed AS timesPlayed, l.filetype,
             l.stem_path AS stemPath, l.stems_generated_at AS stemsGeneratedAt,
             l.comment, l.last_played_at AS lastPlayed
      FROM playlist_tracks pt
      JOIN library l ON pt.track_id = l.id
      JOIN track_locations t ON l.location = t.id
      WHERE pt.playlist_id = ? AND l.mixxx_deleted = 0 AND t.fs_deleted = 0
      ORDER BY pt.position ASC`;
    return this.db.prepare(sql).all(playlistId) as unknown as TrackRow[];
  }

  /** Remove the FIRST occurrence of a track from a playlist, then close the position gap so
   *  positions stay contiguous (Mixxx PlaylistDAO behavior). */
  removeFromPlaylist(playlistId: number, trackId: number): void {
    const tx = this.db.transaction(() => {
      const row = this.db
        .prepare(
          'SELECT position FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? ORDER BY position ASC LIMIT 1',
        )
        .get(playlistId, trackId) as { position: number } | undefined;
      if (!row) return;
      this.db
        .prepare('DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? AND position = ?')
        .run(playlistId, trackId, row.position);
      this.db
        .prepare('UPDATE playlist_tracks SET position = position - 1 WHERE playlist_id = ? AND position > ?')
        .run(playlistId, row.position);
    });
    tx();
  }

  renamePlaylist(playlistId: number, name: string): void {
    this.db
      .prepare('UPDATE playlists SET name = ?, date_modified = CURRENT_TIMESTAMP WHERE id = ?')
      .run(name, playlistId);
  }

  deletePlaylist(playlistId: number): void {
    // playlist_tracks FK is ON DELETE CASCADE, so deleting the playlist clears its rows.
    this.db.prepare('DELETE FROM playlists WHERE id = ?').run(playlistId);
  }

  /** Move a track from one position to another within a playlist (1-based positions),
   *  shifting the rows in between (Mixxx moveTrack semantics). */
  reorderPlaylistTrack(playlistId: number, fromPos: number, toPos: number): void {
    if (fromPos === toPos) return;
    const tx = this.db.transaction(() => {
      // park the moved row at a sentinel position
      this.db
        .prepare('UPDATE playlist_tracks SET position = -1 WHERE playlist_id = ? AND position = ?')
        .run(playlistId, fromPos);
      if (toPos < fromPos) {
        this.db
          .prepare(
            'UPDATE playlist_tracks SET position = position + 1 WHERE playlist_id = ? AND position >= ? AND position < ?',
          )
          .run(playlistId, toPos, fromPos);
      } else {
        this.db
          .prepare(
            'UPDATE playlist_tracks SET position = position - 1 WHERE playlist_id = ? AND position > ? AND position <= ?',
          )
          .run(playlistId, fromPos, toPos);
      }
      this.db
        .prepare('UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND position = -1')
        .run(toPos, playlistId);
    });
    tx();
  }

  // --- History (Mixxx: one hidden=2 playlist per session) -------------------

  /** Start a new history session playlist (call once per app launch). */
  startHistorySession(name: string): number {
    return this.createPlaylist(name, 2);
  }

  /** Append a played track to a history session, skipping an immediate repeat. */
  logHistory(sessionId: number, trackId: number): void {
    const last = this.db
      .prepare('SELECT track_id FROM playlist_tracks WHERE playlist_id = ? ORDER BY position DESC LIMIT 1')
      .get(sessionId) as { track_id: number } | undefined;
    if (last?.track_id === trackId) return;
    this.addToPlaylist(sessionId, trackId);
  }

  /** History sessions, newest first, with track counts (empty sessions omitted). */
  listHistory(): Array<{ id: number; name: string; count: number }> {
    return this.db
      .prepare(
        `SELECT p.id, p.name, COUNT(pt.track_id) AS count
         FROM playlists p JOIN playlist_tracks pt ON pt.playlist_id = p.id
         WHERE p.hidden = 2 GROUP BY p.id ORDER BY p.id DESC`,
      )
      .all() as Array<{ id: number; name: string; count: number }>;
  }

  // --- Library hygiene: missing files, relink, duplicates ---------------------

  /** Tracks whose file is gone (swept by a rescan), with their cues/grids still stored. */
  listMissing(): Array<{ id: number; location: string; filename: string; artist: string | null; title: string | null }> {
    return this.db
      .prepare(
        `SELECT l.id, t.location, t.filename, l.artist, l.title
         FROM library l JOIN track_locations t ON l.location = t.id
         WHERE l.mixxx_deleted = 0 AND t.fs_deleted = 1 ORDER BY t.filename`,
      )
      .all() as Array<{ id: number; location: string; filename: string; artist: string | null; title: string | null }>;
  }

  /**
   * Point a track at a new file location (moved/renamed). Keeps the track id, so its cues,
   * grid, ratings, playlists and history follow. Fails if another track owns `newPath`.
   */
  relocateTrack(id: number, newPath: string): boolean {
    const row = this.db.prepare('SELECT location FROM library WHERE id = ?').get(id) as { location: number } | undefined;
    if (!row) return false;
    const taken = this.db.prepare('SELECT id FROM track_locations WHERE location = ?').get(newPath) as { id: number } | undefined;
    if (taken && taken.id !== row.location) {
      const owner = this.db.prepare('SELECT id FROM library WHERE location = ? AND mixxx_deleted = 0').get(taken.id);
      if (owner) return false;
      this.db.prepare('DELETE FROM track_locations WHERE id = ?').run(taken.id);
    }
    const filename = newPath.replace(/^.*[\\/]/, '');
    const directory = newPath.slice(0, newPath.length - filename.length).replace(/[\\/]$/, '');
    this.db
      .prepare('UPDATE track_locations SET location = ?, filename = ?, directory = ?, fs_deleted = 0 WHERE id = ?')
      .run(newPath, filename, directory, row.location);
    return true;
  }

  /**
   * Likely duplicates: same artist + title (case/space-insensitive), or same file name, among
   * present tracks. Returns groups of 2+ track ids, largest groups first.
   */
  findDuplicates(): number[][] {
    const rows = this.db
      .prepare(
        `SELECT l.id, lower(trim(COALESCE(l.artist,''))) AS a, lower(trim(COALESCE(l.title,''))) AS t, lower(tl.filename) AS f
         FROM library l JOIN track_locations tl ON l.location = tl.id
         WHERE l.mixxx_deleted = 0 AND tl.fs_deleted = 0`,
      )
      .all() as Array<{ id: number; a: string; t: string; f: string }>;
    const groups = new Map<string, number[]>();
    for (const r of rows) {
      const key = r.t ? `at:${r.a.replace(/\s+/g, ' ')}|${r.t.replace(/\s+/g, ' ')}` : `f:${r.f}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(r.id);
    }
    return [...groups.values()].filter((g) => g.length > 1).sort((x, y) => y.length - x.length);
  }

  // --- Suggestions (Radar) ----------------------------------------------------

  /** How often each track was played right after `trackId` in the DJ's history. */
  playedAfter(trackId: number): Map<number, number> {
    const rows = this.db
      .prepare(
        `SELECT b.track_id AS id, COUNT(*) AS n
         FROM playlist_tracks a
         JOIN playlists p ON p.id = a.playlist_id AND p.hidden = 2
         JOIN playlist_tracks b ON b.playlist_id = a.playlist_id AND b.position = a.position + 1
         WHERE a.track_id = ? GROUP BY b.track_id`,
      )
      .all(trackId) as Array<{ id: number; n: number }>;
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  /** Ranked follow-ups for a seed track (key, tempo, the DJ's history, genre, rating). */
  suggestNext(trackId: number, limit = 30): Suggestion[] {
    const seed = this.getTrack(trackId);
    if (!seed) return [];
    return rankSuggestions(seed, this.queryTracks(), this.playedAfter(trackId), limit);
  }

  // --- Track metadata edits -------------------------------------------------

  /** Update user-editable metadata. Only provided fields change. */
  updateTrackMetadata(id: number, patch: TrackMetadataPatch): void {
    const map: Record<keyof TrackMetadataPatch, string> = {
      artist: 'artist',
      title: 'title',
      album: 'album',
      albumArtist: 'album_artist',
      genre: 'genre',
      composer: 'composer',
      comment: 'comment',
      year: 'year',
      trackNumber: 'tracknumber',
      rating: 'rating',
      color: 'color',
      key: 'key',
    };
    const sets: string[] = [];
    const params: unknown[] = [];
    for (const [k, col] of Object.entries(map) as Array<[keyof TrackMetadataPatch, string]>) {
      if (patch[k] === undefined) continue;
      sets.push(`${col} = ?`);
      params.push(k === 'rating' ? Math.max(0, Math.min(5, Math.round(Number(patch[k]) || 0))) : patch[k]);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE library SET ${sets.join(', ')} WHERE id = ?`).run(...params, id);
  }

  // --- Directories ----------------------------------------------------------

  addDirectory(dir: string): void {
    this.db.prepare('INSERT OR IGNORE INTO directories (directory) VALUES (?)').run(dir);
  }

  /** Remove a watched root (does NOT remove its tracks — a sync sweep does that). */
  removeDirectory(dir: string): void {
    this.db.prepare('DELETE FROM directories WHERE directory = ?').run(dir);
  }

  // --- App settings (key/value) ---------------------------------------------

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM app_settings WHERE key = ?').get(key) as
      | { value: string | null }
      | undefined;
    return row?.value ?? null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO app_settings (key, value) VALUES (@k, @v)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      )
      .run({ k: key, v: value });
  }

  listDirectories(): string[] {
    return (this.db.prepare('SELECT directory FROM directories').all() as Array<{ directory: string }>).map(
      (r) => r.directory,
    );
  }

  /** The stored content hash for a directory, or null if never hashed. */
  getDirHash(dir: string): string | null {
    const row = this.db.prepare('SELECT dir_hash FROM directories WHERE directory = ?').get(dir) as
      | { dir_hash: string | null }
      | undefined;
    return row?.dir_hash ?? null;
  }

  setDirHash(dir: string, hash: string): void {
    this.db.prepare('UPDATE directories SET dir_hash = @h WHERE directory = @d').run({ d: dir, h: hash });
  }

  // --- Library sync (Mixxx-style: verify found tracks, sweep the rest) --------

  /** All non-deleted track locations (a Set, so a scan can O(1) check existence). */
  allTrackPaths(): Set<string> {
    const rows = this.db
      .prepare(
        `SELECT t.location AS loc FROM track_locations t WHERE t.fs_deleted = 0`,
      )
      .all() as Array<{ loc: string }>;
    return new Set(rows.map((r) => r.loc));
  }

  /** Mark a track location as still present on disk (clears the missing flag). */
  markPresent(location: string): void {
    this.db.prepare('UPDATE track_locations SET fs_deleted = 0 WHERE location = ?').run(location);
  }

  /**
   * Mark every track under `dir` (recursively, by location prefix) as missing, EXCEPT
   * those in `keep`. Returns how many were newly flagged deleted. Mixxx's
   * verify-and-sweep: after a scan we know exactly which files exist, so anything left
   * is gone. Tracks aren't hard-deleted (history/playlists), just flagged fs_deleted.
   */
  sweepMissingUnder(dir: string, keep: Set<string>): number {
    const prefix = dir.endsWith('/') ? dir : dir + '/';
    const rows = this.db
      .prepare(
        `SELECT location FROM track_locations
         WHERE fs_deleted = 0 AND (location = @dir OR location LIKE @like)`,
      )
      .all({ dir, like: prefix + '%' }) as Array<{ location: string }>;
    const mark = this.db.prepare('UPDATE track_locations SET fs_deleted = 1 WHERE location = ?');
    let swept = 0;
    for (const { location } of rows) {
      if (!keep.has(location)) {
        mark.run(location);
        swept++;
      }
    }
    return swept;
  }
}

export { CueType };
