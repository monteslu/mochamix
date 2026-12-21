import { it, expect } from 'vitest';
import { embeddedKara } from './kara.js';
it('reads offset word timings inside an MP4 freeform atom and ignores truncation', () => {
  const encode = (s: string) => new TextEncoder().encode(s);
  function box(k: string, ...data: Uint8Array[]) {
    const b = new Uint8Array(8 + data.reduce((n, v) => n + v.length, 0));
    b.set(encode(k), 4);
    let offset = 8;
    for (const v of data) {
      b.set(v, offset);
      offset += v.length;
    }
    new DataView(b.buffer).setUint32(0, b.length);
    return b;
  }
  const json = JSON.stringify({
    timing: { offset_sec: 0.5 },
    lines: [
      {
        start: 2,
        text: 'Go now',
        words: {
          timings: [
            [0, 0.3],
            [0.4, 0.9],
          ],
        },
      },
    ],
  });
  const atom = box(
    '----',
    box('mean', new Uint8Array(4), encode('com.stems')),
    box('name', new Uint8Array(4), encode('kara')),
    box('data', new Uint8Array(8), encode(json)),
  );
  const file = new Uint8Array(box('moov', box('meta', new Uint8Array(4), box('ilst', atom))));
  expect(embeddedKara(file.buffer)[0]?.words?.[1]?.t).toBeCloseTo(2.9);
  expect(embeddedKara(file.slice(0, -1).buffer)).toEqual([]);
});
