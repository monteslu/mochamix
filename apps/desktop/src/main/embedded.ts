import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';
import { parseFile } from 'music-metadata';
import { z } from 'zod';
import { looksLikeLrc, parseLrc, type Lyrics, type LyricLine } from '../shared/lyrics.js';
import type { Grid } from '../shared/preparation.js';

const time = z.number().finite().nonnegative();
const kgrd = z.object({
  version: z.literal(1),
  timeBase: z.enum(['decoded', 'decoded (includes encoderDelaySamples of AAC priming)']).optional(),
  grid: z.object({
    bpm: z.number().min(20).max(400),
    firstDownbeat: time,
    beatsPerBar: z.literal(4),
    constant: z.literal(true),
  }),
  cues: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(200),
        bar: z.number().int().positive().optional(),
        sec: time.optional(),
      }),
    )
    .max(512)
    .default([]),
});
export function parseGrid(value: unknown, duration: number): Grid {
  const { grid, cues } = kgrd.parse(value);
  const { bpm, firstDownbeat } = grid;
  const mapped = cues.map((c) => ({
    name: c.name,
    sec: c.sec ?? firstDownbeat + (((c.bar ?? NaN) - 1) * 240) / bpm,
  }));
  if (
    !(firstDownbeat < duration) ||
    mapped.some((c) => !Number.isFinite(c.sec) || c.sec >= duration)
  )
    throw Error('Outside track');
  return { bpm, firstDownbeat, cues: mapped };
}

const line = z.object({
  text: z.string(),
  start: time,
  end: time.optional(),
  disabled: z.boolean().optional(),
  words: z
    .object({ timings: z.array(z.tuple([time, time])) })
    .nullish()
    .catch(null),
});
export function parseKara(value: unknown): LyricLine[] {
  const kara = z
    .object({
      timing: z.object({ offset_sec: z.number().optional() }).optional(),
      lines: z.array(z.unknown()).max(50000),
    })
    .parse(value);
  const offset = kara.timing?.offset_sec ?? 0;
  const lines: LyricLine[] = [];
  for (const raw of kara.lines) {
    const result = line.safeParse(raw);
    if (!result.success || result.data.disabled) continue;
    const { text, start, end, words } = result.data;
    const t = Math.max(0, start + offset);
    const parts = text.trim().split(/\s+/);
    const timings = words?.timings;
    const l: LyricLine = { t, text };
    if (end != null && end > start) l.e = end + offset;
    if (
      timings?.length === parts.length &&
      timings.every(([s, e], i) => e >= s && s >= (timings[i - 1]?.[0] ?? 0))
    ) {
      l.words = parts.map((part, i) => ({
        text: part,
        t: Math.max(0, start + offset + timings[i]![0]),
      }));
    }
    lines.push(l);
  }
  return lines.sort((a, b) => a.t - b.t);
}

export function sidecars(path: string) {
  const base = path.slice(0, path.length - extname(path).length).replace(/\.stem$/i, '');
  return [base + '.lrc', base + '.LRC'];
}
export async function fingerprint(path: string, original = path) {
  return JSON.stringify(
    await Promise.all(
      Array.from(new Set([path, original, ...sidecars(path), ...sidecars(original)])).map(
        async (p) => {
          try {
            const s = await stat(p);
            return [p, s.size, s.mtimeMs, s.ctimeMs, s.ino];
          } catch {
            return [p, null];
          }
        },
      ),
    ),
  );
}

/** Inspect tags without reading or decoding the audio payload. */
export async function inspect(path: string, original = path) {
  const warnings: string[] = [];
  const sources: Lyrics[] = [];
  let grid: Grid | undefined;
  for (const file of new Set([...sidecars(path), ...sidecars(original)])) {
    try {
      if ((await stat(file)).size > 2_000_000) {
        warnings.push('Oversized LRC skipped');
        continue;
      }
      const lines = parseLrc(await readFile(file, 'utf8'));
      if (lines.length) {
        sources.push({ source: 'lrc', lines });
        break;
      }
    } catch {
      /* optional */
    }
  }
  try {
    const meta = await parseFile(path, { skipCovers: true });
    for (const tag of meta.native.iTunes ?? []) {
      if (!['----:com.stems:kara', '----:com.stems:kgrd'].includes(tag.id)) continue;
      try {
        if (typeof tag.value !== 'string' || tag.value.length > 2_000_000) throw Error();
        const data: unknown = JSON.parse(tag.value);
        if (tag.id.endsWith(':kgrd')) grid = parseGrid(data, meta.format.duration ?? 0);
        else {
          const lines = parseKara(data);
          if (lines.length) sources.push({ source: 'kara', lines });
        }
      } catch {
        warnings.push('Unsupported or damaged ' + tag.id.split(':').pop() + ' metadata');
      }
    }
    for (const tag of meta.common.lyrics ?? []) {
      const synced = (tag.syncText ?? []).filter((x) => x.timestamp != null);
      const lines = synced.length
        ? synced.map((x) => ({ t: x.timestamp! / 1000, text: x.text.trim() }))
        : tag.text && looksLikeLrc(tag.text)
          ? parseLrc(tag.text)
          : [];
      if (lines.length) {
        sources.push({ source: 'tag', lines });
        break;
      }
    }
  } catch {
    warnings.push('Could not read embedded tags');
  }
  // Generated stems may lack the original file's synced tags. Keep them selectable.
  if (original !== path && !sources.some((s) => s.source === 'tag')) {
    const fallback = await inspect(original);
    const tag = fallback.sources.find((s) => s.source === 'tag');
    if (tag) sources.push(tag);
  }
  return { grid, sources, warnings };
}
