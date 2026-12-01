/**
 * Tag write-back (opt-in, Preferences > Library, setting 'writeTags'): when track metadata
 * is edited in MochaMix, also write it into the audio file's own tags (ID3 / Vorbis / MP4)
 * so other apps see it. ffmpeg stream-copies the audio, so the sound is untouched; the main
 * process replaces the file atomically.
 */

import { retagAudio } from '@dj/stems';
import type { LibTrack, TrackMetadataPatch } from '../shared/ipc.js';

/** ffmpeg metadata keys for a metadata patch (pure). */
export function patchToTags(patch: TrackMetadataPatch): Record<string, string> {
  const tags: Record<string, string> = {};
  const map: Array<[keyof TrackMetadataPatch, string]> = [
    ['title', 'title'],
    ['artist', 'artist'],
    ['album', 'album'],
    ['albumArtist', 'album_artist'],
    ['genre', 'genre'],
    ['composer', 'composer'],
    ['comment', 'comment'],
    ['year', 'date'],
    ['trackNumber', 'track'],
    ['key', 'key'],
  ];
  for (const [k, tag] of map) {
    const v = patch[k];
    if (v !== undefined) tags[tag] = v == null ? '' : String(v);
  }
  return tags;
}

export async function writeTagsIfEnabled(track: LibTrack, patch: TrackMetadataPatch): Promise<string | null> {
  if ((await window.dj.settingsGet('writeTags')) !== '1') return null;
  const tags = patchToTags(patch);
  if (!Object.keys(tags).length) return null; // rating/color are library-only
  const file = await window.dj.readTrackById(track.id, true);
  if (!file) return 'file not found';
  const ext = (file.path ?? file.name).replace(/^.*\./, '');
  try {
    const out = await retagAudio(file.data, ext, tags);
    const ok = await window.dj.libraryWriteTrackFile(track.id, out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) as ArrayBuffer);
    return ok ? null : 'write refused';
  } catch (e) {
    console.warn('[tags] write-back failed:', e);
    return String(e instanceof Error ? e.message : e);
  }
}
