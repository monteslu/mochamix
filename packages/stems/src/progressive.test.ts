import { it, expect } from 'vitest';
import { progressive } from './progressive.js';
it('publishes aligned stereo chunks once overlap is finalized', async () => {
  const a = Float32Array.from({ length: 273 }, (_, i) => i / 300),
    b = new SharedArrayBuffer(12 + 32 * a.length),
    seen: number[] = [];
  const out = await progressive(
    a,
    a,
    10,
    b,
    async (l, r) => {
      const p = { left: l, right: r };
      return { drums: p, bass: p, other: p, vocals: p };
    },
    () => seen.push(Atomics.load(new Int32Array(b, 0, 1), 0)),
  );
  expect(seen).toEqual([120, 240, 273]);
  expect(Array.from(out.other.right)).toEqual(Array.from(a));
});
it('prioritizes the playhead before backfilling the intro', async () => {
  const a = Float32Array.from({ length: 327 }, (_, i) => i),
    b = new SharedArrayBuffer(12 + 32 * a.length),
    order: number[] = [];
  new Int32Array(b, 0, 3)[1] = 155;
  const stems = await progressive(
    a,
    a,
    10,
    b,
    async (l, r) => {
      order.push(l[0]!);
      const p = { left: l, right: r };
      return { drums: p, bass: p, other: p, vocals: p };
    },
    () => {},
  );
  expect(order).toEqual([155, 275, 0, 120]);
  expect(Array.from(stems.drums.left)).toEqual(Array.from(a));
});
