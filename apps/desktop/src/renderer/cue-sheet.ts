/**
 * CUE sheet for a recorded mix (Mixxx writes one alongside recordings): one TRACK per
 * song that started playing during the recording, INDEX 01 at its start time.
 * Times are mm:ss:ff with 75 frames per second (CD frames).
 */

export interface MixTrack {
  title: string;
  artist: string;
  /** Seconds since the recording started. */
  startSec: number;
}

const q = (s: string) => `"${s.replace(/"/g, "'")}"`;

export function cueTime(sec: number): string {
  const total = Math.max(0, Math.floor(sec * 75));
  const ff = total % 75;
  const ss = Math.floor(total / 75) % 60;
  const mm = Math.floor(total / 75 / 60);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(mm)}:${p(ss)}:${p(ff)}`;
}

/** `__FILE__` is replaced by the main process with the saved file name. */
export function buildCueSheet(opts: { title: string; performer: string; fileType: string; tracks: MixTrack[] }): string {
  const lines = [`PERFORMER ${q(opts.performer)}`, `TITLE ${q(opts.title)}`, `FILE "__FILE__" ${opts.fileType}`];
  const tracks = [...opts.tracks].sort((a, b) => a.startSec - b.startSec);
  tracks.forEach((t, i) => {
    lines.push(
      `  TRACK ${String(i + 1).padStart(2, '0')} AUDIO`,
      `    TITLE ${q(t.title)}`,
      `    PERFORMER ${q(t.artist)}`,
      `    INDEX 01 ${cueTime(t.startSec)}`,
    );
  });
  return lines.join('\n') + '\n';
}
