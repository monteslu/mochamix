/**
 * Synced lyrics: the shared shape (main finds and stores them, the renderer shows them)
 * and the LRC parser. A line has a start time, an optional end, its text, and optionally
 * per-word times (enhanced LRC <mm:ss.xx> tags, or Whisper word timestamps).
 */

export interface LyricWord {
  t: number;
  text: string;
}
export interface LyricLine {
  /** start, seconds */
  t: number;
  /** end, seconds (else the next line's start) */
  e?: number;
  text: string;
  words?: LyricWord[];
}
export interface Lyrics {
  source: 'lrc' | 'tag' | 'whisper';
  lines: LyricLine[];
}

const TIME = /\[(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)\]/g;
const WORD = /<(\d{1,3}):(\d{1,2}(?:[.:]\d{1,3})?)>/g;
const secs = (m: string, s: string) => Number(m) * 60 + Number(s.replace(':', '.'));

/**
 * Parse LRC text (incl. lines with several timestamps and enhanced <word> times; [offset:]
 * honoured, other tags ignored). Returns lines sorted by time; empty text lines kept as
 * gaps (they mark where a line ends).
 */
export function parseLrc(text: string): LyricLine[] {
  let offset = 0;
  const off = /\[offset:\s*([+-]?\d+)\s*\]/i.exec(text);
  if (off) offset = Number(off[1]) / 1000;
  const out: LyricLine[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const times: number[] = [];
    let m: RegExpExecArray | null;
    TIME.lastIndex = 0;
    let last = 0;
    while ((m = TIME.exec(raw)) && m.index === last) {
      times.push(secs(m[1]!, m[2]!));
      last = TIME.lastIndex;
    }
    if (!times.length) continue;
    const body = raw.slice(last);
    const words: LyricWord[] = [];
    WORD.lastIndex = 0;
    const parts = body.split(WORD);
    // split() with 2 capture groups: [text, m, s, text, m, s, text...]
    for (let i = 1; i + 2 < parts.length + 1; i += 3) {
      const w = (parts[i + 2] ?? '').trim();
      if (parts[i] != null && w) words.push({ t: secs(parts[i]!, parts[i + 1]!) - offset, text: w });
    }
    const clean = body.replace(WORD, '').replace(/\s+/g, ' ').trim();
    for (const t of times) out.push({ t: Math.max(0, t - offset), text: clean, ...(words.length ? { words } : {}) });
  }
  out.sort((a, b) => a.t - b.t);
  return out;
}

/** True when plain text is really LRC (taggers often put LRC in the unsynced field). */
export function looksLikeLrc(text: string): boolean {
  return /^\s*\[\d{1,3}:\d{1,2}/m.test(text);
}

/** Index of the line playing at `sec` (-1 before the first). */
export function lineAt(lines: LyricLine[], sec: number): number {
  let lo = 0;
  let hi = lines.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lines[mid]!.t <= sec) {
      ans = mid;
      lo = mid + 1;
    } else hi = mid - 1;
  }
  return ans;
}

/** Plain lyrics text (for search / display). */
export function lyricsText(l: Lyrics): string {
  return l.lines.map((x) => x.text).filter(Boolean).join('\n');
}
