import { z } from 'zod';
import type { Grid } from './preparation.js';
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
  const sections = z
    .object({
      phrases: z.object({
        sections: z
          .array(
            z.object({ bar: z.number().int().positive(), name: z.string().trim().min(1).max(120) }),
          )
          .max(512),
      }),
    })
    .safeParse(value);
  const marks = sections.success
    ? sections.data.phrases.sections
        .map(({ bar, name }) => ({ at: firstDownbeat + ((bar - 1) * 240) / bpm, label: name }))
        .filter((m) => m.at < duration)
        .sort((a, b) => a.at - b.at)
    : [];
  return { bpm, firstDownbeat, cues: mapped, ...(marks.length ? { sections: marks } : {}) };
}
