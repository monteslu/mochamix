import { parseXml, childrenNamed, child } from './xml.js';
import type { InteropLibrary } from './model.js';
export function rhythmDb(xml: string): InteropLibrary {
  const root = parseXml(xml);
  if (root.name !== 'rhythmdb') throw Error('Expected rhythmdb.xml');
  const tracks = childrenNamed(root, 'entry')
    .filter((x) => x.attrs.type === 'song')
    .flatMap((x) => {
      const field = (k: string) => child(x, k)?.text.trim();
      const url = field('location');
      if (!url?.startsWith('file:///')) return [];
      return [
        {
          location: decodeURIComponent(new URL(url).pathname).replace(/^\/([A-Za-z]:\/)/, '$1'),
          artist: field('artist'),
          title: field('title'),
          album: field('album'),
          genre: field('genre'),
          durationSec: Number(field('duration')) || undefined,
          bpm: Number(field('bpm')) || undefined,
          cues: [],
        },
      ];
    });
  return { tracks, playlists: [] };
}
