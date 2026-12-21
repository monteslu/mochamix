import { z } from 'zod';
import type { LyricLine } from './lyrics.js';
const time = z.number().finite().nonnegative();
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

// Read only the iTunes free-form atom. Skip media payloads without copying them.
export function embeddedKara(buffer: ArrayBuffer): LyricLine[] {
  const bytes = new DataView(buffer),
    decoder = new TextDecoder();
  function text(start: number, end: number) {
    return decoder.decode(new Uint8Array(buffer, start, end - start));
  }
  function* boxes(start: number, end: number) {
    for (let i = start; i + 8 <= end; ) {
      const n = bytes.getUint32(i),
        size = n === 1 && i + 16 <= end ? Number(bytes.getBigUint64(i + 8)) : n || end - i;
      const data = i + (n === 1 ? 16 : 8);
      if (size < data - i || size > end - i) return;
      yield { kind: text(i + 4, i + 8), data, end: i + size };
      i += size;
    }
  }
  function read(start: number, end: number, depth: number): LyricLine[] {
    if (depth > 6) return [];
    for (const b of boxes(start, end)) {
      if (['moov', 'udta', 'meta', 'ilst'].includes(b.kind)) {
        const lines = read(b.data + (b.kind === 'meta' ? 4 : 0), b.end, depth + 1);
        if (lines.length) return lines;
      } else if (b.kind === '----' && b.end - b.data < 2001000) {
        let mean = '',
          name = '',
          payload = '';
        for (const item of boxes(b.data, b.end)) {
          if (item.kind === 'mean') mean = text(item.data + 4, item.end);
          if (item.kind === 'name') name = text(item.data + 4, item.end);
          if (item.kind === 'data') payload = text(item.data + 8, item.end);
        }
        if (mean === 'com.stems' && name === 'kara') return parseKara(JSON.parse(payload));
      }
    }
    return [];
  }
  try {
    return read(0, buffer.byteLength, 0);
  } catch {
    return [];
  }
}
