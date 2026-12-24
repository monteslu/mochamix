/**
 * Shared IPC type contracts between main and renderer (the only types both sides
 * import). Keeping them here avoids the renderer typecheck pulling in the CJS
 * preload file.
 */

export interface LoadedFile {
  name: string;
  data: ArrayBuffer;
  /** Absolute path (when known), so cover art can be read. */
  path?: string;
  /** True when `data` is a generated NI-Stems .stem.mp4 (4 separable stems). */
  isStem?: boolean;
  /** Stored library metadata (key/bpm/title/…) so the deck shows it without re-analyzing. */
  meta?: {
    title?: string;
    artist?: string;
    album?: string;
    key?: string;
    bpm?: number;
    /** Stored grid phase (frame of beat 1) so sync/smart-fader align correctly. */
    bpmLocked?: boolean;
    constantGrid?: boolean;
    firstBeatFrame?: number;
  };
}

/** A library track row (mirrors @dj/db TrackRow; kept local to avoid a
 * renderer dependency on the main-only db package). */
export interface LibTrack {
  id: number;
  location: string;
  filename: string;
  artist: string | null;
  title: string | null;
  album: string | null;
  genre: string | null;
  year: string | null;
  duration: number | null;
  bitrate: number | null;
  bpm: number;
  firstBeatFrame: number;
  key: string | null;
  rating: number;
  /** SQLite datetime string, e.g. "2026-06-28 22:35:14". */
  dateAdded: string | null;
  timesPlayed: number;
  filetype: string | null;
  /** Path to the generated .stem.mp4, or null. Non-null = stems ready. */
  stemPath: string | null;
  /** Epoch ms stems were generated; 0 = none. */
  stemsGeneratedAt: number;
  comment?: string | null;
  lastPlayed?: string | null;
  color?: number | null;
}

/** A stored cue (mirrors @dj/db CueRow minus ids). type: 1 hotcue, 2 main cue, 4 loop,
 *  6 intro, 7 outro (Mixxx CueType). Positions/length in source frames. */
export interface StoredCue {
  type: number;
  position: number;
  length: number;
  /** Hotcue slot, 0-based (-1 for non-hotcue cues). */
  hotcue: number;
  label: string | null;
  color: number | null;
}

/** Mirrors @dj/db TrackMetadataPatch. */
export interface TrackMetadataPatch {
  artist?: string | null;
  title?: string | null;
  album?: string | null;
  albumArtist?: string | null;
  genre?: string | null;
  composer?: string | null;
  comment?: string | null;
  year?: string | null;
  trackNumber?: string | null;
  rating?: number;
  color?: number | null;
  key?: string | null;
}

/** A mounted volume carrying a DJ library (rekordbox USB, Serato, Engine DJ). */
export interface DjDrive {
  root: string;
  name: string;
  kinds: Array<'onelibrary' | 'rekordbox' | 'serato' | 'engine'>;
}

/** Icecast connection settings (Preferences > Broadcast). */
export interface BroadcastSettings {
  host: string;
  port: number;
  mount: string;
  user?: string;
  password: string;
  tls?: boolean;
  name?: string;
  description?: string;
  genre?: string;
  public?: boolean;
  bitrateKbps?: number;
}

export interface LibQuery {
  search?: string;
  sortColumn?: string;
  sortDesc?: boolean;
  limit?: number;
  offset?: number;
}

export interface ScanSummary {
  scanned: number;
  added: number;
  /** Tracks flagged deleted by the sweep (sync only; undefined for a plain add). */
  removed?: number;
}
export interface ScanProgress {
  scanned: number;
  added: number;
  current: string;
}

export interface McpSettings {
  enabled: boolean;
  port: number;
  url: string;
  error: string;
  override: boolean;
}

