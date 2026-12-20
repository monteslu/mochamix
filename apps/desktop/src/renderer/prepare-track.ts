import { getDeckTrack } from './deck-state.js';
import type { Request } from '../shared/preparation.js';
import type { Engine } from '@dj/audio-engine';

export async function prepareTrack(engine: Engine, id: number, request: Request) {
  if (!window.dj.prepareTrack) throw Error('Desktop library required');
  if (request.op === 'apply' || request.op === 'undo') {
    if ([0, 1, 2, 3].some((d) => getDeckTrack(d).libraryId === id)) {
      throw Error('Unload this track before changing its grid or cues.');
    }
  }
  if (!engine.audioContext) await engine.start();
  const result = await window.dj.prepareTrack(id, engine.audioContext!.sampleRate, request);
  if (request.op !== 'preview') {
    window.dispatchEvent(new CustomEvent('library-prepared', { detail: id }));
    if (request.op === 'lyrics')
      window.dispatchEvent(new CustomEvent('lyrics-updated', { detail: id }));
  }
  return result;
}
