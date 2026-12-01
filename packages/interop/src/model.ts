/**
 * Neutral interchange model. Every format parser produces it and every writer
 * consumes it. All positions and durations are in SECONDS (floating point);
 * conversion to source frames happens at the app boundary via secToFrames().
 *
 * Optional fields are omitted (not set to undefined/null) when a source format
 * does not carry them, so round-trip tests can deep-compare.
 */

export type InteropCueKind =
  /** The single main/load cue (rekordbox/Traktor "Load" marker, Mixxx MainCue). */
  | 'main'
  /** A numbered hot cue (index = 0-based slot). */
  | 'hotcue'
  /** A memory cue: an unnumbered cue point (rekordbox Num=-1, Traktor HOTCUE=-1). */
  | 'memory'
  /** A loop; index >= 0 is a hot loop slot, -1 a memory loop. */
  | 'loop'
  | 'intro'
  | 'outro';

export interface InteropCue {
  kind: InteropCueKind;
  /** 0-based hot cue slot, or -1 when not bound to a slot. */
  index: number;
  startSec: number;
  /** Loop end, or intro/outro end. */
  endSec?: number;
  label?: string;
  /** 0xRRGGBB. */
  color?: number;
}

/** One tempo section of a beatgrid. A constant grid has exactly one. */
export interface InteropTempoMarker {
  /** Position of a beat at which this tempo starts. */
  startSec: number;
  bpm: number;
  /** Time signature as written by the source (e.g. "4/4"). */
  meter?: string;
  /** Beat number within the bar at startSec (1-based, rekordbox "Battito"). */
  beatInBar?: number;
}

export interface InteropTrack {
  /** Absolute local path. Windows paths use forward slashes: "C:/Music/a.mp3". */
  location: string;
  title?: string;
  artist?: string;
  album?: string;
  genre?: string;
  comment?: string;
  year?: number;
  /** 0..5 stars. */
  rating?: number;
  bpm?: number;
  /** Musical key exactly as the source wrote it. */
  key?: string;
  durationSec?: number;
  sampleRate?: number;
  /** Bit rate in kbps. */
  bitrate?: number;
  /** Track color, 0xRRGGBB. */
  color?: number;
  /** First downbeat of the grid. Equal to beatgrid[0].startSec when both exist. */
  firstBeatSec?: number;
  beatgrid?: InteropTempoMarker[];
  cues: InteropCue[];
  playCount?: number;
  /** ISO-8601 date ("2024-03-01") or date-time. */
  dateAdded?: string;
}

export type InteropPlaylistKind = 'playlist' | 'crate';

export interface InteropPlaylist {
  name: string;
  /** Folder nesting from the root, excluding the playlist's own name. */
  path: string[];
  /** Ordered track locations (absolute paths, same form as InteropTrack.location). */
  trackLocations: string[];
  kind: InteropPlaylistKind;
}

export interface InteropLibrary {
  tracks: InteropTrack[];
  playlists: InteropPlaylist[];
}

/** Seconds to integer source frames at the given sample rate. */
export function secToFrames(sec: number, sampleRate: number): number {
  return Math.round(sec * sampleRate);
}

/** Source frames to seconds at the given sample rate. */
export function framesToSec(frames: number, sampleRate: number): number {
  return sampleRate > 0 ? frames / sampleRate : 0;
}

/**
 * Cue kind to the app's CueType value (mirrors @dj/db CueType: HotCue=1,
 * MainCue=2, Loop=4, Intro=6, Outro=7). Memory cues have no Mixxx equivalent;
 * callers typically drop them or map them to unnumbered hot cues.
 */
export const CUE_KIND_TO_CUE_TYPE: Readonly<Record<InteropCueKind, number | null>> = {
  hotcue: 1,
  main: 2,
  loop: 4,
  intro: 6,
  outro: 7,
  memory: null,
};

export function cueTypeToCueKind(type: number): InteropCueKind | null {
  switch (type) {
    case 1:
      return 'hotcue';
    case 2:
      return 'main';
    case 4:
      return 'loop';
    case 6:
      return 'intro';
    case 7:
      return 'outro';
    default:
      return null;
  }
}

/** Shared star scale used by rekordbox (Rating) and Traktor (RANKING): 51 per star. */
export function starsToByte(stars: number): number {
  return Math.max(0, Math.min(5, Math.round(stars))) * 51;
}

export function byteToStars(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.max(0, Math.min(5, Math.round(value / 51)));
}

/** Round a number to a fixed number of decimals, dropping float noise. */
export function roundTo(value: number, decimals: number): number {
  const f = 10 ** decimals;
  return Math.round(value * f) / f;
}

/** Format a number with up to `decimals` decimals and no trailing zeros. */
export function fmtNum(value: number, decimals = 3): string {
  const s = value.toFixed(decimals);
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/** Parse a number attribute; undefined for missing/blank/NaN. */
export function parseNum(value: string | undefined | null): number | undefined {
  if (value === undefined || value === null) return undefined;
  const t = value.trim();
  if (t === '') return undefined;
  const n = Number(t);
  return Number.isFinite(n) ? n : undefined;
}

/** Return the string, or undefined when missing/empty. */
export function nonEmpty(value: string | undefined | null): string | undefined {
  return value === undefined || value === null || value === '' ? undefined : value;
}

/** 0xRRGGBB from components. */
export function rgbToInt(r: number, g: number, b: number): number {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

export function intToRgb(color: number): [number, number, number] {
  return [(color >> 16) & 0xff, (color >> 8) & 0xff, color & 0xff];
}

/** Parse "#RRGGBB", "0xRRGGBB" or "RRGGBB". */
export function parseHexColor(value: string | undefined): number | undefined {
  if (!value) return undefined;
  const m = /^(?:#|0x)?([0-9a-f]{6})$/i.exec(value.trim());
  return m ? parseInt(m[1]!, 16) : undefined;
}

export function hex6(color: number): string {
  return (color & 0xffffff).toString(16).toUpperCase().padStart(6, '0');
}