export type GigRequest={op:'rate'|'scan'|'status'|'watch',enabled?:boolean,trackId?:number,fromId?:number,bpm?:number,rating?:1|-1}
export interface DjApi {
  liveLink?:(request:LinkRequest)=>Promise<LinkReply>;
  gig?:(request:GigRequest)=>Promise<{enabled:boolean,added?:number,failed?:number}>;
  booth?: (command: BoothCommand)=>Promise<string>;
  mcpSettings?: (change?: { enabled: boolean; port: number }) => Promise<McpSettings>;
  /** Open a file dialog and return the chosen track's bytes (or null). */
  openTrack: () => Promise<LoadedFile | null>;
  /** Read a dropped file path's bytes. */
  readTrack: (path: string) => Promise<LoadedFile>;

  // library
  libraryQuery: (q: LibQuery) => Promise<LibTrack[]>;
  libraryCount: (search?: string) => Promise<number>;
  librarySetSampleRate?: (rate:number)=>void;
  libraryScan: () => Promise<ScanSummary | null>;
  /** Sync the whole library: rescan all known folders, add new, sweep deleted. */
  librarySync: () => Promise<ScanSummary>;
  /** The watched music folders (roots). */
  libraryDirectories: () => Promise<string[]>;
  /** Pick + add a music folder, scan it. Returns the scan summary (or null if canceled). */
  libraryAddDirectory: () => Promise<ScanSummary | null>;
  /** Stop watching a folder (its tracks are swept on the next sync). */
  libraryRemoveDirectory: (dir: string) => Promise<void>;
  onScanProgress: (cb: (p: ScanProgress) => void) => () => void;
  /** App settings (key/value) — e.g. 'rescanOnStartup'. */
  settingsGet: (key: string) => Promise<string | null>;
  settingsSet: (key: string, value: string) => Promise<void>;
  /** Open a popup visualizer display window. */
  displayOpen: () => Promise<boolean>;
  /** Producer: send an output-bus frame (relayed by main to all display windows). */
  displaySend: (frame: unknown) => void;
  /** Display side: receive output-bus frames. Returns an unsubscribe fn. */
  onDisplayFrame: (cb: (frame: unknown) => void) => () => void;
  /** Ensure the stem-separation model is downloaded (one-time, ~126MB) before generating. */
  ensureStemModel: () => Promise<void>;
  /** Subscribe to model-download byte progress; returns an unsubscribe fn. */
  onStemModelProgress: (cb: (p: { received: number; total: number }) => void) => () => void;
  /** The bundled Mixxx controller mappings (picker index). */
  controllersList: () => Promise<Array<{ file: string; name: string; author: string }>>;
  /** Read one bundled controller file's text (mapping .xml or referenced .js), or null. */
  controllersReadFile: (filename: string) => Promise<string | null>;
  /** User (cloned/edited) controller mappings in userData. */
  userControllersList: () => Promise<Array<{ file: string; name: string }>>;
  userControllersRead: (filename: string) => Promise<string | null>;
  userControllersSave: (filename: string, content: string) => Promise<boolean>;
  userControllersDelete: (filename: string) => Promise<boolean>;
  /** The saved controller choice (mapping file + device), restored on launch, or null. */
  controllerConfigGet: () => Promise<{ mapping: string; device: string | null } | null>;
  controllerConfigSet: (
    config: { mapping: string; device: string | null } | null,
  ) => Promise<boolean>;
  /** Load a track's bytes. preferOriginal=true returns the original song file even if
   *  stems exist (for analysis — smaller + decodes reliably; stems are for playback). */
  readTrackById: (id: number, preferOriginal?: boolean) => Promise<LoadedFile | null>;
  librarySetAnalysis: (
    id: number,
    a: {
      bpm?: number;
      firstBeatFrame?: number;
      key?: string;
      waveform?: Uint8Array;
      downbeats?: Uint8Array;
      analyzedAt?: number;
      /** 1 = lock BPM/grid so re-analysis skips this track. */
      bpmLocked?: number;
    },
  ) => Promise<void>;
  /** Cached overview peaks (Uint8 per bucket) for a track, or null. */
  libraryWaveform: (id: number) => Promise<Uint8Array | null>;
  /** Packed Int32 downbeat frames (real measures) for a track, or null. */
  libraryDownbeats: (id: number) => Promise<Uint8Array | null>;
  /** All stored cues (main cue, hotcues, saved loops, intro/outro) for a track. */
  libraryGetCues: (id: number) => Promise<StoredCue[]>;
  /** Replace a track's stored cues. */
  librarySetCues: (id: number, cues: StoredCue[]) => Promise<void>;
  /** Packed per-stem overview waveforms (colored thumbnail), or null if not computed. */
  libraryStemWaveforms: (id: number) => Promise<Uint8Array | null>;
  /** Persist the packed per-stem overview waveforms for a track. */
  librarySetStemWaveforms: (id: number, blob: Uint8Array) => Promise<void>;
  /** Stem-track ids with no cached per-stem overview yet (for the thumbnail backfill). */
  libraryStemsNeedingWaveforms: (limit?: number) => Promise<number[]>;
  /** Track ids not yet analyzed (for the background queue). */
  libraryUnanalyzed: (limit?: number) => Promise<number[]>;
  /** Mark every track unanalyzed so the queue re-analyzes the whole collection. Returns the count reset. */
  libraryReanalyzeAll: () => Promise<number>;
  /** Track ids with no generated stems yet (for the stem-generation queue). */
  libraryStemless: (limit?: number) => Promise<number[]>;
  libraryIncrementPlay: (id: number) => Promise<void>;
  // playlists
  libraryPlaylists: () => Promise<Array<{ id: number; name: string; hidden: number }>>;
  libraryPlaylistTracks: (id: number) => Promise<LibTrack[]>;
  libraryCreatePlaylist: (name: string) => Promise<number>;
  libraryAddToPlaylist: (plId: number, trackId: number) => Promise<void>;
  libraryRemoveFromPlaylist: (plId: number, trackId: number) => Promise<void>;
  libraryRenamePlaylist: (plId: number, name: string) => Promise<void>;
  libraryDeletePlaylist: (plId: number) => Promise<void>;
  // crates (unordered tag collections)
  libraryCrates: () => Promise<Array<{ id: number; name: string; count: number }>>;
  libraryCrateTracks: (id: number) => Promise<LibTrack[]>;
  libraryCreateCrate: (name: string) => Promise<number>;
  libraryAddToCrate: (crateId: number, trackId: number) => Promise<void>;
  libraryRemoveFromCrate: (crateId: number, trackId: number) => Promise<void>;
  libraryRenameCrate: (crateId: number, name: string) => Promise<void>;
  libraryDeleteCrate: (crateId: number) => Promise<void>;
  libraryCratesForTrack: (trackId: number) => Promise<number[]>;
  // history (one session per launch, logged on every deck load)
  libraryHistory: () => Promise<Array<{ id: number; name: string; count: number }>>;
  // DJ drives (rekordbox / Serato / Engine USB sticks), detected when mounted
  drivesList: () => Promise<DjDrive[]>;
  onDrivesChanged: (cb: (drives: DjDrive[]) => void) => () => void;
  /** Import a drive's library (tracks stay on the drive) with cues, grids, playlists. */
  driveImport: (root: string, sampleRate: number) => Promise<{ tracks: number; cues: number; playlists: number } | null>;
  /** Import supported libraries and playlists. Desktop also reads Engine DJ and Mixxx SQLite files. */
  libraryImportFile: (sampleRate: number) => Promise<{ tracks: number; cues: number; playlists: number } | null>;
  /** Export the library (or one playlist/crate) as rekordbox XML / Traktor NML / M3U / CSV. */
  libraryExportFile: (
    format: 'rekordbox-xml' | 'traktor-nml' | 'm3u' | 'csv' | 'mochamix-json',
    sampleRate: number,
    scope?: { playlistId?: number; crateId?: number },
  ) => Promise<string | null>;
  /** Replace a library track's ORIGINAL audio file (tag write-back), atomically. */
  libraryWriteTrackFile: (id: number, bytes: ArrayBuffer) => Promise<boolean>;
  /** Ranked next-track suggestions for a seed track (key, tempo, history, genre). */
  librarySuggest: (id: number, limit?: number) => Promise<Array<{ track: LibTrack; score: number; why: string[] }>>;
  /** Order a crate/playlist into a set (harmonic chain, rising tempo) saved as a new playlist. */
  libraryPlanSet: (src: { crateId?: number; playlistId?: number }, name: string) => Promise<{ playlistId: number; count: number }>;
  // library hygiene
  libraryMissing: () => Promise<Array<{ id: number; location: string; filename: string; artist: string | null; title: string | null }>>;
  /** Pick a folder; missing tracks whose file name is found under it are relinked. */
  libraryRelinkFolder: () => Promise<{ relinked: number; stillMissing: number } | null>;
  /** Groups of likely-duplicate track ids. */
  libraryDuplicates: () => Promise<number[][]>;
  // live broadcasting
  /** A track's synced lyrics (stored, .lrc sidecar, or embedded), or null. */
  prepareTrack?: (id: number, rate: number, request: import('./preparation.js').Request) => Promise<import('./preparation.js').Preview>;
  libraryLyrics: (id: number) => Promise<import('./lyrics.js').Lyrics | null>;
  librarySetLyrics: (id: number, l: import('./lyrics.js').Lyrics | null) => Promise<void>;
  /** Ableton Link: join/leave the session (bpm seeds a new session). */
  linkEnable: (on: boolean, bpm?: number) => Promise<LinkState>;
  linkSetTempo: (bpm: number) => Promise<void>;
  linkState: () => Promise<LinkState>;
  onLinkState: (cb: (s: LinkState) => void) => () => void;
  broadcastStart: (cfg: BroadcastSettings) => Promise<void>;
  broadcastStop: () => Promise<void>;
  broadcastChunk: (chunk: ArrayBuffer) => void;
  onBroadcastStatus: (cb: (s: { status: string; detail?: string }) => void) => () => void;
  /** Edit user metadata (title/artist/…/comment/rating/color/key). */
  libraryUpdateTrack: (id: number, patch: TrackMetadataPatch) => Promise<void>;
  /** Save generated .stem.mp4 bytes next to the track + link it. Returns the path. */
  saveStems: (id: number, data: ArrayBuffer) => Promise<string | null>;

  /** Save a recording (WAV bytes) to disk; returns the path or null if canceled. */
  /** Save a recording (encoded bytes, extension e.g. 'flac'), plus an optional .cue
   *  sheet written next to it (its FILE line is filled in with the saved name). */
  saveRecording: (bytes: ArrayBuffer, ext?: string, cueSheet?: string) => Promise<string | null>;

  /** Read embedded cover art for a file path; returns bytes + mime, or null. */
  trackCover: (path: string) => Promise<{ data: ArrayBuffer; mime: string } | null>;
}

/**
 * Ableton Link session state, with the clock mapping so the renderer can compute the
 * beat itself: ghost µs = (performance.timeOrigin + performance.now()) * 1000 + intercept.
 */
export interface LinkState {
  enabled: boolean;
  peers: number;
  bpm: number;
  intercept: number;
  /** session timeline: µs per beat, beat origin (beats), time origin (ghost µs) */
  microsPerBeat: number;
  beatOrigin: number;
  timeOrigin: number;
  isPlaying: boolean;
}
export type BoothCommand =
 | {op:'os2l',host:string,port:number,bpm:number,pos:number,change:boolean} | {op:'endLights'|'endStream'}
 | {op:'stream',url:string} | {op:'radio',host:string,port:number,password:string} | {op:'chunk',data:ArrayBuffer}
 | {op:'browse'|'refresh'|'detach'} | {op:'adopt',indices:number[],rate:number}
 | {op:'export',ids:number[],rate:number}
 | {op:'backup'|'restore'|'start'|'stop'|'requests'}
 | {op:'identify',id:number,key:string}
 | {op:'broadcast',title:string}
 | {op:'osc'|'lights',host:string,port:number,values:number[]}

export type LinkRequest={op:'poll',session:string,deck:number,track:string,ack?:string,result?:string}|{op:'edit',projectId:string,bpm?:number,deck?:number,bars?:number}
export interface LinkReply{
 preferences?:Partial<Record<"funk"|"variation"|"drop"|"bass",number>>
  task?:string
  project?:string
  projectId?:string
  bpm?:number
  progress?:string
  command?:{id:string,op:string,deck?:number,trackId?:number}
}
